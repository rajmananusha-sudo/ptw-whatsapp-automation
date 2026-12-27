const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const pdfParse = require('pdf-parse');
const { PDFDocument, PDFName, PDFRawStream } = require('pdf-lib');
const { createWorker } = require('tesseract.js');
const {
  normalizeUgandaPhone,
  createInitialBoqItems,
  recalculateBoqTotals
} = require('./boqCatalog');

let boqOcrWorker = null;
async function getBoqOcrWorker() {
  if (!boqOcrWorker) {
    boqOcrWorker = await createWorker('eng');
  }
  return boqOcrWorker;
}

async function extractEmbeddedJpegsFromPdf(buf, maxImages = 5) {
  const imgs = [];
  const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
  for (const page of doc.getPages()) {
    const res = page.node.Resources();
    if (!res) continue;
    const xObj = res.lookup(PDFName.of('XObject'));
    if (!xObj || typeof xObj.entries !== 'function') continue;
    for (const [, ref] of xObj.entries()) {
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

  // Image-based PDF fallback: OCR embedded page images
  try {
    const imgs = await extractEmbeddedJpegsFromPdf(buf, 5);
    if (imgs.length) {
      const worker = await getBoqOcrWorker();
      const chunks = [];
      for (const img of imgs) {
        const res = await worker.recognize(img);
        if (res?.data?.text) chunks.push(res.data.text);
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
      const v = m[1].replace(/\s+/g, ' ').trim();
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
  const cleaned = String(tok || '').replace(/,/g, '').trim();
  if (!cleaned) return NaN;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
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
    const idx = lines.findIndex((l) => l.toUpperCase().includes(code.toUpperCase()));
    if (idx === -1) continue;

    // Look at the matched line and next 2 lines for numbers (Qty, Unit Price, Amount)
    const windowText = lines.slice(idx, idx + 3).join(' ');
    const afterCode = windowText.slice(windowText.toUpperCase().indexOf(code.toUpperCase()) + code.length);
    const numTokens = afterCode.match(/\b\d{1,3}(?:,\d{3})*(?:\.\d+)?\b|\b\d+(?:\.\d+)?\b/g) || [];
    const nums = numTokens.map(parseNumberToken).filter((n) => Number.isFinite(n) && n >= 0);

    if (nums.length > 0) {
      const price = it.unitPrice;
      let detectedQty = 0;

      // Heuristic: if unitPrice appears in nums, the qty is usually right before or after it,
      // or amount/unitPrice gives qty.
      const priceIdx = price > 0 ? nums.findIndex((n) => Math.abs(n - price) < 1) : -1;
      if (priceIdx > 0 && nums[priceIdx - 1] > 0 && nums[priceIdx - 1] <= 100000) {
        detectedQty = nums[priceIdx - 1];
      } else if (priceIdx >= 0 && nums[priceIdx + 1] !== undefined && nums[priceIdx + 1] > 0) {
        // Could be amount or qty
        const candidate = nums[priceIdx + 1];
        if (price > 0 && candidate >= price && candidate % price === 0) {
          detectedQty = candidate / price;
        } else if (candidate <= 100000) {
          detectedQty = candidate;
        }
      } else {
        // Pick first reasonable quantity
        const firstSmall = nums.find((n) => n > 0 && n <= 50000 && Math.abs(n - price) >= 1);
        if (firstSmall !== undefined) detectedQty = firstSmall;
      }

      if (detectedQty > 0) {
        it.submittedQty = detectedQty;
        it.qeQty = detectedQty;
        it.deQty = detectedQty;
      }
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
    /(?:Build\s*Partner\s*(?:Rep(?:resentative)?|Supervisor|Engineer)\s*Name|Partner\s*Rep(?:resentative)?\s*Name|Site\s*Supervisor\s*Name)\s*[:\-]\s*([^\n\r]+)/i
  ]);

  const bpRepPhoneRaw = matchLabelValue(text, [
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
