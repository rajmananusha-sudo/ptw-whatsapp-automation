const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
sharp.concurrency(1);
sharp.cache(false);
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { ORIGINALS_DIR, WORKING_DIR } = require('./store');

function formatDisplayTime(isoString, timeZone = process.env.TIMEZONE || 'Africa/Kampala') {
  if (!isoString) return '-';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).format(new Date(isoString)) + ` (${timeZone})`;
  } catch {
    return new Date(isoString).toISOString();
  }
}

async function normalizeImageToJpegBuffer(imagePath) {
  const raw = fs.readFileSync(imagePath);
  return sharp(raw)
    .rotate() // honor EXIF orientation from mobile camera
    .resize({ width: 1200, height: 900, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();
}

function overallBadge(record) {
  switch (record.overallStatus) {
    case 'FINAL_VALIDATED_OK':
      return { text: 'PTW AUTHORISED & AUDITED (OK)', bg: rgb(0.05, 0.42, 0.22), fg: rgb(1, 1, 1) };
    case 'AUTHORISED_FOR_WORK':
    case 'PENDING_STAGE3':
      return { text: 'PTW AUTHORISED FOR WORK', bg: rgb(0.06, 0.52, 0.30), fg: rgb(1, 1, 1) };
    case 'STAGE3_NOT_OK':
      return { text: 'PTW AUDIT - NOT OK (HOLD)', bg: rgb(0.75, 0.14, 0.14), fg: rgb(1, 1, 1) };
    case 'STAGE2_REJECTED':
      return { text: 'PTW REJECTED BY AUTHORISER', bg: rgb(0.75, 0.14, 0.14), fg: rgb(1, 1, 1) };
    case 'STAGE1_REJECTED':
      return { text: 'PTW REJECTED BY APPROVER', bg: rgb(0.75, 0.14, 0.14), fg: rgb(1, 1, 1) };
    case 'LOCKED_NO_ACTION':
      return { text: 'LOCKED FOR NO ACTION (FROZEN)', bg: rgb(0.32, 0.36, 0.44), fg: rgb(1, 1, 1) };
    case 'PENDING_STAGE2':
      return { text: 'STAGE 1 APPROVED - PENDING AUTHORISER', bg: rgb(0.76, 0.46, 0.04), fg: rgb(1, 1, 1) };
    default:
      return { text: 'PENDING STAGE 1 APPROVAL', bg: rgb(0.35, 0.38, 0.44), fg: rgb(1, 1, 1) };
  }
}

function wrapText(text, maxChars = 88) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    if ((current + ' ' + word).trim().length > maxChars) {
      if (current) lines.push(current);
      current = word;
    } else {
      current = (current + ' ' + word).trim();
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : ['-'];
}

async function generateStampedPdf(record) {
  const originalPath = record.originalLocalPath || path.join(ORIGINALS_DIR, `${record.id}.pdf`);
  if (!fs.existsSync(originalPath)) {
    throw new Error(`Original PDF backup missing at ${originalPath}`);
  }

  const originalBytes = fs.readFileSync(originalPath);
  const pdfDoc = await PDFDocument.load(originalBytes, { ignoreEncryption: true });
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  // 1) Compact status stamp banner at top-right of Page 1 (non-intrusive)
  const pages = pdfDoc.getPages();
  if (pages.length > 0) {
    const p1 = pages[0];
    const { width, height } = p1.getSize();
    const badge = overallBadge(record);
    const boxW = Math.min(265, width * 0.46);
    const boxH = 34;
    const boxX = width - boxW - 14;
    const boxY = height - boxH - 10;

    p1.drawRectangle({
      x: boxX,
      y: boxY,
      width: boxW,
      height: boxH,
      color: badge.bg,
      borderColor: rgb(1, 1, 1),
      borderWidth: 1
    });
    p1.drawText(badge.text, {
      x: boxX + 8,
      y: boxY + 19,
      size: 8.5,
      font: fontBold,
      color: badge.fg
    });
    const displayRef = record.ptwRefNumber || record.id;
    p1.drawText(`PTW Ref: ${displayRef}`.slice(0, 56), {
      x: boxX + 8,
      y: boxY + 7,
      size: 6.5,
      font: fontRegular,
      color: badge.fg
    });
  }

  // 2) Append Digital PTW Approval, Authorisation & Audit Validation Certificate Page
  const certPage = pdfDoc.addPage([595.28, 841.89]); // A4 portrait
  const pageW = 595.28;
  const pageH = 841.89;
  const margin = 36;
  const contentW = pageW - margin * 2;
  let cursorY = pageH - 38;

  // Header band
  certPage.drawRectangle({
    x: margin,
    y: cursorY - 48,
    width: contentW,
    height: 54,
    color: rgb(0.08, 0.16, 0.28)
  });
  certPage.drawText('PTW DIGITAL APPROVAL, AUTHORISATION & VALIDATION RECORD', {
    x: margin + 14,
    y: cursorY - 18,
    size: 12,
    font: fontBold,
    color: rgb(1, 1, 1)
  });
  certPage.drawText(
    `Permit Type: ${record.ptwType}   |   Site: ${record.siteId} (${record.siteName})   |   Country: ${record.country}`,
    {
      x: margin + 14,
      y: cursorY - 36,
      size: 8.5,
      font: fontRegular,
      color: rgb(0.86, 0.91, 0.98)
    }
  );
  cursorY -= 64;

  // Overall status banner
  const badge = overallBadge(record);
  certPage.drawRectangle({
    x: margin,
    y: cursorY - 24,
    width: contentW,
    height: 24,
    color: badge.bg
  });
  certPage.drawText(`OVERALL STATUS: ${badge.text}    (PTW Ref: ${record.ptwRefNumber || record.id})`.slice(0, 88), {
    x: margin + 12,
    y: cursorY - 16,
    size: 9.2,
    font: fontBold,
    color: badge.fg
  });
  cursorY -= 36;

  if (record.overallStatus === 'LOCKED_NO_ACTION' && record.lockedNoAction) {
    certPage.drawText(
      `FROZEN MILESTONE: ${record.lockedNoAction.lastMilestone} | Raised: ${record.lockedNoAction.raisedDate} | Locked: ${record.lockedNoAction.lockedDate}`.slice(0, 105),
      {
        x: margin + 2,
        y: cursorY + 4,
        size: 8,
        font: fontBold,
        color: rgb(0.55, 0.14, 0.14)
      }
    );
    cursorY -= 14;
  }

  const drawStageCard = (title, stageData, accentColor, pendingFallback = 'PENDING') => {
    const remarksLines = wrapText(stageData?.remarks || 'No remarks', 82).slice(0, 2);
    const boxH = 74 + remarksLines.length * 11;

    certPage.drawRectangle({
      x: margin,
      y: cursorY - boxH,
      width: contentW,
      height: boxH,
      color: rgb(0.97, 0.98, 0.99),
      borderColor: rgb(0.82, 0.85, 0.9),
      borderWidth: 1
    });
    certPage.drawRectangle({
      x: margin,
      y: cursorY - 20,
      width: contentW,
      height: 20,
      color: accentColor
    });
    certPage.drawText(title, {
      x: margin + 10,
      y: cursorY - 14,
      size: 9.5,
      font: fontBold,
      color: rgb(1, 1, 1)
    });

    const statusLabel = stageData?.decision || pendingFallback;
    const actorLabel = stageData?.actorName
      ? `${stageData.actorName} (${stageData.actorRole || ''}) ${stageData.actorPhone || ''}`.trim()
      : '-';
    const timeLabel = stageData?.timestamp ? formatDisplayTime(stageData.timestamp) : '-';

    certPage.drawText(`Decision: ${statusLabel}`, {
      x: margin + 12,
      y: cursorY - 35,
      size: 9,
      font: fontBold,
      color: rgb(0.1, 0.14, 0.2)
    });
    certPage.drawText(`Submitted By: ${actorLabel}`, {
      x: margin + 12,
      y: cursorY - 49,
      size: 8.5,
      font: fontRegular,
      color: rgb(0.18, 0.22, 0.28)
    });
    certPage.drawText(`Timestamp: ${timeLabel}`, {
      x: margin + 12,
      y: cursorY - 62,
      size: 8.5,
      font: fontRegular,
      color: rgb(0.18, 0.22, 0.28)
    });

    remarksLines.forEach((line, idx) => {
      certPage.drawText(`${idx === 0 ? 'Remarks: ' : '         '}${line}`, {
        x: margin + 12,
        y: cursorY - 75 - idx * 11,
        size: 8.2,
        font: fontRegular,
        color: rgb(0.25, 0.3, 0.36)
      });
    });

    cursorY -= boxH + 10;
  };

  drawStageCard('STAGE 1 — PTW APPROVER (NBH / DH) [MANDATORY]', record.stage1, rgb(0.14, 0.33, 0.56));
  drawStageCard('STAGE 2 — PTW AUTHORISER (DE) [MANDATORY]', record.stage2, rgb(0.55, 0.33, 0.06));
  drawStageCard(
    'STAGE 3 — PTW VALIDATOR / AUDITOR [OPTIONAL AUDIT]',
    record.stage3,
    rgb(0.08, 0.42, 0.27),
    record.overallStatus === 'AUTHORISED_FOR_WORK'
      ? 'OPTIONAL AUDIT PENDING (WORK AUTHORISED)'
      : 'OPTIONAL'
  );

  // Helper to render 2 photos side-by-side
  const drawPhotoPair = async (sectionTitle, photos, targetPageRef) => {
    if (!photos || photos.length === 0) return targetPageRef;

    if (cursorY < 210) {
      targetPageRef = pdfDoc.addPage([595.28, 841.89]);
      cursorY = pageH - 40;
    }

    targetPageRef.drawText(sectionTitle, {
      x: margin,
      y: cursorY - 12,
      size: 10,
      font: fontBold,
      color: rgb(0.1, 0.16, 0.26)
    });
    cursorY -= 20;

    const slotW = (contentW - 14) / 2;
    const slotH = 165;

    for (let i = 0; i < Math.min(2, photos.length); i++) {
      const photo = photos[i];
      const slotX = margin + i * (slotW + 14);
      const slotY = cursorY - slotH;

      targetPageRef.drawRectangle({
        x: slotX,
        y: slotY,
        width: slotW,
        height: slotH,
        color: rgb(0.96, 0.97, 0.98),
        borderColor: rgb(0.8, 0.84, 0.89),
        borderWidth: 1
      });

      if (photo.localPath && fs.existsSync(photo.localPath)) {
        try {
          const jpgBuf = await normalizeImageToJpegBuffer(photo.localPath);
          const embeddedImg = await pdfDoc.embedJpg(jpgBuf);
          const imgDims = embeddedImg.scaleToFit(slotW - 10, slotH - 28);
          const imgX = slotX + (slotW - imgDims.width) / 2;
          const imgY = slotY + 20 + (slotH - 28 - imgDims.height) / 2;

          targetPageRef.drawImage(embeddedImg, {
            x: imgX,
            y: imgY,
            width: imgDims.width,
            height: imgDims.height
          });
        } catch (err) {
          targetPageRef.drawText(`Image load error: ${err.message.slice(0, 40)}`, {
            x: slotX + 8,
            y: slotY + slotH / 2,
            size: 8,
            font: fontRegular,
            color: rgb(0.7, 0.1, 0.1)
          });
        }
      }

      targetPageRef.drawText(
        `Photo ${i + 1}: ${(photo.originalName || 'Evidence').slice(0, 32)}`,
        {
          x: slotX + 6,
          y: slotY + 7,
          size: 7.5,
          font: fontBold,
          color: rgb(0.2, 0.24, 0.3)
        }
      );
    }

    cursorY -= slotH + 14;
    return targetPageRef;
  };

  let activePage = certPage;
  if (record.stage2?.photos?.length) {
    activePage = await drawPhotoPair(
      'STAGE 2 AUTHORISER VERIFICATION EVIDENCE (2 PHOTOS)',
      record.stage2.photos,
      activePage
    );
  }
  if (record.stage3?.photos?.length) {
    activePage = await drawPhotoPair(
      'STAGE 3 AUDITOR / VALIDATOR EVIDENCE (2 PHOTOS)',
      record.stage3.photos,
      activePage
    );
  }

  activePage.drawText(
    `Generated automatically by PTW WhatsApp Approval & Validation Automation | Source: ${record.fileName}`,
    {
      x: margin,
      y: 22,
      size: 7.5,
      font: fontRegular,
      color: rgb(0.45, 0.48, 0.54)
    }
  );

  const outBytes = await pdfDoc.save();
  const workingPath = path.join(WORKING_DIR, `${record.id}_stamped.pdf`);
  fs.writeFileSync(workingPath, outBytes);
  return { workingPath, outBytes };
}

module.exports = {
  generateStampedPdf,
  formatDisplayTime
};
