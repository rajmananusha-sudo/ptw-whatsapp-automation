const fs = require('fs');
const path = require('path');
const pdfParse = require('pdf-parse');
const sharp = require('sharp');
sharp.cache(false);
sharp.concurrency(1);
const { PDFDocument, PDFName, PDFRawStream } = require('pdf-lib');
const zlib = require('zlib');
const { PSM } = require('tesseract.js');
const {
  enqueueOcr,
  getSharedOcrWorker,
  scheduleOcrWorkerCleanup
} = require('./pdfRefExtractor');
const { cleanSignatureToDataUrl } = require('./boqPdfEngine');
const {
  normalizeUgandaPhone,
  createInitialBoqItems,
  recalculateBoqTotals
} = require('./boqCatalog');

async function extractBpSignatureFromLastImage(lastImgBuf, lastOcrData) {
  try {
    if (!lastImgBuf) return null;
    const meta = await sharp(lastImgBuf).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (w < 200 || h < 200) return null;

    let cropTop = Math.round(h * 0.84);
    let cropBottom = h - 24;

    const lines = Array.isArray(lastOcrData?.lines) ? lastOcrData.lines : [];
    const preMeta = lastOcrData?._preWidth && lastOcrData?._preHeight
      ? { pw: lastOcrData._preWidth, ph: lastOcrData._preHeight }
      : null;

    const signLine = lines.find((l) => /Sign\s*of\s*Build\s*Partner/i.test(l.text || ''));
    if (signLine && signLine.bbox && preMeta) {
      const scaleY = h / preMeta.ph;
      cropTop = Math.max(0, Math.round(signLine.bbox.y0 * scaleY) + 18);
      cropBottom = Math.min(h - 24, cropTop + Math.round(h * 0.12));
    }

    const cropLeft = Math.round(w * 0.52);
    const cropWidth = Math.max(40, w - cropLeft - 14);
    const cropHeight = Math.max(30, cropBottom - cropTop);
    if (cropTop + cropHeight > h || cropLeft + cropWidth > w) return null;

    const cropped = await sharp(lastImgBuf)
      .extract({ left: cropLeft, top: cropTop, width: cropWidth, height: cropHeight })
      .toBuffer();

    // Check if there are actual dark ink pixels before returning
    const stats = await sharp(cropped).grayscale().stats();
    const minVal = stats?.channels?.[0]?.min ?? 255;
    if (minVal > 185) return null;

    return await cleanSignatureToDataUrl(cropped);
  } catch {
    return null;
  }
}

async function extractEmbeddedJpegsFromPdf(buf, maxImages = 8) {
  const imgs = [];
  const seen = new Set();
  const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
  for (const page of doc.getPages()) {
    const res = page.node.Resources();
    if (!res) continue;
    const xObj = res.lookup(PDFName.of('XObject'));
    if (!xObj || typeof xObj.entries !== 'function') continue;
    for (const [, ref] of xObj.entries()) {
      const key = ref.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      const obj = doc.context.lookup(ref);
      if (!(obj instanceof PDFRawStream)) continue;
      const subtype = obj.dict.lookup(PDFName.of('Subtype'));
      const filter = obj.dict.lookup(PDFName.of('Filter'));
      if (subtype === PDFName.of('Image') && filter === PDFName.of('DCTDecode')) {
        imgs.push(Buffer.from(obj.contents));
        if (imgs.length >= maxImages) return imgs;
      }
    }
  }
  return imgs;
}

async function preprocessImageForOcr(rawImgBuf) {
  try {
    const meta = await sharp(rawImgBuf).metadata();
    if (!meta.width || meta.width < 10) return { buf: rawImgBuf, width: meta.width || 0, height: meta.height || 0 };
    const targetW = Math.min(1650, Math.max(meta.width, Math.round(meta.width * 2.0)));
    const targetH = meta.height ? Math.round((meta.height * targetW) / meta.width) : 0;
    const buf = await sharp(rawImgBuf)
      .resize({ width: targetW })
      .grayscale()
      .linear(1.25, -20)
      .sharpen()
      .png()
      .toBuffer();
    return { buf, width: targetW, height: targetH };
  } catch {
    return { buf: rawImgBuf, width: 0, height: 0 };
  }
}

async function buildPageBreakOverlapStrip(imgTopBuf, imgBottomBuf) {
  try {
    const [m1, m2] = await Promise.all([sharp(imgTopBuf).metadata(), sharp(imgBottomBuf).metadata()]);
    if (!m1.width || !m1.height || !m2.width || !m2.height) return null;
    const stripH1 = Math.min(140, m1.height);
    const stripH2 = Math.min(140, m2.height);
    const w = Math.min(m1.width, m2.width);
    const [s1, s2] = await Promise.all([
      sharp(imgTopBuf).extract({ left: 0, top: m1.height - stripH1, width: w, height: stripH1 }).toBuffer(),
      sharp(imgBottomBuf).extract({ left: 0, top: 0, width: w, height: stripH2 }).toBuffer()
    ]);
    const combined = await sharp({
      create: { width: w, height: stripH1 + stripH2, channels: 3, background: { r: 255, g: 255, b: 255 } }
    })
      .composite([
        { input: s1, top: 0, left: 0 },
        { input: s2, top: stripH1, left: 0 }
      ])
      .resize({ width: Math.min(1550, Math.round(w * 1.9)) })
      .grayscale()
      .normalize()
      .sharpen()
      .png()
      .toBuffer();
    return combined;
  } catch {
    return null;
  }
}

async function extractTextViaPdfLib(buf) {
  try {
    const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
    const chunks = [];
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      if (obj.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) continue;
      let raw = Buffer.from(obj.contents);
      const filter = obj.dict.lookup(PDFName.of('Filter'));
      if (filter === PDFName.of('FlateDecode')) {
        try {
          raw = zlib.inflateSync(raw);
        } catch {
          continue;
        }
      }
      const str = raw.toString('latin1');
      if (!str.includes('Tj') && !str.includes('TJ')) continue;
      const matches = str.match(/(?:\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f]+>)\s*Tj|\[(?:[^\]])*\]\s*TJ/g) || [];
      for (const m of matches) {
        const parts = m.match(/\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f]+>/g) || [];
        const line = parts
          .map((p) => {
            if (p.startsWith('<')) {
              const hex = p.slice(1, -1);
              return hex.length % 2 === 0 ? Buffer.from(hex, 'hex').toString('latin1') : '';
            }
            return p
              .slice(1, -1)
              .replace(/\\([()\\])/g, '$1')
              .replace(/\\n/g, '\n');
          })
          .join('');
        if (line.trim()) chunks.push(line.trim());
      }
    }
    return chunks.join('\n').trim();
  } catch {
    return '';
  }
}

async function extractBoqPdfTextAndBpSign(pdfPath) {
  const buf = fs.readFileSync(pdfPath);
  let text = '';
  let bpSignatureDataUrl = null;
  try {
    const parsed = await pdfParse(buf);
    text = String(parsed?.text || '').trim();
  } catch {}

  if (text.length >= 120) {
    return { text, bpSignatureDataUrl };
  }

  // Fallback 1: direct pdf-lib content stream text extraction
  const libText = await extractTextViaPdfLib(buf);
  if (libText.length >= 120) {
    return { text: libText, bpSignatureDataUrl };
  }
  if (libText.length > text.length) text = libText;

  // Image-based PDF fallback: serialized shared OCR worker (auto-terminated 5s after idle)
  try {
    const imgs = await extractEmbeddedJpegsFromPdf(buf, 8);
    if (imgs.length) {
      const ocrResult = await enqueueOcr(async () => {
        const worker = await getSharedOcrWorker();
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
        const chunks = [];
        let lastOcrData = null;
        let lastRawImg = null;
        try {
          for (let i = 0; i < imgs.length; i++) {
            const curImg = imgs[i];
            const nextImg = i + 1 < imgs.length ? imgs[i + 1] : null;
            const pre = await preprocessImageForOcr(curImg);
            const res = await worker.recognize(pre.buf);
            if (res?.data?.text) chunks.push(res.data.text);
            if (i === imgs.length - 1) {
              lastOcrData = { ...(res?.data || {}), _preWidth: pre.width, _preHeight: pre.height };
              lastRawImg = curImg;
            }
            if (nextImg) {
              const overlap = await buildPageBreakOverlapStrip(curImg, nextImg);
              if (overlap) {
                const ovRes = await worker.recognize(overlap);
                if (ovRes?.data?.text) chunks.push(ovRes.data.text);
              }
            }
            imgs[i] = null; // Free page buffer immediately to keep RSS well under 512MB
          }
          const extractedBpSig = await extractBpSignatureFromLastImage(lastRawImg, lastOcrData);
          return { ocrText: chunks.join('\n').trim(), extractedBpSig };
        } finally {
          await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO }).catch(() => {});
          scheduleOcrWorkerCleanup();
        }
      });
      if (ocrResult?.extractedBpSig) bpSignatureDataUrl = ocrResult.extractedBpSig;
      if (ocrResult?.ocrText && ocrResult.ocrText.length > text.length) {
        return { text: ocrResult.ocrText, bpSignatureDataUrl };
      }
    }
  } catch {}

  return { text, bpSignatureDataUrl };
}

function matchLabelValue(text, patterns) {
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      let v = m[1].replace(/\s+/g, ' ').trim();
      v = v.replace(/\s+(?:QE|DE|Build|Grid|Country|Report|Site)\s+[A-Za-z]+:.*$/i, '').trim();
      if (v && !/^[:\-–—_]+$/.test(v)) return v;
    }
  }
  return '';
}

function lookupContactPhoneByName(name, contacts = {}) {
  const q = String(name || '').trim().toLowerCase();
  if (!q) return '';
  const all = [
    ...(contacts.authorisers || []),
    ...(contacts.approvers || []),
    ...(contacts.validators || [])
  ];
  const found = all.find((c) => {
    const cn = String(c.name || '').trim().toLowerCase();
    return cn && (cn === q || cn.includes(q) || q.includes(cn));
  });
  return found ? normalizeUgandaPhone(found.phone) : '';
}

function parseNumberToken(tok) {
  // Strip thousands commas AND OCR-misread thousands dots (e.g. 1.507.500 or 1.800 or 47.000)
  // Only strip a dot if it's followed by exactly 3 digits (thousands separator pattern)
  // and NOT if it's a decimal point (followed by 1-2 digits)
  const cleaned = String(tok || '')
    .replace(/,/g, '')
    // Strip dot-thousands: "1.507.500" -> "1507500" but keep "1.507" as "1.507" (decimal)
    .replace(/\.(?=\d{3}(?:\D|$))/g, '')
    .trim();
  if (!cleaned) return NaN;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
}

function extractQtyFromRowText(afterCode, price) {
  const numTokens = afterCode.match(/\b\d{1,3}(?:[.,]\d{3})+(?:\.\d{1,2})?\b|\b\d+(?:\.\d{1,2})?\b/g) || [];
  const nums = numTokens.map(parseNumberToken).filter((n) => Number.isFinite(n) && n >= 0);
  if (nums.length === 0) return 0;

  let detectedQty = 0;

  // 1. Clean multiple of unitPrice at end of row
  const lastNum = nums[nums.length - 1];
  if (price > 0 && nums.length >= 2 && lastNum >= price && lastNum % price === 0) {
    return lastNum / price;
  }

  // 2. Explicit Qty column right before Amount at end of row
  if (nums.length >= 2 && price >= 1000) {
    const prevNum = nums[nums.length - 2];
    if (prevNum > 0 && prevNum <= 500 && lastNum >= price * 0.5) {
      return prevNum;
    }
  }

  // 3. Price index: find price in nums, use adjacent values
  const priceIdx = price > 0 ? nums.findIndex((n) => Math.abs(n - price) < 1) : -1;
  if (priceIdx > 0 && nums[priceIdx - 1] > 0 && nums[priceIdx - 1] <= 5000) {
    detectedQty = nums[priceIdx - 1];
  } else if (priceIdx >= 0 && nums[priceIdx + 1] !== undefined && nums[priceIdx + 1] > 0) {
    const candidate = nums[priceIdx + 1];
    if (price > 0 && candidate >= price && candidate % price === 0) {
      detectedQty = candidate / price;
    } else if (price > 0 && candidate >= price * 0.05 && nums.length === priceIdx + 2) {
      detectedQty = Math.max(1, Math.round(candidate / price));
    } else if (candidate <= 5000) {
      detectedQty = candidate;
    }
  } else if (
    nums.length === 1 &&
    nums[0] > 0 &&
    nums[0] <= 200 &&
    price >= 1000 &&
    !String(Math.round(price)).endsWith(String(Math.round(nums[0])))
  ) {
    detectedQty = nums[0];
  } else if (nums.length >= 2 && nums[0] > 0 && nums[0] <= 500 && price >= 1000 && Math.abs(lastNum - nums[0] * price) <= price * 0.25) {
    detectedQty = nums[0];
  } else if (price >= 1000 && lastNum >= price * 0.8 && nums.length >= 2) {
    const ratio = lastNum / price;
    const nearest = Math.round(ratio);
    if (nearest >= 1 && Math.abs(ratio - nearest) <= 0.15) {
      detectedQty = nearest;
    }
  }

  return detectedQty;
}

function parseBoqLineItemsFromText(text) {
  const items = createInitialBoqItems();
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  for (const it of items) {
    if (it.autoLabour) continue;
    const code = it.itemCode;
    if (!code) continue;
    const suffix = code.slice(-3);
    const ocrCodeRe = new RegExp(
      `(?:BA|EA|8A)[-.:\\s]*[23S8]00000[-.:\\s]*[CG0O][-.:\\s]*00[-.:\\s]*[Z27]{1,3}[-.:\\s]*[Z27]{1,3}[-.:\\s]*${suffix}\\b`,
      'i'
    );

    const matchingIndices = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toUpperCase().includes(code.toUpperCase()) || ocrCodeRe.test(lines[i])) {
        matchingIndices.push(i);
      }
    }

    let detectedQty = 0;
    for (const idx of matchingIndices) {
      const lineMatch = lines[idx].match(ocrCodeRe) || lines[idx].match(new RegExp(code, 'i'));
      const afterCode = lineMatch
        ? lines[idx].slice(lines[idx].indexOf(lineMatch[0]) + lineMatch[0].length)
        : lines[idx];
      const q = extractQtyFromRowText(afterCode, it.unitPrice);
      if (q > 0) {
        detectedQty = q;
        break;
      }
    }

    if (detectedQty > 0) {
      it.submittedQty = detectedQty;
      it.qeQty = detectedQty;
      it.deQty = detectedQty;
    }
  }

  return recalculateBoqTotals(items);
}

async function extractBoqMetadataAndItems(pdfPath, baseMeta = {}, contacts = {}) {
  const { text, bpSignatureDataUrl } = await extractBoqPdfTextAndBpSign(pdfPath);

  const siteIdMatch = text.match(/\b(UG-\d{4,})\b/i);
  const siteId = baseMeta.siteId && baseMeta.siteId !== 'Unknown'
    ? baseMeta.siteId
    : (siteIdMatch ? siteIdMatch[1].toUpperCase() : 'Unknown');

  const siteName = matchLabelValue(text, [
    /Site\s*Name\s*[:\-]\s*([^\n\r]+?)(?:\s+Build\s*Partner|\s+Country|\s+Grid|$)/i,
    /Site\s*Name\s*[:\-]\s*([^\n\r]+)/i
  ]) || baseMeta.siteName || 'Unknown Site';

  const buildPartner = matchLabelValue(text, [
    /Build\s*Partner\s*[:\-]\s*([^\n\r]+?)(?:\s+Grid\s*Partner|\s+QE\s*Name|\s+Date|$)/i,
    /Build\s*Partner\s*[:\-]\s*([^\n\r]+)/i
  ]);

  const gridPartner = matchLabelValue(text, [
    /Grid\s*Partner\s*[:\-]\s*([^\n\r]+?)(?:\s+QE\s*Name|\s+DE\s*Name|$)/i,
    /Grid\s*Partner\s*[:\-]\s*([^\n\r]+)/i
  ]);

  const fillingDate = matchLabelValue(text, [
    /Date\s*of\s*Filling\s*[:\-]\s*([^\n\r]+?)(?:\s+Country|\s+Site|$)/i,
    /Date\s*of\s*Filling\s*[:\-]\s*([0-9\-\/]+)/i
  ]);

  const qeName = matchLabelValue(text, [
    /QE\s*Name\s*[:\-]\s*([^\n\r]+?)(?:\s+QE\s*Mobile|\s+Regional|\s+DE|$)/i,
    /QE\s*Name\s*[:\-]\s*([^\n\r]+)/i
  ]);

  const qePhoneRaw = matchLabelValue(text, [
    /QE\s*Mobile(?:\s*Number)?\s*[:\-]\s*([+\d\s\-()]{7,20})/i
  ]);

  const deName = matchLabelValue(text, [
    /(?:Regional\s*)?DE\s*Name\s*[:\-]\s*([^\n\r]+?)(?:\s+DE\s*Mobile|\s+Build|$)/i,
    /(?:Regional\s*)?DE\s*Name\s*[:\-]\s*([^\n\r]+)/i
  ]);

  const dePhoneRaw = matchLabelValue(text, [
    /DE\s*Mobile(?:\s*Number)?\s*[:\-]\s*([+\d\s\-()]{7,20})/i
  ]);

  const bpRepName = matchLabelValue(text, [
    /(?:Build\s*Partner\s*(?:Rep(?:resentative)?|Supervisor|Engineer)\s*Name|Partner\s*Rep(?:resentative)?\s*Name|Site\s*Supervisor\s*Name|Representative\s*Name)\s*[:\-]\s*([^\n\r]+)/i
  ]).replace(/["”'’]+$/g, '').trim();

  const bpRepPhoneRaw = matchLabelValue(text, [
    /Sign\s*of\s*Build\s*Partner[\s\S]{0,160}?Mobile\s*Number\s*[:\-]\s*([+\d\s\-()]{7,20})/i,
    /Representative\s*Name[\s\S]{0,100}?Mobile\s*(?:Number)?\s*[:\-]\s*([+\d\s\-()]{7,20})/i,
    /(?:Build\s*Partner\s*(?:Rep(?:resentative)?|Supervisor)?\s*(?:Mobile|Contact|Phone)(?:\s*Number)?|Partner\s*Rep(?:resentative)?\s*(?:Mobile|Phone)|Representative\s*(?:Mobile|Phone)|Site\s*Supervisor\s*Contact(?:\s*Number)?)\s*[:\-]\s*([+\d\s\-()]{7,20})/i
  ]);

  const boqRefMatch = text.match(/(II[UZN]L\/(?:GRID[\s_]*)?BOQ\/[^\s\n\r]+)/i);
  const boqRefNumber = boqRefMatch
    ? boqRefMatch[1].trim()
    : `BOQ/${siteId}/${path.basename(pdfPath, '.pdf').slice(-8).replace(/\s+/g, '')}`;

  let qePhone = normalizeUgandaPhone(qePhoneRaw);
  if (!qePhone && qeName) qePhone = lookupContactPhoneByName(qeName, contacts);

  let dePhone = normalizeUgandaPhone(dePhoneRaw);
  if (!dePhone && deName) dePhone = lookupContactPhoneByName(deName, contacts);

  const bpRepPhone = normalizeUgandaPhone(bpRepPhoneRaw);

  const { items, totals } = parseBoqLineItemsFromText(text);

  return {
    boqRefNumber,
    siteId,
    siteName,
    buildPartner,
    gridPartner,
    fillingDate,
    qeName,
    qePhone,
    deName,
    dePhone,
    bpRepName,
    bpRepPhone,
    items,
    totals,
    bpSignatureDataUrl: bpSignatureDataUrl || null
  };
}

module.exports = {
  extractBoqMetadataAndItems,
  parseBoqLineItemsFromText
};