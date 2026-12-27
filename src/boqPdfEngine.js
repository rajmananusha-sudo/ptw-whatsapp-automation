const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const sharp = require('sharp');
sharp.cache(false);
sharp.concurrency(1);
const { formatDisplayTime } = require('./pdfEngine');

function safeText(str) {
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function removeSignatureBackground(imgBuf) {
  try {
    const { data, info } = await sharp(imgBuf)
      .rotate()
      .resize({ width: 520, height: 260, fit: 'inside', withoutEnlargement: true })
      .grayscale()
      .normalize()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const { width, height } = info;
    if (!width || !height || !data.length) return imgBuf;

    // Estimate paper background brightness using 75th percentile luminance
    const hist = new Uint32Array(256);
    for (let i = 0; i < data.length; i++) hist[data[i]]++;
    const target = Math.floor(data.length * 0.75);
    let cum = 0;
    let p75 = 220;
    for (let v = 0; v < 256; v++) {
      cum += hist[v];
      if (cum >= target) {
        p75 = v;
        break;
      }
    }
    const cutoff = Math.min(220, Math.max(110, p75 - 22));

    const rgba = Buffer.alloc(width * height * 4);
    let inkPixels = 0;
    for (let i = 0; i < data.length; i++) {
      const lum = data[i];
      const o = i * 4;
      if (lum >= cutoff) {
        rgba[o] = 255;
        rgba[o + 1] = 255;
        rgba[o + 2] = 255;
        rgba[o + 3] = 0;
      } else {
        const strength = Math.min(1, ((cutoff - lum) / Math.max(1, cutoff)) * 2.1);
        const alpha = Math.max(40, Math.min(255, Math.round(strength * 255)));
        rgba[o] = 15;
        rgba[o + 1] = 23;
        rgba[o + 2] = 42;
        rgba[o + 3] = alpha;
        inkPixels++;
      }
    }

    if (inkPixels === 0) {
      return await sharp(imgBuf).png().toBuffer();
    }

    let outSharp = sharp(rgba, { raw: { width, height, channels: 4 } });
    try {
      const trimmed = await outSharp.trim({ threshold: 10 }).png().toBuffer();
      return trimmed;
    } catch {
      return await sharp(rgba, { raw: { width, height, channels: 4 } }).png().toBuffer();
    }
  } catch {
    return imgBuf;
  }
}

async function cleanSignatureToDataUrl(imgBuf) {
  const pngBuf = await removeSignatureBackground(imgBuf);
  return `data:image/png;base64,${pngBuf.toString('base64')}`;
}

function fmtUgx(n) {
  const num = Math.round(Number(n || 0));
  return num.toLocaleString('en-US');
}

function truncateText(str, maxLen) {
  const s = safeText(str);
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 3)) + '...';
}

async function rebuildBoqPdfWithApproval(record) {
  // Generate a clean Final Approved BOQ PDF without the initial unvalidated Grid BOQ line-item pages
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageW = 595.28;
  const pageH = 841.89;
  const margin = 28;

  let page = pdfDoc.addPage([pageW, pageH]);
  let y = pageH - 28;

  // Header Banner
  page.drawRectangle({
    x: margin,
    y: y - 42,
    width: pageW - margin * 2,
    height: 42,
    color: rgb(0.06, 0.14, 0.28)
  });
  page.drawText('IMAPP AFRICA (PTW+BOQ) - GRID BOQ VALIDATION & APPROVAL', {
    x: margin + 10,
    y: y - 18,
    size: 11,
    font: bold,
    color: rgb(1, 1, 1)
  });
  page.drawText(
    safeText(`Ref: ${record.boqRefNumber || record.id} | Status: ${record.overallStatus}`),
    { x: margin + 10, y: y - 33, size: 8.5, font, color: rgb(0.75, 0.86, 1) }
  );
  y -= 54;

  // Metadata Box
  page.drawRectangle({
    x: margin,
    y: y - 74,
    width: pageW - margin * 2,
    height: 74,
    color: rgb(0.96, 0.97, 0.99),
    borderColor: rgb(0.8, 0.85, 0.92),
    borderWidth: 0.75
  });
  const metaLines = [
    `Site: ${record.siteId} - ${record.siteName || '-'} | Country: ${record.country || 'Uganda'}`,
    `Build Partner: ${record.buildPartner || '-'} | Grid Partner: ${record.gridPartner || '-'}`,
    `QE: ${record.qeName || '-'} (${record.qePhone || '-'}) | Validated: ${record.stage1?.timestamp ? formatDisplayTime(record.stage1.timestamp) : 'PENDING'}`,
    `DE: ${record.deName || '-'} (${record.dePhone || '-'}) | Approved: ${record.stage2?.timestamp ? formatDisplayTime(record.stage2.timestamp) : 'PENDING'}`,
    `BP Rep: ${record.bpRepName || '-'} (${record.bpRepPhone || '-'})`
  ];
  let my = y - 14;
  for (const ml of metaLines) {
    page.drawText(truncateText(ml, 102), {
      x: margin + 8,
      y: my,
      size: 8.2,
      font,
      color: rgb(0.12, 0.16, 0.24)
    });
    my -= 13;
  }
  y -= 84;

  // Financial Summary Strip
  const totals = record.totals || {};
  page.drawRectangle({
    x: margin,
    y: y - 34,
    width: pageW - margin * 2,
    height: 34,
    color: rgb(0.91, 0.97, 0.93),
    borderColor: rgb(0.13, 0.65, 0.35),
    borderWidth: 1
  });
  page.drawText(
    `Submitted Total: UGX ${fmtUgx(totals.submittedTotal)}   |   QE Validated: UGX ${fmtUgx(totals.qeTotal)}   |   FINAL APPROVED AMOUNT: UGX ${fmtUgx(totals.finalApprovedTotal)}`,
    { x: margin + 10, y: y - 21, size: 8.8, font: bold, color: rgb(0.08, 0.38, 0.2) }
  );
  y -= 46;

  // Filter to active items (any qty > 0 or remarks or autoLabour) so the PDF table stays crisp and readable
  const activeItems = (record.items || []).filter(
    (it) =>
      it.autoLabour ||
      Number(it.submittedQty || 0) > 0 ||
      Number(it.qeQty || 0) > 0 ||
      Number(it.deQty || 0) > 0 ||
      Boolean(it.qeRemark) ||
      Boolean(it.deRemark)
  );

  const colX = [margin, margin + 88, margin + 235, margin + 268, margin + 318, margin + 350, margin + 382, margin + 416, margin + 478];
  const drawTableHeader = () => {
    page.drawRectangle({
      x: margin,
      y: y - 18,
      width: pageW - margin * 2,
      height: 18,
      color: rgb(0.12, 0.23, 0.37)
    });
    const headers = ['Code', 'Description', 'UOM', 'Rate', 'Sub', 'QE', 'DE', 'Final Amt', 'Remark'];
    headers.forEach((h, i) => {
      page.drawText(h, { x: colX[i] + 2, y: y - 13, size: 7.2, font: bold, color: rgb(1, 1, 1) });
    });
    y -= 20;
  };

  drawTableHeader();

  for (const it of activeItems) {
    if (y < 60) {
      page = pdfDoc.addPage([pageW, pageH]);
      y = pageH - 36;
      drawTableHeader();
    }

    const rowH = 16;
    if (it.autoLabour) {
      page.drawRectangle({
        x: margin,
        y: y - rowH,
        width: pageW - margin * 2,
        height: rowH,
        color: rgb(0.94, 0.96, 1)
      });
    }
    const remark = safeText(it.deRemark || it.qeRemark || '');
    const vals = [
      truncateText(it.itemCode, 18),
      truncateText(it.description, 32),
      truncateText(it.uom, 6),
      it.autoLabour ? '18%' : fmtUgx(it.unitPrice),
      it.autoLabour ? '-' : String(it.submittedQty || 0),
      it.autoLabour ? '-' : String(it.qeQty ?? it.submittedQty ?? 0),
      it.autoLabour ? '-' : String(it.deQty ?? it.qeQty ?? it.submittedQty ?? 0),
      fmtUgx(it.deAmount ?? it.qeAmount ?? it.submittedAmount ?? 0),
      truncateText(remark || '-', 14)
    ];

    vals.forEach((val, i) => {
      page.drawText(val, {
        x: colX[i] + 2,
        y: y - 11,
        size: 6.8,
        font: it.autoLabour || i === 7 ? bold : font,
        color: rgb(0.1, 0.14, 0.2)
      });
    });

    page.drawLine({
      start: { x: margin, y: y - rowH },
      end: { x: pageW - margin, y: y - rowH },
      thickness: 0.4,
      color: rgb(0.85, 0.88, 0.92)
    });
    y -= rowH;
  }

  // Stage Remarks & Signatures Footer
  if (y < 145) {
    page = pdfDoc.addPage([pageW, pageH]);
    y = pageH - 40;
  }
  y -= 10;
  page.drawText(`QE Remarks: ${truncateText(record.stage1?.remarks || '-', 95)}`, {
    x: margin,
    y,
    size: 8,
    font,
    color: rgb(0.15, 0.2, 0.3)
  });
  y -= 13;
  page.drawText(`DE Final Remarks: ${truncateText(record.stage2?.remarks || '-', 95)}`, {
    x: margin,
    y,
    size: 8,
    font: bold,
    color: rgb(0.1, 0.35, 0.18)
  });
  y -= 18;

  const sigGap = 10;
  const sigBoxW = (pageW - margin * 2 - sigGap * 2) / 3;
  const sigBoxH = 74;
  const bpSig = record.bpSignatureDataUrl || record.stage3?.signatureDataUrl || null;
  const sigStages = [
    { label: `QE Sign: ${truncateText(record.stage1?.actorName || record.qeName || '-', 24)}`, dataUrl: record.stage1?.signatureDataUrl, x: margin, w: sigBoxW },
    { label: `DE Sign: ${truncateText(record.stage2?.actorName || record.deName || '-', 24)}`, dataUrl: record.stage2?.signatureDataUrl, x: margin + sigBoxW + sigGap, w: sigBoxW },
    { label: `BP Sign: ${truncateText(record.bpRepName || record.buildPartner || '-', 24)}`, dataUrl: bpSig, x: margin + (sigBoxW + sigGap) * 2, w: sigBoxW }
  ];
  for (const s of sigStages) {
    page.drawRectangle({
      x: s.x,
      y: y - sigBoxH,
      width: s.w,
      height: sigBoxH,
      color: rgb(1, 1, 1),
      borderColor: rgb(0.75, 0.8, 0.88),
      borderWidth: 0.75
    });
    page.drawText(s.label, {
      x: s.x + 6,
      y: y - 12,
      size: 7,
      font: bold,
      color: rgb(0.15, 0.2, 0.3)
    });
    if (s.dataUrl && s.dataUrl.includes('base64,')) {
      try {
        const b64 = s.dataUrl.split('base64,')[1];
        const rawBytes = Buffer.from(b64, 'base64');
        const imgBytes = await removeSignatureBackground(rawBytes);
        const embedded = await pdfDoc.embedPng(imgBytes);
        const boxWidth = s.w - 14;
        const boxHeight = sigBoxH - 22;
        const dims = embedded.scaleToFit(boxWidth, boxHeight);
        const drawX = s.x + 7 + (boxWidth - dims.width) / 2;
        const drawY = y - sigBoxH + 5 + (boxHeight - dims.height) / 2;

        page.drawImage(embedded, {
          x: drawX,
          y: drawY,
          width: dims.width,
          height: dims.height
        });
      } catch {}
    }
  }

  const pdfBytes = await pdfDoc.save();
  fs.writeFileSync(record.workingPdfPath, pdfBytes);
  return pdfBytes;
}

module.exports = {
  rebuildBoqPdfWithApproval,
  removeSignatureBackground,
  cleanSignatureToDataUrl
};
