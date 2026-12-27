const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { DATA_DIR } = require('./store');
const { formatDisplayTime } = require('./pdfEngine');
const { BOQ_EXCEL_FILENAME } = require('./boqCatalog');

function styleHeader(row, fillHex = '1E3A5F') {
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

async function generateBoqExcelReport(records, watchDir, fileName = BOQ_EXCEL_FILENAME) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'IMAPP Africa (PTW+BOQ)';
  wb.created = new Date();

  const summary = wb.addWorksheet('BOQ Summary');
  summary.mergeCells('A1:K1');
  const title = summary.getCell('A1');
  title.value = 'IMAPP AFRICA (PTW+BOQ) — GRID BOQ VALIDATION & APPROVAL SUMMARY';
  title.font = { bold: true, size: 13, color: { argb: 'FFFFFFFF' } };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  summary.getRow(1).height = 28;

  summary.mergeCells('A2:K2');
  summary.getCell('A2').value = `Generated: ${formatDisplayTime(new Date().toISOString())} | Total BOQs: ${records.length}`;
  summary.getRow(2).height = 20;

  const head = summary.addRow([
    'BOQ Ref',
    'Site ID',
    'Site Name',
    'Build Partner',
    'Status',
    'QE Name & Phone',
    'DE Name & Phone',
    'BP Rep Phone',
    'Submitted Amt (UGX)',
    'QE Validated Amt (UGX)',
    'Final Approved Amt (UGX)'
  ]);
  styleHeader(head, '1E3A5F');

  for (const r of records) {
    const t = r.totals || {};
    const row = summary.addRow([
      r.boqRefNumber || r.id,
      r.siteId,
      r.siteName,
      r.buildPartner || '-',
      r.overallStatus,
      `${r.qeName || '-'} (${r.qePhone || '-'})`,
      `${r.deName || '-'} (${r.dePhone || '-'})`,
      r.bpRepPhone || '-',
      Number(t.submittedTotal || 0),
      Number(t.qeTotal || 0),
      Number(t.finalApprovedTotal || 0)
    ]);
    row.eachCell((c, idx) => {
      c.font = { size: 9.5, bold: idx === 1 || idx === 11 };
      if (idx >= 9) c.numFmt = '#,##0';
      c.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
        right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
      };
    });
  }
  summary.columns = [
    { width: 24 }, { width: 14 }, { width: 24 }, { width: 16 }, { width: 18 },
    { width: 24 }, { width: 24 }, { width: 18 }, { width: 18 }, { width: 20 }, { width: 22 }
  ];

  const itemsSheet = wb.addWorksheet('BOQ Line Items');
  const iHead = itemsSheet.addRow([
    'BOQ Ref',
    'Site ID',
    'Item Code',
    'Description',
    'UOM',
    'Unit Price (UGX)',
    'Submitted Qty',
    'QE Qty',
    'Final DE Qty',
    'Final Amount (UGX)',
    'QE Remark',
    'DE Remark'
  ]);
  styleHeader(iHead, '0F766E');

  for (const r of records) {
    for (const it of r.items || []) {
      if (
        !it.autoLabour &&
        Number(it.submittedQty || 0) === 0 &&
        Number(it.qeQty || 0) === 0 &&
        Number(it.deQty || 0) === 0
      ) {
        continue;
      }
      const row = itemsSheet.addRow([
        r.boqRefNumber || r.id,
        r.siteId,
        it.itemCode,
        it.description,
        it.uom,
        Number(it.unitPrice || 0),
        it.autoLabour ? 'AUTO 18%' : Number(it.submittedQty || 0),
        it.autoLabour ? 'AUTO 18%' : Number(it.qeQty ?? it.submittedQty ?? 0),
        it.autoLabour ? 'AUTO 18%' : Number(it.deQty ?? it.qeQty ?? it.submittedQty ?? 0),
        Number(it.deAmount ?? it.qeAmount ?? it.submittedAmount ?? 0),
        it.qeRemark || '-',
        it.deRemark || '-'
      ]);
      row.eachCell((c, idx) => {
        c.font = { size: 9.5, bold: Boolean(it.autoLabour) };
        if (idx === 6 || idx === 10) c.numFmt = '#,##0';
      });
    }
  }
  itemsSheet.columns = [
    { width: 22 }, { width: 14 }, { width: 24 }, { width: 42 }, { width: 10 },
    { width: 16 }, { width: 14 }, { width: 12 }, { width: 14 }, { width: 18 }, { width: 26 }, { width: 26 }
  ];

  const localOut = path.join(DATA_DIR, fileName);
  await wb.xlsx.writeFile(localOut);

  let driveOut = null;
  if (watchDir && fs.existsSync(watchDir)) {
    driveOut = path.join(watchDir, fileName);
    try {
      fs.copyFileSync(localOut, driveOut);
    } catch {}
  }
  return { localOut, driveOut };
}

module.exports = {
  generateBoqExcelReport
};
