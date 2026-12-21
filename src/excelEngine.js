const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { DATA_DIR } = require('./store');
const { formatDisplayTime } = require('./pdfEngine');

function diffMinutes(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.round(ms / 60000);
}

function styleHeaderRow(row, fillHex = '1E3A5F') {
  row.height = 24;
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: `FF${fillHex}` } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      bottom: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      left: { style: 'thin', color: { argb: 'FFD1D5DB' } },
      right: { style: 'thin', color: { argb: 'FFD1D5DB' } }
    };
  });
}

function statusFill(status) {
  const s = String(status || '').toUpperCase();
  if (
    s.includes('FINAL_VALIDATED_OK') ||
    s.includes('AUTHORISED_FOR_WORK') ||
    s === 'APPROVED' ||
    s === 'APPROVED FOR WORK' ||
    s === 'OK'
  ) {
    return 'DCFCE7';
  }
  if (s.includes('REJECT') || s.includes('NOT_OK') || s === 'NOT OK') {
    return 'FEE2E2';
  }
  if (s.includes('LOCKED')) {
    return 'E2E8F0';
  }
  if (s.includes('PENDING') || s.includes('OPTIONAL')) {
    return 'FEF3C7';
  }
  return 'F3F4F6';
}

async function generateExcelReport(records, watchDir, fileName = 'PTW_Workflow_Summary_Report.xlsx') {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PTW WhatsApp Automation';
  workbook.created = new Date();

  // ========================
  // 1. EXECUTIVE SUMMARY
  // ========================
  const summarySheet = workbook.addWorksheet('Executive Summary', {
    views: [{ showGridLines: true }]
  });

  summarySheet.mergeCells('A1:H1');
  const titleCell = summarySheet.getCell('A1');
  titleCell.value = 'PTW WHATSAPP APPROVAL, AUTHORISATION & VALIDATION SUMMARY';
  titleCell.font = { bold: true, size: 14, color: { argb: 'FFFFFFFF' } };
  titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  titleCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  summarySheet.getRow(1).height = 32;

  summarySheet.mergeCells('A2:H2');
  const subCell = summarySheet.getCell('A2');
  subCell.value = `Generated: ${formatDisplayTime(new Date().toISOString())} | Source Folder: ${watchDir}`;
  subCell.font = { italic: true, size: 10, color: { argb: 'FF475569' } };
  summarySheet.getRow(2).height = 20;

  const total = records.length;
  const pendingS1 = records.filter((r) => r.overallStatus === 'PENDING_STAGE1').length;
  const pendingS2 = records.filter((r) => r.overallStatus === 'PENDING_STAGE2').length;
  const authorisedOnly = records.filter((r) =>
    ['AUTHORISED_FOR_WORK', 'PENDING_STAGE3'].includes(r.overallStatus)
  ).length;
  const auditedOk = records.filter((r) => r.overallStatus === 'FINAL_VALIDATED_OK').length;
  const totalClearedToWork = authorisedOnly + auditedOk;
  const lockedNoAction = records.filter((r) => r.overallStatus === 'LOCKED_NO_ACTION').length;
  const rejectedHold = records.filter((r) =>
    ['STAGE1_REJECTED', 'STAGE2_REJECTED', 'STAGE3_NOT_OK', 'LOCKED_NO_ACTION'].includes(r.overallStatus)
  ).length;

  const completedDurations = records
    .filter((r) => r.stage2?.decision === 'APPROVED FOR WORK' && r.stage2?.timestamp)
    .map((r) => diffMinutes(r.createdAt, r.stage2.timestamp))
    .filter((m) => m !== null);
  const avgTurnaround =
    completedDurations.length > 0
      ? Math.round(completedDurations.reduce((a, b) => a + b, 0) / completedDurations.length)
      : 0;

  const kpiHeader = summarySheet.addRow(['Metric', 'Count / Value', 'Share']);
  summarySheet.getRow(4).height = 22;
  styleHeaderRow(kpiHeader, '1E3A5F');

  const kpiRows = [
    ['Total PTWs Tracked', total, '100%'],
    ['Pending Stage 1 (PTW Approver)', pendingS1, total ? `${Math.round((pendingS1 / total) * 100)}%` : '0%'],
    ['Pending Stage 2 (PTW Authoriser — Mandatory)', pendingS2, total ? `${Math.round((pendingS2 / total) * 100)}%` : '0%'],
    ['Authorised for Work (Optional Audit Pending)', authorisedOnly, total ? `${Math.round((authorisedOnly / total) * 100)}%` : '0%'],
    ['Optional Audit Completed (OK)', auditedOk, total ? `${Math.round((auditedOk / total) * 100)}%` : '0%'],
    ['Total Cleared for Work (Stage 2+ Authorised)', totalClearedToWork, total ? `${Math.round((totalClearedToWork / total) * 100)}%` : '0%'],
    ['Rejected / Hold (Not OK & Locked)', rejectedHold, total ? `${Math.round((rejectedHold / total) * 100)}%` : '0%'],
    ['  ↳ Locked for No Action (Included Above)', lockedNoAction, total ? `${Math.round((lockedNoAction / total) * 100)}%` : '0%'],
    ['Avg Authorisation Turnaround (Minutes to Stage 2)', avgTurnaround, '-']
  ];

  for (const rowData of kpiRows) {
    const r = summarySheet.addRow(rowData);
    r.eachCell((c, idx) => {
      c.font = { size: 10, bold: idx === 1 };
      c.alignment = { vertical: 'middle', horizontal: idx === 1 ? 'left' : 'center' };
      c.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  }

  summarySheet.addRow([]);
  const typeHeader = summarySheet.addRow([
    'PTW Category',
    'Total',
    'Pending S1',
    'Pending S2',
    'Authorised (S2)',
    'Audited OK (S3)',
    'Rejected / Hold (incl. Locked)',
    'Locked (No Action)'
  ]);
  styleHeaderRow(typeHeader, '0F766E');

  const types = ['Excavation PTW', 'Height PTW', 'Electrical PTW'];
  for (const t of types) {
    const subset = records.filter((r) => r.ptwType === t);
    const row = summarySheet.addRow([
      t,
      subset.length,
      subset.filter((r) => r.overallStatus === 'PENDING_STAGE1').length,
      subset.filter((r) => r.overallStatus === 'PENDING_STAGE2').length,
      subset.filter((r) => ['AUTHORISED_FOR_WORK', 'PENDING_STAGE3'].includes(r.overallStatus)).length,
      subset.filter((r) => r.overallStatus === 'FINAL_VALIDATED_OK').length,
      subset.filter((r) => ['STAGE1_REJECTED', 'STAGE2_REJECTED', 'STAGE3_NOT_OK', 'LOCKED_NO_ACTION'].includes(r.overallStatus)).length,
      subset.filter((r) => r.overallStatus === 'LOCKED_NO_ACTION').length
    ]);
    row.eachCell((c, idx) => {
      c.font = { size: 10, bold: idx === 1 };
      c.alignment = { vertical: 'middle', horizontal: idx === 1 ? 'left' : 'center' };
      c.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  }

  summarySheet.columns = [
    { width: 42 },
    { width: 16 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 16 },
    { width: 18 },
    { width: 18 }
  ];

  // ========================
  // 2. PTW FLOW TRACKER
  // ========================
  const trackerSheet = workbook.addWorksheet('PTW Flow Tracker', {
    views: [{ state: 'frozen', ySplit: 1 }]
  });

  const trackerHeaders = [
    'PTW Reference Number',
    'Workflow ID',
    'Country',
    'Site ID',
    'Site Name',
    'Site Supervisor',
    'Supervisor Contact',
    'PTW Type',
    'PDF File Name',
    'Overall Status',
    'Detected At',
    'Last Updated',
    'Stage 1 Decision (Approver)',
    'Stage 1 By',
    'Stage 1 Time',
    'Stage 1 Remarks',
    'Stage 2 Decision (Authoriser)',
    'Stage 2 By',
    'Stage 2 Time',
    'Stage 2 Photos',
    'Stage 2 Remarks',
    'Stage 3 Decision (Validator)',
    'Stage 3 By',
    'Stage 3 Time',
    'Stage 3 Photos',
    'Stage 3 Remarks',
    'Cycle Time (Mins)',
    'Drive PDF Path'
  ];

  const tHead = trackerSheet.addRow(trackerHeaders);
  styleHeaderRow(tHead, '1E3A5F');

  for (const rec of records) {
    const endTime = rec.stage3?.timestamp || rec.stage2?.timestamp || rec.stage1?.timestamp || null;
    const cycleMins = diffMinutes(rec.createdAt, endTime);

    const row = trackerSheet.addRow([
      rec.ptwRefNumber || rec.id,
      rec.id,
      rec.country,
      rec.siteId,
      rec.siteName,
      rec.supervisorName || '-',
      rec.supervisorPhone || '-',
      rec.ptwType,
      rec.fileName,
      rec.overallStatus === 'LOCKED_NO_ACTION'
        ? `LOCKED FOR NO ACTION (${rec.lockedNoAction?.lastMilestone || 'Frozen'})`
        : rec.overallStatus,
      formatDisplayTime(rec.createdAt),
      formatDisplayTime(rec.updatedAt),
      rec.stage1?.decision || 'PENDING',
      rec.stage1?.actorName ? `${rec.stage1.actorName} (${rec.stage1.actorRole || ''})` : '-',
      rec.stage1?.timestamp ? formatDisplayTime(rec.stage1.timestamp) : '-',
      rec.stage1?.remarks || '-',
      rec.stage2?.decision ||
        (rec.stage1?.decision === 'REJECTED' || rec.overallStatus === 'LOCKED_NO_ACTION'
          ? 'STOPPED'
          : 'PENDING'),
      rec.stage2?.actorName ? `${rec.stage2.actorName} (${rec.stage2.actorRole || ''})` : '-',
      rec.stage2?.timestamp ? formatDisplayTime(rec.stage2.timestamp) : '-',
      rec.stage2?.photos?.length || 0,
      rec.stage2?.remarks || '-',
      rec.stage3?.decision ||
        (['STAGE1_REJECTED', 'STAGE2_REJECTED', 'LOCKED_NO_ACTION'].includes(rec.overallStatus)
          ? 'STOPPED'
          : rec.overallStatus === 'AUTHORISED_FOR_WORK'
            ? 'OPTIONAL_PENDING'
            : 'PENDING'),
      rec.stage3?.actorName ? `${rec.stage3.actorName} (${rec.stage3.actorRole || ''})` : '-',
      rec.stage3?.timestamp ? formatDisplayTime(rec.stage3.timestamp) : '-',
      rec.stage3?.photos?.length || 0,
      rec.stage3?.remarks || '-',
      cycleMins !== null ? cycleMins : '-',
      rec.drivePath
    ]);

    row.eachCell((cell, colIdx) => {
      cell.font = { size: 9.5 };
      cell.alignment = { vertical: 'middle', wrapText: true };
      cell.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      if ([10, 13, 17, 22].includes(colIdx)) {
        cell.font = { size: 9.5, bold: true };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: `FF${statusFill(cell.value)}` }
        };
      }
    });
  }

  trackerSheet.columns = [
    { width: 38 }, { width: 18 }, { width: 12 }, { width: 14 }, { width: 22 }, { width: 20 }, { width: 18 }, { width: 18 },
    { width: 38 }, { width: 22 }, { width: 24 }, { width: 24 },
    { width: 18 }, { width: 22 }, { width: 24 }, { width: 26 },
    { width: 20 }, { width: 22 }, { width: 24 }, { width: 14 }, { width: 26 },
    { width: 18 }, { width: 22 }, { width: 24 }, { width: 14 }, { width: 26 },
    { width: 16 }, { width: 55 }
  ];

  // ========================
  // 3. STAGE AUDIT LOG
  // ========================
  const auditSheet = workbook.addWorksheet('Stage Audit Log', {
    views: [{ state: 'frozen', ySplit: 1 }]
  });
  const aHead = auditSheet.addRow(['Timestamp', 'PTW Reference Number', 'Site ID', 'PTW Type', 'Stage', 'Event / Decision', 'Actor', 'Details']);
  styleHeaderRow(aHead, '334155');

  const events = [];
  for (const rec of records) {
    for (const ev of rec.history || []) {
      events.push({
        time: ev.time,
        id: rec.ptwRefNumber || rec.id,
        siteId: rec.siteId,
        ptwType: rec.ptwType,
        stage: ev.stage,
        event: ev.event,
        actor: ev.actor || '-',
        details: ev.details || '-'
      });
    }
  }
  events.sort((a, b) => new Date(b.time) - new Date(a.time));

  for (const ev of events) {
    const r = auditSheet.addRow([
      formatDisplayTime(ev.time),
      ev.id,
      ev.siteId,
      ev.ptwType,
      ev.stage,
      ev.event,
      ev.actor,
      ev.details
    ]);
    r.eachCell((c) => {
      c.font = { size: 9.5 };
      c.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  }

  auditSheet.columns = [
    { width: 26 }, { width: 14 }, { width: 14 }, { width: 18 },
    { width: 14 }, { width: 24 }, { width: 26 }, { width: 55 }
  ];

  const localOut = path.join(DATA_DIR, fileName);
  await workbook.xlsx.writeFile(localOut);

  let driveOut = null;
  let driveError = null;
  if (watchDir && fs.existsSync(watchDir)) {
    driveOut = path.join(watchDir, fileName);
    const tmpDrive = path.join(watchDir, `~tmp_${Date.now()}_${fileName}`);
    try {
      await workbook.xlsx.writeFile(tmpDrive);
      fs.renameSync(tmpDrive, driveOut);
    } catch (err) {
      driveError = err.message;
      try {
        if (fs.existsSync(tmpDrive)) fs.unlinkSync(tmpDrive);
        fs.copyFileSync(localOut, driveOut);
        driveError = null;
      } catch (err2) {
        driveError = err2.message;
      }
    }
  }

  return { localOut, driveOut, driveError };
}

module.exports = {
  generateExcelReport
};
