const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const pdfParse = require('pdf-parse');
const sharp = require('sharp');
sharp.cache(false);
sharp.concurrency(1);
const { PDFDocument, PDFName, PDFRawStream } = require('pdf-lib');
const { createWorker, PSM } = require('tesseract.js');
const {
  normalizeUgandaPhone,
  createInitialBoqItems,
  recalculateBoqTotals
} = require('./boqCatalog');

let boqOcrWorker = null;
async function getBoqOcrWorker() {
  if (!boqOcrWorker) {
    boqOcrWorker = await createWorker('eng');
    await boqOcrWorker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
  }
  return boqOcrWorker;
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
    if (!meta.width || meta.width < 10) return rawImgBuf;
    const targetW = Math.min(2200, Math.max(meta.width, Math.round(meta.width * 2.3)));
    return await sharp(rawImgBuf)
      .resize({ width: targetW })
      .grayscale()
      .linear(1.25, -20)
      .sharpen()
      .png()
      .toBuffer();
  } catch {
    return rawImgBuf;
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
      .resize({ width: Math.min(2000, Math.round(w * 2.1)) })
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
      // Extract literal (...) and hex <...> strings in PDF text operators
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

async function extractBoqPdfText(pdfPath) {
  const buf = fs.readFileSync(pdfPath);
  let text = '';
  try {
    const parsed = await pdfParse(buf);
    text = String(parsed?.text || '').trim();
  } catch {}

  if (text.length >= 120) {
    return text;
  }

  // Fallback 1: direct pdf-lib content stream text extraction (handles cases where pdf-parse conflicts)
  const libText = await extractTextViaPdfLib(buf);
  if (libText.length >= 120) {
    return libText;
  }
  if (libText.length > text.length) text = libText;

  // Image-based PDF fallback: OCR embedded page images (upscaled + overlap strip across page breaks)
  try {
    const imgs = await extractEmbeddedJpegsFromPdf(buf, 8);
    if (imgs.length) {
      const worker = await getBoqOcrWorker();
      const chunks = [];
      for (let i = 0; i < imgs.length; i++) {
        const pre = await preprocessImageForOcr(imgs[i]);
        const res = await worker.recognize(pre);
        if (res?.data?.text) chunks.push(res.data.text);
        if (i + 1 < imgs.length) {
          const overlap = await buildPageBreakOverlapStrip(imgs[i], imgs[i + 1]);
          if (overlap) {
            const ovRes = await worker.recognize(overlap);
            if (ovRes?.data?.text) chunks.push(ovRes.data.text);
          }
        }
      }
      const ocrText = chunks.join('\n').trim();
      if (ocrText.length > text.length) return ocrText;
    }
  } catch {}

  return text;
}

function matchLabelValue(text, patterns) {
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      let v = m[1].replace(/\s+/g, ' ').trim();
      // Strip trailing next-field leak like "- QE Name: -"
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
  const cleaned = String(tok || '')
    .replace(/,/g, '')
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

  // 1. Clean multiple of unitPrice at end of row (e.g., 1600000 1 1600000 or 245000 245000)
  const lastNum = nums[nums.length - 1];
  if (price > 0 && nums.length >= 2 && lastNum >= price && lastNum % price === 0) {
    return lastNum / price;
  }

  // 2. Explicit Qty column right before Amount at end of row (e.g., [200000, 2, 800000] or [2974930, 1, 2974980])
  if (nums.length >= 2 && price >= 1000) {
    const prevNum = nums[nums.length - 2];
    if (prevNum > 0 && prevNum <= 500 && lastNum >= price * 0.5) {
      return prevNum;
    }
  }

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
    // Handles OCR reading code + qty only (e.g. "BA-300000-C-00-ZZ-ZZ-200 1"), avoiding truncated price suffixes like 500 from 11500
    detectedQty = nums[0];
  } else if (nums.length >= 2 && nums[0] > 0 && nums[0] <= 500 && price >= 1000 && Math.abs(lastNum - nums[0] * price) <= price * 0.25) {
    // Handles OCR reading qty + slightly garbled amount (e.g. "1 4,300" or "1 2,974,980")
    detectedQty = nums[0];
  } else if (price >= 1000 && lastNum >= price * 0.8 && nums.length >= 2) {
    // Handles OCR slightly misreading unitPrice or amount (e.g. 2974930 1 2974980 or 3100000 3100000)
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
    const suffix = code.slice(-3); // e.g. '197', '200', '202'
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
  const text = await extractBoqPdfText(pdfPath);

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
    totals
  };
}

module.exports = {
  extractBoqMetadataAndItems,
  parseBoqLineItemsFromText
};
