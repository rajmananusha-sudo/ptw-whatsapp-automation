const fs = require('fs');
const zlib = require('zlib');
const pdfParse = require('pdf-parse');
const sharp = require('sharp');
sharp.concurrency(1);
sharp.cache(false);
const { PDFDocument, PDFName, PDFRawStream } = require('pdf-lib');
const { createWorker } = require('tesseract.js');

const PTW_REF_REGEX = /[Il1|]{2}[UZN]L\s*\/\s*[A-Za-z]+\s*\/[\s\S]*?\/\s*[A-Za-z]+\s*\/\s*\d{4}\s*\/\s*\d{1,5}/i;

function normalizePtwRefMatch(raw) {
  if (!raw) return null;
  return raw
    .replace(/^[Il1|]{2}([UZN])L/i, (_, c) => `II${c.toUpperCase()}L`)
    .replace(/\bCountry:\s*[A-Za-z]+\s*/gi, '')
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

async function extractPtwRefFromPdf(pdfPath) {
  if (!pdfPath || !fs.existsSync(pdfPath)) return null;
  const pdfBytes = fs.readFileSync(pdfPath);

  // 1) Fast path: selectable PDF text (e.g. pdfkit or text PDFs)
  try {
    const parsed = await pdfParse(pdfBytes, { max: 2 });
    const text = String(parsed.text || '').replace(/\s+/g, ' ').trim();
    if (text) {
      const m = text.match(PTW_REF_REGEX);
      if (m) return normalizePtwRefMatch(m[0]);
    }
  } catch {
    // Fallback to stream scan + Page 1 image OCR below
  }

  // 1b) Fallback: inspect Page 1 content streams directly via pdf-lib (handles pdf-lib / uncompressed text)
  try {
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const pages = doc.getPages();
    if (pages.length) {
      const contents = pages[0].node.Contents();
      const refs = contents ? (typeof contents.asArray === 'function' ? contents.asArray() : [contents]) : [];
      for (const ref of refs) {
        const stream = doc.context.lookup(ref);
        if (stream && stream.contents) {
          let raw = Buffer.from(stream.contents);
          try { raw = zlib.inflateSync(raw); } catch {}
          const s = raw.toString('latin1').replace(/[()]/g, ' ').replace(/\s+/g, ' ');
          const m = s.match(PTW_REF_REGEX);
          if (m) return normalizePtwRefMatch(m[0]);
        }
      }
    }
  } catch {}

  // 2) OCR path: jsPDF canvas-rendered PDFs store Page 1 as an embedded XObject image
  try {
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const pages = doc.getPages();
    if (!pages.length) return null;

    const p1 = pages[0];
    const resources = p1.node.Resources();
    const xObjects = resources ? resources.lookup(PDFName.of('XObject')) : null;
    if (!xObjects) return null;

    let firstImageBytes = null;
    for (const key of xObjects.keys()) {
      const stream = xObjects.lookup(key);
      if (stream instanceof PDFRawStream) {
        const subtype = stream.dict.get(PDFName.of('Subtype'));
        if (subtype && subtype.toString() === '/Image') {
          firstImageBytes = Buffer.from(stream.contents);
          break;
        }
      }
    }
    if (!firstImageBytes) return null;

    const meta = await sharp(firstImageBytes).metadata();
    if (!meta.width || !meta.height) return null;

    // Crop left column top metadata block (0.49 excludes right-side "Country: Uganda"; fallback to 0.75 if wider)
    const worker = await createWorker('eng');
    try {
      for (const widthRatio of [0.49, 0.75]) {
        const cropLeft = 0;
        const cropTop = Math.round(meta.height * 0.02);
        const cropWidth = Math.max(100, Math.round(meta.width * widthRatio));
        const cropHeight = Math.max(100, Math.round(meta.height * 0.30));

        const croppedPng = await sharp(firstImageBytes)
          .extract({
            left: cropLeft,
            top: cropTop,
            width: Math.min(cropWidth, meta.width),
            height: Math.min(cropHeight, meta.height - cropTop)
          })
          .resize({ width: 1100 })
          .grayscale()
          .sharpen()
          .png()
          .toBuffer();

        const ocrResult = await worker.recognize(croppedPng);
        const ocrText = String(ocrResult?.data?.text || '').replace(/\s+/g, ' ').trim();
        const match = ocrText.match(PTW_REF_REGEX);
        if (match) {
          return normalizePtwRefMatch(match[0]);
        }
      }
    } finally {
      await worker.terminate().catch(() => {});
    }
  } catch (err) {
    console.warn('PTW Ref OCR fallback warning:', err.message);
  }

  return null;
}

module.exports = {
  extractPtwRefFromPdf,
  normalizePtwRefMatch
};
