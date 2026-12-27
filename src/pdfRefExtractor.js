const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const pdfParse = require('pdf-parse');
const sharp = require('sharp');
sharp.concurrency(1);
sharp.cache(false);
const { PDFDocument, PDFName, PDFRawStream } = require('pdf-lib');
const { createWorker } = require('tesseract.js');

let ocrQueue = Promise.resolve();
let sharedOcrWorker = null;
let sharedOcrIdleTimer = null;

function yieldLoop(ms = 10) {
  return new Promise((r) => setTimeout(r, ms));
}

function enqueueOcr(fn) {
  const run = ocrQueue.then(fn, fn);
  ocrQueue = run.catch(() => {});
  return run;
}

async function getSharedOcrWorker() {
  if (sharedOcrIdleTimer) {
    clearTimeout(sharedOcrIdleTimer);
    sharedOcrIdleTimer = null;
  }
  if (!sharedOcrWorker) {
    sharedOcrWorker = await createWorker('eng');
  }
  return sharedOcrWorker;
}

function scheduleOcrWorkerCleanup() {
  if (sharedOcrIdleTimer) clearTimeout(sharedOcrIdleTimer);
  sharedOcrIdleTimer = setTimeout(() => {
    const w = sharedOcrWorker;
    sharedOcrWorker = null;
    sharedOcrIdleTimer = null;
    if (w) w.terminate().catch(() => {});
  }, 5000);
  if (sharedOcrIdleTimer.unref) sharedOcrIdleTimer.unref();
}

async function shutdownOcrWorker() {
  if (sharedOcrIdleTimer) {
    clearTimeout(sharedOcrIdleTimer);
    sharedOcrIdleTimer = null;
  }
  const w = sharedOcrWorker;
  sharedOcrWorker = null;
  if (w) await w.terminate().catch(() => {});
}

const PTW_REF_REGEX =
  /\b[Il1|]{1,3}[UZN]L\s*\/\s*(?:Height|Excavation|Electrical)\s*\/?[\s\S]*?\/\s*[A-Za-z]+\s*\/\s*\d{4}\s*\/\s*\d{1,5}/i;

function titleCaseWord(w) {
  const s = String(w || '').trim();
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

function normalizePtwRefMatch(raw) {
  if (!raw) return null;
  return raw
    .replace(/^[Il1|]{1,3}([UZN])L/i, (_, c) => `II${c.toUpperCase()}L`)
    .replace(/\bCountry:\s*[A-Za-z]*\s*/gi, '')
    .replace(/^(II[UZN]L)\s*\/\s*(Height|Excavation|Electrical)\s*\/?\s*/i, (_, pfx, act) => {
      return `${pfx.toUpperCase()}/${titleCaseWord(act)}/`;
    })
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPtwRefFromFilename(fileName) {
  if (!fileName) return null;
  const base = path.basename(String(fileName), '.pdf');
  const m = base.match(
    /_PTW_(II[UZN]L)_(HEIGHT|ELECTRICAL|EXCAVATION)_(.+?)_(JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)_(\d{4})_(\d{1,5})(?:\s*\(\d+\))?$/i
  );
  if (!m) return null;
  const prefix = m[1].toUpperCase();
  const activity = titleCaseWord(m[2]);
  const partner = m[3].replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  const month = titleCaseWord(m[4]);
  const year = m[5];
  const serial = m[6].padStart(3, '0');
  return `${prefix}/${activity}/${partner}/${month}/${year}/${serial}`;
}

function formatCallablePhone(rawPhone, country = 'Uganda') {
  const raw = String(rawPhone || '').trim();
  if (!raw) return '';
  const hasPlus = raw.startsWith('+');
  const digits = raw.replace(/[^\d]/g, '');
  if (digits.length < 7 || digits.length > 15) return '';

  if (hasPlus) return `+${digits}`;
  // Local Uganda 10-digit mobile (e.g. 0772594748 -> +256772594748)
  if (digits.length === 10 && digits.startsWith('0') && /uganda/i.test(String(country || 'Uganda'))) {
    return `+256${digits.slice(1)}`;
  }
  if (digits.length === 12 && digits.startsWith('256')) {
    return `+${digits}`;
  }
  return digits;
}

function cleanSupervisorName(raw) {
  let s = String(raw || '')
    .replace(/\b(?:Date(?:\s+of\s+Issue)?|Site\s+Supervisor\s+Contact(?:\s+Number)?|Contact\s*(?:No\.?|Number)|Company\s*Type|Country|Description|Work\s*to\s*be\s*Done|PTW\s*Serial|Report\s*Generated)\b.*$/i, '')
    .replace(/[|_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || /^[-–—n/a.]+$/i.test(s) || s.length < 2) return '';
  return s.slice(0, 80);
}

function extractSupervisorFromText(text, country = 'Uganda') {
  const normalized = String(text || '').replace(/\r/g, '\n');
  if (!normalized.trim()) return { supervisorName: '', supervisorPhone: '' };

  const matchField = (patterns) => {
    for (const re of patterns) {
      const m = normalized.match(re);
      if (m && m[1]) {
        const val = cleanSupervisorName(m[1]);
        if (val) return val;
      }
    }
    return '';
  };

  const matchPhone = (patterns) => {
    for (const re of patterns) {
      const m = normalized.match(re);
      if (m && m[1]) {
        const formatted = formatCallablePhone(m[1], country);
        if (formatted) return formatted;
      }
    }
    return '';
  };

  // Priority 1: Explicit Site Supervisor fields (Height PTW)
  let supervisorName = matchField([
    /Site\s+Supervisor\s+Name\s*[:\-]\s*([^\n]+)/i
  ]);
  let supervisorPhone = matchPhone([
    /Site\s+Supervisor\s+Contact(?:\s+Number)?\s*[:\-]\s*([+\d][\d\s\-()]{6,18})/i
  ]);

  // Priority 2: Permit Raiser (Electrical PTW)
  if (!supervisorName) {
    supervisorName = matchField([
      /(?:Name\s+of\s+Permit\s+Raiser|Permit\s+Raiser\s+Name)\s*[:\-]\s*([^\n]+)/i
    ]);
  }

  // Priority 3: ESH Representative Name (Excavation PTW & fallback)
  if (!supervisorName) {
    supervisorName = matchField([
      /ESH\s+Representative\s+Name\s*[:\-]\s*([^\n]+)/i,
      /(?:Partner|Build\s+Partner)?\s*Supervisor\s+Name\s*[:\-]\s*([^\n]+)/i
    ]);
  }

  // Generic Contact No. fallback (Electrical, Excavation, or Height ESH fallback)
  if (!supervisorPhone) {
    supervisorPhone = matchPhone([
      /Contact\s*(?:No\.?|Number)\s*[:\-]\s*([+\d][\d\s\-()]{6,18})/i,
      /(?:Supervisor|Mobile|Phone)\s*(?:No\.?|Number)?\s*[:\-]\s*([+\d][\d\s\-()]{6,18})/i
    ]);
  }

  return { supervisorName, supervisorPhone };
}

async function extractPtwHeaderDetailsFromPdf(pdfPath, originalFileName = '', country = 'Uganda') {
  const fileFallback = extractPtwRefFromFilename(
    originalFileName || (pdfPath ? path.basename(pdfPath) : '')
  );
  let ptwRefNumber = fileFallback || null;
  let supervisorName = '';
  let supervisorPhone = '';

  if (!pdfPath || !fs.existsSync(pdfPath)) {
    return { ptwRefNumber, supervisorName, supervisorPhone };
  }
  const pdfBytes = fs.readFileSync(pdfPath);

  const applyTextCandidate = (text) => {
    if (!text) return;
    if (!ptwRefNumber) {
      const m = text.replace(/\s+/g, ' ').match(PTW_REF_REGEX);
      if (m) ptwRefNumber = normalizePtwRefMatch(m[0]);
    }
    const sup = extractSupervisorFromText(text, country);
    if (!supervisorName && sup.supervisorName) supervisorName = sup.supervisorName;
    if (!supervisorPhone && sup.supervisorPhone) supervisorPhone = sup.supervisorPhone;
  };

  // 1) Fast path: selectable PDF text
  try {
    const parsed = await pdfParse(pdfBytes, { max: 2 });
    const text = String(parsed.text || '').trim();
    if (text) applyTextCandidate(text);
    if (ptwRefNumber && supervisorName && supervisorPhone) {
      return { ptwRefNumber, supervisorName, supervisorPhone };
    }
  } catch {
    // Fallback to stream scan + Page 1 image OCR below
  }

  // 1b) Fallback: inspect Page 1 content streams directly via pdf-lib (load once)
  let loadedDoc = null;
  try {
    loadedDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
    const pages = loadedDoc.getPages();
    if (pages.length) {
      const contents = pages[0].node.Contents();
      const refs = contents ? (typeof contents.asArray === 'function' ? contents.asArray() : [contents]) : [];
      for (const ref of refs) {
        const stream = loadedDoc.context.lookup(ref);
        if (stream && stream.contents) {
          let raw = Buffer.from(stream.contents);
          try { raw = zlib.inflateSync(raw); } catch {}
          const s = raw.toString('latin1').replace(/[()]/g, ' ');
          applyTextCandidate(s);
        }
      }
    }
    if (ptwRefNumber && supervisorName && supervisorPhone) {
      return { ptwRefNumber, supervisorName, supervisorPhone };
    }
  } catch {}

  // 2) Serialized OCR path: jsPDF canvas-rendered PDFs store Page 1 as an embedded XObject image
  try {
    const doc = loadedDoc || (await PDFDocument.load(pdfBytes, { ignoreEncryption: true }));
    const pages = doc.getPages();
    if (!pages.length) return { ptwRefNumber, supervisorName, supervisorPhone };

    const p1 = pages[0];
    const resources = p1.node.Resources();
    const xObjects = resources ? resources.lookup(PDFName.of('XObject')) : null;
    if (!xObjects) return { ptwRefNumber, supervisorName, supervisorPhone };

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
    if (!firstImageBytes) return { ptwRefNumber, supervisorName, supervisorPhone };

    await enqueueOcr(async () => {
      const meta = await sharp(firstImageBytes).metadata();
      if (!meta.width || !meta.height) return;

      const cropTop = Math.round(meta.height * 0.01);
      const cropHeight = Math.max(120, Math.round(meta.height * 0.35));
      const fullHeaderPng = await sharp(firstImageBytes)
        .extract({
          left: 0,
          top: cropTop,
          width: meta.width,
          height: Math.min(cropHeight, meta.height - cropTop)
        })
        .resize({ width: 1000 })
        .grayscale()
        .sharpen()
        .png()
        .toBuffer();

      await yieldLoop(20);
      const worker = await getSharedOcrWorker();
      try {
        const headerRes = await worker.recognize(fullHeaderPng);
        const headerText = String(headerRes?.data?.text || '');
        const sup = extractSupervisorFromText(headerText, country);
        if (!supervisorName && sup.supervisorName) supervisorName = sup.supervisorName;
        if (!supervisorPhone && sup.supervisorPhone) supervisorPhone = sup.supervisorPhone;

        if (!ptwRefNumber) {
          const directMatch = headerText.replace(/\s+/g, ' ').trim().match(PTW_REF_REGEX);
          if (directMatch) {
            ptwRefNumber = normalizePtwRefMatch(directMatch[0]);
          } else {
            await yieldLoop(20);
            const leftPng = await sharp(firstImageBytes)
              .extract({
                left: 0,
                top: cropTop,
                width: Math.max(100, Math.round(meta.width * 0.52)),
                height: Math.min(cropHeight, meta.height - cropTop)
              })
              .resize({ width: 950 })
              .grayscale()
              .sharpen()
              .png()
              .toBuffer();
            const leftText = String((await worker.recognize(leftPng))?.data?.text || '');
            const leftMatch = leftText.replace(/\s+/g, ' ').trim().match(PTW_REF_REGEX);
            if (leftMatch) ptwRefNumber = normalizePtwRefMatch(leftMatch[0]);
          }
        }
      } finally {
        scheduleOcrWorkerCleanup();
      }
    });
  } catch (err) {
    console.warn('PTW header OCR fallback warning:', err.message);
  }

  return { ptwRefNumber, supervisorName, supervisorPhone };
}

async function extractPtwRefFromPdf(pdfPath, originalFileName = '') {
  const details = await extractPtwHeaderDetailsFromPdf(pdfPath, originalFileName);
  return details.ptwRefNumber;
}

module.exports = {
  extractPtwRefFromPdf,
  extractPtwHeaderDetailsFromPdf,
  extractSupervisorFromText,
  extractPtwRefFromFilename,
  normalizePtwRefMatch,
  formatCallablePhone,
  enqueueOcr,
  getSharedOcrWorker,
  scheduleOcrWorkerCleanup,
  shutdownOcrWorker
};
