const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const ExcelJS = require('exceljs');
const { Store } = require('../src/store');
const { BoqManager } = require('../src/boqManager');
const { normalizeUgandaPhone, classifyBoqFile, APPROVED_BOQ_FOLDER_NAME } = require('../src/boqCatalog');

async function runBoqTest() {
  assert.strictEqual(normalizeUgandaPhone('0772594748'), '+256772594748');
  assert.strictEqual(normalizeUgandaPhone('766411210'), '+256766411210');
  assert.strictEqual(normalizeUgandaPhone('256 752 600 170'), '+256752600170');
  assert.strictEqual(classifyBoqFile('UG-888888_TEST_Grid BOQ.pdf'), 'Grid BOQ');
  assert.strictEqual(classifyBoqFile('ZM-888888_TEST_Grid BOQ.pdf'), null);

  const tmpRoot = path.join(__dirname, '_tmp_boq_e2e');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  const mockDriveDir = path.join(tmpRoot, 'MockDrive');
  const siteDir = path.join(mockDriveDir, 'Uganda', 'UG-888888');
  fs.mkdirSync(siteDir, { recursive: true });

  // Create text-based Grid BOQ PDF
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const page = pdfDoc.addPage([595, 842]);
  const lines = [
    'Grid BOQ Checksheet',
    'Indus ID: UG-888888',
    'Site Name: KAMPALA TEST SITE',
    'Country: Uganda',
    'Build Partner: Innovis Telecom',
    'Grid Partner: UMEME Grid',
    'QE Name: Test QE',
    'QE Mobile Number: 0772594748',
    'Regional DE Name: Allan',
    'DE Mobile Number: 766411210',
    'Build Partner Representative Name: Peter',
    'Build Partner Representative Mobile: 0752600170',
    'BA-300000-C-00-ZZ-ZZ-197  10  2300  23000',
    'BA-300000-C-00-ZZ-ZZ-200  100  5100  510000'
  ];
  let y = 800;
  for (const l of lines) {
    page.drawText(l, { x: 30, y, size: 11, font });
    y -= 20;
  }
  const pdfPath = path.join(siteDir, 'UG-888888_KAMPALA TEST SITE_Grid BOQ.pdf');
  fs.writeFileSync(pdfPath, await pdfDoc.save({ useObjectStreams: false }));

  const sentWa = [];
  const mockWhatsapp = {
    async sendMessageToPhone(phone, text) {
      sentWa.push({ phone, text });
      return { ok: true, phone };
    }
  };
  const mockTunnel = {
    getPublicBaseUrl: () => 'https://ptw-whatsapp-automation.onrender.com'
  };

  const store = new Store();
  const boq = new BoqManager({
    store,
    whatsapp: mockWhatsapp,
    tunnel: mockTunnel,
    watchDir: mockDriveDir,
    excelFileName: 'BOQ_Test_Summary.xlsx'
  });

  // 1. Detect BOQ -> routes Stage 1 to +256772594748
  const rec = await boq.handleDetectedBoqFile(pdfPath, true);
  assert(rec && rec.id, 'BOQ record created');
  assert.strictEqual(rec.qePhone, '+256772594748');
  assert.strictEqual(rec.dePhone, '+256766411210');
  assert.strictEqual(rec.bpRepPhone, '+256752600170');
  assert.strictEqual(rec.overallStatus, 'PENDING_QE');
  assert.strictEqual(sentWa.length, 1);
  assert.strictEqual(sentWa[0].phone, '+256772594748');

  // Check auto 18% labour on BA-300000-C-00-ZZ-ZZ-200 (100 * 5100 = 510,000 -> 18% = 91,800)
  // Plus BA-300000-C-00-ZZ-ZZ-197 (10 * 2300 = 23,000, not in labour) => Total = 624,800
  assert.strictEqual(rec.totals.labourSubmitted, 91800);
  assert.strictEqual(rec.totals.submittedTotal, 624800);

  // 2. QE increase without remark MUST fail
  await assert.rejects(
    () =>
      boq.submitBoqStage(rec.stage1.token, {
        actorName: 'Test QE',
        items: [{ itemCode: 'BA-300000-C-00-ZZ-ZZ-200', qty: 120, remark: '' }]
      }),
    /Mandatory comment required/i
  );

  // 3. QE increase WITH remark succeeds & routes Stage 2 to DE
  const s1 = await boq.submitBoqStage(rec.stage1.token, {
    actorName: 'Test QE',
    remarks: 'QE verified line length',
    items: [
      { itemCode: 'BA-300000-C-00-ZZ-ZZ-200', qty: 120, remark: 'Extra 20m span needed' },
      { itemCode: 'BA-300000-C-00-ZZ-ZZ-196', qty: 999, remark: 'Should be ignored' }
    ]
  });
  assert.strictEqual(s1.overallStatus, 'PENDING_DE');
  assert.strictEqual(s1.totals.labourQe, Math.round(120 * 5100 * 0.18));
  assert.strictEqual(sentWa.length, 2);
  assert.strictEqual(sentWa[1].phone, '+256766411210');

  // 4. DE increase without remark MUST fail
  await assert.rejects(
    () =>
      boq.submitBoqStage(s1.stage2.token, {
        actorName: 'Allan',
        items: [{ itemCode: 'BA-300000-C-00-ZZ-ZZ-200', qty: 130, remark: '' }]
      }),
    /Mandatory comment required/i
  );

  // 5. DE final approval WITH remark succeeds, saves to Approved BOQ Checksheets, notifies BP Rep
  const s2 = await boq.submitBoqStage(s1.stage2.token, {
    actorName: 'Allan',
    remarks: 'Final DE approval',
    items: [{ itemCode: 'BA-300000-C-00-ZZ-ZZ-200', qty: 130, remark: 'DE confirmed 130m' }]
  });
  assert.strictEqual(s2.overallStatus, 'FINAL_APPROVED');
  assert.strictEqual(s2.totals.labourDe, Math.round(130 * 5100 * 0.18));
  assert.strictEqual(s2.totals.finalApprovedTotal, 23000 + 130 * 5100 + Math.round(130 * 5100 * 0.18));
  assert.strictEqual(sentWa.length, 3);
  assert.strictEqual(sentWa[2].phone, '+256752600170');

  const approvedFolder = path.join(mockDriveDir, APPROVED_BOQ_FOLDER_NAME);
  assert(fs.existsSync(approvedFolder), 'Approved BOQ Checksheets folder created');
  const approvedFiles = fs.readdirSync(approvedFolder);
  assert(approvedFiles.length === 1, 'Approved BOQ PDF saved in separate Drive folder');

  const excelPath = path.join(mockDriveDir, 'BOQ_Test_Summary.xlsx');
  assert(fs.existsSync(excelPath), 'BOQ Excel created');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(excelPath);
  assert.strictEqual(wb.worksheets.length, 2);

  // Cleanup test record
  delete store.state.boqRecords[rec.id];
  if (rec.stage1?.token) delete store.state.boqTokens[rec.stage1.token];
  if (s1.stage2?.token) delete store.state.boqTokens[s1.stage2.token];
  if (s2.stage3?.token) delete store.state.boqTokens[s2.stage3.token];
  store.save();
  fs.rmSync(tmpRoot, { recursive: true, force: true });

  console.log('BOQ E2E TEST PASSED:', {
    boqId: rec.id,
    submittedTotal: rec.totals.submittedTotal,
    finalApprovedTotal: s2.totals.finalApprovedTotal,
    waSent: sentWa.map((x) => x.phone)
  });
}

runBoqTest().catch((err) => {
  console.error('BOQ E2E TEST FAILED:', err);
  process.exit(1);
});
