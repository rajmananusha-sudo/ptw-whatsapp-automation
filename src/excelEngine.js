const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { DATA_DIR } = require('./store');
const { formatDisplayTime } = require('./pdfEngine');

function isAuthorisedStatus(status) {
  return ['AUTHORISED_FOR_WORK', 'PENDING_STAGE3', 'FINAL_VALIDATED_OK'].includes(status);
}

function extractBuildPartner(record) {
  if (!record) return 'UNKNOWN';
  let raw = String(record.buildPartner || '').trim();
  if (!raw) {
    const refParts = String(record.ptwRefNumber || '').split('/');
    if (refParts.length >= 3 && refParts[2]) {
      raw = refParts[2].trim();
    }
  }
  if (!raw && record.fileName) {
    const m = String(record.fileName).match(
      /_PTW_II[UZN]L_(?:HEIGHT|ELECTRICAL|EXCAVATION)_(.+?)_(?:JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER)_/i
    );
    if (m && m[1]) raw = m[1].replace(/_+/g, ' ').trim();
  }
  if (!raw) return 'UNKNOWN';
  const upper = raw.replace(/\s+/g, ' ').trim().toUpperCase();
  if (/\bTESLA\b/.test(upper)) return 'TESLA';
  if (/\bNETIS\b/.test(upper)) return 'NETIS';
  if (/^E\s*TEL\b/.test(upper) || /\bEMERALD\b/.test(upper)) return 'ETEL';
  if (/\bINNOVIS\b/.test(upper)) return 'INNOVIS';
  return upper;
}

function isExcExcluded(siteDepths, siteId) {
  const info = siteDepths && siteDepths[siteId];
  if (!info) return false;
  return Boolean(
    info.excExcluded === true ||
    (info.foundationDepthM !== null && info.foundationDepthM !== undefined && Number(info.foundationDepthM) < 1.8)
  );
}

function buildComplianceData(records, siteDepths = {}) {
  const siteMap = new Map();
  for (const r of records || []) {
    const siteId = String(r.siteId || 'UNKNOWN').trim();
    if (!siteMap.has(siteId)) {
      const excExcluded = isExcExcluded(siteDepths, siteId);
      const depthInfo = siteDepths && siteDepths[siteId];
      siteMap.set(siteId, {
        siteId,
        siteName: r.siteName || '—',
        buildPartner: extractBuildPartner(r),
        excExcluded,
        foundationDepthM: depthInfo ? depthInfo.foundationDepthM : null,
        excTotal: 0,
        excAuth: 0,
        hgtTotal: 0,
        hgtAuth: 0,
        elcTotal: 0,
        elcAuth: 0,
        totalRaised: 0,
        totalAuth: 0
      });
    }
    const s = siteMap.get(siteId);
    if ((!s.siteName || s.siteName === '—') && r.siteName) s.siteName = r.siteName;
    if (s.buildPartner === 'UNKNOWN') {
      const p = extractBuildPartner(r);
      if (p !== 'UNKNOWN') s.buildPartner = p;
    }
    const auth = isAuthorisedStatus(r.overallStatus);
    s.totalRaised += 1;
    if (auth) s.totalAuth += 1;

    if (r.ptwType === 'Excavation PTW') {
      s.excTotal += 1;
      if (auth) s.excAuth += 1;
    } else if (r.ptwType === 'Height PTW') {
      s.hgtTotal += 1;
      if (auth) s.hgtAuth += 1;
    } else if (r.ptwType === 'Electrical PTW') {
      s.elcTotal += 1;
      if (auth) s.elcAuth += 1;
    }
  }

  const sites = Array.from(siteMap.values()).map((s) => {
    const excRequired = s.excExcluded ? 0 : 2;
    const totalRequired = s.excExcluded ? 4 : 6;
    const relevantAuth = s.excExcluded ? (s.hgtAuth + s.elcAuth) : s.totalAuth;
    const excGap = s.excExcluded ? 0 : Math.max(0, 2 - s.excAuth);
    const hgtGap = Math.max(0, 2 - s.hgtAuth);
    const elcGap = Math.max(0, 2 - s.elcAuth);
    const totalScore = (s.excExcluded ? 0 : Math.min(s.excAuth, 2)) + Math.min(s.hgtAuth, 2) + Math.min(s.elcAuth, 2);
    const compliancePct = Math.round((totalScore / totalRequired) * 100);
    const compliant = excGap === 0 && hgtGap === 0 && elcGap === 0 && relevantAuth >= totalRequired;
    const gaps = [];
    if (excGap > 0) gaps.push(`Exc: -${excGap}`);
    if (hgtGap > 0) gaps.push(`Hgt: -${hgtGap}`);
    if (elcGap > 0) gaps.push(`Elc: -${elcGap}`);
    return {
      ...s,
      excRequired,
      totalRequired,
      relevantAuth,
      excGap,
      hgtGap,
      elcGap,
      compliancePct,
      compliant,
      shortfall: gaps.length ? gaps.join(', ') : (s.excExcluded ? 'None (Exc <1.8m Exempt)' : 'None')
    };
  });

  sites.sort((a, b) => {
    if (a.compliant !== b.compliant) return a.compliant ? -1 : 1;
    if (b.compliancePct !== a.compliancePct) return b.compliancePct - a.compliancePct;
    return a.siteId.localeCompare(b.siteId);
  });

  const partnerMap = new Map();
  for (const s of sites) {
    const p = s.buildPartner || 'UNKNOWN';
    if (!partnerMap.has(p)) {
      partnerMap.set(p, {
        buildPartner: p,
        totalSites: 0,
        compliantSites: 0,
        nonCompliantSites: 0,
        totalRaised: 0,
        totalAuth: 0,
        excAuth: 0,
        hgtAuth: 0,
        elcAuth: 0
      });
    }
    const g = partnerMap.get(p);
    g.totalSites += 1;
    if (s.compliant) g.compliantSites += 1;
    else g.nonCompliantSites += 1;
    g.totalRaised += s.totalRaised;
    g.totalAuth += s.totalAuth;
    g.excAuth += s.excAuth;
    g.hgtAuth += s.hgtAuth;
    g.elcAuth += s.elcAuth;
  }

  const partners = Array.from(partnerMap.values())
    .map((g) => ({
      ...g,
      siteCompliancePct: g.totalSites > 0 ? Math.round((g.compliantSites / g.totalSites) * 100) : 0,
      ptwAuthPct: g.totalRaised > 0 ? Math.round((g.totalAuth / g.totalRaised) * 100) : 0
    }))
    .sort((a, b) => b.siteCompliancePct - a.siteCompliancePct || b.ptwAuthPct - a.ptwAuthPct);

  return { sites, partners };
}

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

async function generateExcelReport(records, watchDir, fileName = 'PTW_Workflow_Summary_Report.xlsx', siteDepths = {}) {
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

  // ========================
  // 2. SITE COMPLIANCE (Min 2 Exc / 2 Hgt / 2 Elc = 6 Auth; Exc exempt if Depth < 1.8m)
  // ========================
  const { sites: complianceSites, partners: partnerStats } = buildComplianceData(records, siteDepths);

  const complianceSheet = workbook.addWorksheet('Site Compliance', {
    views: [{ state: 'frozen', ySplit: 3 }]
  });

  complianceSheet.mergeCells('A1:K1');
  const complianceTitle = complianceSheet.getCell('A1');
  complianceTitle.value = 'SITE COMPLIANCE REPORT — MIN 2 EXCAVATION + 2 HEIGHT + 2 ELECTRICAL (TOTAL 6 AUTHORISED)';
  complianceTitle.font = { bold: true, size: 13, color: { argb: 'FFFFFFFF' } };
  complianceTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  complianceTitle.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  complianceSheet.getRow(1).height = 28;

  const compliantCount = complianceSites.filter((s) => s.compliant).length;
  const totalSitesCount = complianceSites.length;
  const overallSitePct = totalSitesCount ? Math.round((compliantCount / totalSitesCount) * 100) : 0;

  complianceSheet.mergeCells('A2:K2');
  const complianceSub = complianceSheet.getCell('A2');
  complianceSub.value = `Generated: ${formatDisplayTime(new Date().toISOString())} | Total Sites: ${totalSitesCount} | Compliant: ${compliantCount} (${overallSitePct}%) | Non-Compliant: ${totalSitesCount - compliantCount} | EMERALD->ETEL & INNOVIS TELECOM->INNOVIS | Depth <1.8m exempts Excavation`;
  complianceSub.font = { italic: true, size: 10, color: { argb: 'FF475569' } };
  complianceSheet.getRow(2).height = 20;

  const complianceHeader = complianceSheet.addRow([
    'Site ID',
    'Site Name',
    'Build Partner',
    'Excavation Auth (Min 2)',
    'Height Auth (Min 2)',
    'Electrical Auth (Min 2)',
    'Total Auth (Min 6)',
    'Total Raised',
    'Compliance %',
    'Shortfall',
    'Site Status'
  ]);
  styleHeaderRow(complianceHeader, '1E3A5F');
  complianceSheet.autoFilter = 'A3:K3';

  for (const s of complianceSites) {
    const excLabel = s.excExcluded ? `Exempt (<1.8m)${s.excAuth ? ` [${s.excAuth}]` : ''}` : `${s.excAuth} / 2`;
    const row = complianceSheet.addRow([
      s.siteId,
      s.siteName,
      s.buildPartner,
      excLabel,
      `${s.hgtAuth} / 2`,
      `${s.elcAuth} / 2`,
      `${s.relevantAuth} / ${s.totalRequired}`,
      s.totalRaised,
      `${s.compliancePct}%`,
      s.shortfall,
      s.compliant ? 'COMPLIANT' : 'NON-COMPLIANT'
    ]);
    row.eachCell((c, idx) => {
      c.font = { size: 9.5, bold: idx === 1 || idx === 3 || idx === 11 };
      c.alignment = { vertical: 'middle', horizontal: idx <= 2 || idx === 10 ? 'left' : 'center', wrapText: true };
      c.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
      if (idx === 4) {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: s.excExcluded ? 'FFE0F2FE' : (s.excAuth >= 2 ? 'FFDCFCE7' : 'FFFEF3C7') } };
      } else if (idx === 5) {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: s.hgtAuth >= 2 ? 'FFDCFCE7' : 'FFFEF3C7' } };
      } else if (idx === 6) {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: s.elcAuth >= 2 ? 'FFDCFCE7' : 'FFFEF3C7' } };
      } else if (idx === 11) {
        c.font = { size: 9.5, bold: true, color: { argb: s.compliant ? 'FF166534' : 'FF991B1B' } };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: s.compliant ? 'FFDCFCE7' : 'FFFEE2E2' } };
      }
    });
  }

  complianceSheet.columns = [
    { width: 15 }, { width: 28 }, { width: 18 }, { width: 18 }, { width: 18 },
    { width: 18 }, { width: 16 }, { width: 13 }, { width: 14 }, { width: 24 }, { width: 18 }
  ];

  // ========================
  // 3. BUILD PARTNER PERFORMANCE
  // ========================
  const partnerSheet = workbook.addWorksheet('Build Partner Performance', {
    views: [{ state: 'frozen', ySplit: 3 }]
  });

  partnerSheet.mergeCells('A1:K1');
  const pTitle = partnerSheet.getCell('A1');
  pTitle.value = 'BUILD PARTNER PERFORMANCE — SITE COMPLIANCE (2+2+2) & PTW AUTHORISATION';
  pTitle.font = { bold: true, size: 13, color: { argb: 'FFFFFFFF' } };
  pTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
  pTitle.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
  partnerSheet.getRow(1).height = 28;

  partnerSheet.mergeCells('A2:K2');
  const pSub = partnerSheet.getCell('A2');
  pSub.value = `Generated: ${formatDisplayTime(new Date().toISOString())} | Note: EMERALD merged under ETEL; INNOVIS TELECOM merged under INNOVIS`;
  pSub.font = { italic: true, size: 10, color: { argb: 'FF475569' } };
  partnerSheet.getRow(2).height = 20;

  const pHead = partnerSheet.addRow([
    'Build Partner',
    'Total Sites',
    'Compliant Sites (2+2+2)',
    'Non-Compliant Sites',
    'Site Compliance %',
    'Total PTWs Raised',
    'Total Authorised PTWs',
    'PTW Authorisation %',
    'Excavation Auth',
    'Height Auth',
    'Electrical Auth'
  ]);
  styleHeaderRow(pHead, '0F766E');

  let totSites = 0, totComp = 0, totNonComp = 0, totRaised = 0, totAuth = 0, totExc = 0, totHgt = 0, totElc = 0;
  for (const g of partnerStats) {
    totSites += g.totalSites;
    totComp += g.compliantSites;
    totNonComp += g.nonCompliantSites;
    totRaised += g.totalRaised;
    totAuth += g.totalAuth;
    totExc += g.excAuth;
    totHgt += g.hgtAuth;
    totElc += g.elcAuth;

    const r = partnerSheet.addRow([
      g.buildPartner,
      g.totalSites,
      g.compliantSites,
      g.nonCompliantSites,
      `${g.siteCompliancePct}%`,
      g.totalRaised,
      g.totalAuth,
      `${g.ptwAuthPct}%`,
      g.excAuth,
      g.hgtAuth,
      g.elcAuth
    ]);
    r.eachCell((c, idx) => {
      c.font = { size: 10, bold: idx === 1 || idx === 5 || idx === 8 };
      c.alignment = { vertical: 'middle', horizontal: idx === 1 ? 'left' : 'center' };
      c.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  }

  const totalRow = partnerSheet.addRow([
    'TOTAL',
    totSites,
    totComp,
    totNonComp,
    totSites ? `${Math.round((totComp / totSites) * 100)}%` : '0%',
    totRaised,
    totAuth,
    totRaised ? `${Math.round((totAuth / totRaised) * 100)}%` : '0%',
    totExc,
    totHgt,
    totElc
  ]);
  totalRow.eachCell((c, idx) => {
    c.font = { size: 10, bold: true };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
    c.alignment = { vertical: 'middle', horizontal: idx === 1 ? 'left' : 'center' };
    c.border = {
      top: { style: 'medium', color: { argb: 'FF475569' } },
      bottom: { style: 'medium', color: { argb: 'FF475569' } },
      left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      right: { style: 'thin', color: { argb: 'FFCBD5E1' } }
    };
  });

  partnerSheet.columns = [
    { width: 22 }, { width: 13 }, { width: 20 }, { width: 18 }, { width: 16 },
    { width: 16 }, { width: 18 }, { width: 18 }, { width: 15 }, { width: 13 }, { width: 14 }
  ];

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
    'Build Partner',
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
      extractBuildPartner(rec),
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
      if ([11, 14, 18, 23].includes(colIdx)) {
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
    { width: 38 }, { width: 18 }, { width: 12 }, { width: 14 }, { width: 22 }, { width: 18 }, { width: 20 }, { width: 18 }, { width: 18 },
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
