const fs = require('fs');
const path = require('path');
const assert = require('assert');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const ExcelJS = require('exceljs');
const { Store } = require('../src/store');
const { classifyPtwFile } = require('../src/config');
const { WorkflowManager } = require('../src/workflowManager');

async function makeDummyImage(outPath, color) {
  await sharp({
    create: { width: 400, height: 300, channels: 3, background: color }
  })
    .jpeg({ quality: 80 })
    .toFile(outPath);
}

async function runTest() {
  const tmpRoot = path.join(__dirname, '_tmp_e2e');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  const mockDriveDir = path.join(tmpRoot, 'MockDrive');
  const siteDir = path.join(mockDriveDir, 'Uganda', 'UG-999999');
  fs.mkdirSync(siteDir, { recursive: true });

  // Verify UG-only filtering
  assert.strictEqual(classifyPtwFile('ZM-1000216_Sandton_Height Work Permit (For Group Working Only).pdf'), null);
  assert.strictEqual(classifyPtwFile('NG-1000100_Lagos_Electrical Work Permit.pdf'), null);
  assert.strictEqual(classifyPtwFile('UG-999999_TEST_Height Work Permit (For Group Working Only).pdf'), 'Height PTW');

  // Create a realistic image-based Page 1 PTW PDF (matching Civil Checksheet Studio jsPDF layout)
  const svg = `<svg width="949" height="1392" xmlns="http://www.w3.org/2000/svg">
    <rect width="949" height="1392" fill="#ffffff"/>
    <text x="28" y="65" font-family="Arial, sans-serif" font-size="22" font-weight="bold" fill="#111111">Height Work Permit (For Group Working Only)</text>
    <text x="28" y="110" font-family="Arial, sans-serif" font-size="16" fill="#111111">Indus ID: UG-999999</text>
    <text x="28" y="145" font-family="Arial, sans-serif" font-size="16" fill="#111111">PTW Number (Auto-generated):</text>
    <text x="28" y="175" font-family="Arial, sans-serif" font-size="16" font-weight="bold" fill="#111111">IIUL/Height/Tesla/December/2026/031</text>
    <text x="520" y="145" font-family="Arial, sans-serif" font-size="16" fill="#111111">Country: Uganda</text>
  </svg>`;
  const p1Img = await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toBuffer();
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595, 842]);
  const jpg = await pdfDoc.embedJpg(p1Img);
  page.drawImage(jpg, { x: 0, y: 0, width: 595, height: 842 });
  const sampleBytes = await pdfDoc.save();

  const pdfDrivePath = path.join(
    siteDir,
    'UG-999999_TEST SITE_Height Work Permit (For Group Working Only).pdf'
  );
  fs.writeFileSync(pdfDrivePath, sampleBytes);

  const sentMessages = [];
  const mockWhatsapp = {
    async broadcastToContacts(contacts, text, pdfPath) {
      sentMessages.push({ count: contacts.length, text, pdfPath });
      return contacts.map((c) => ({ name: c.name, phone: c.phone, ok: true }));
    }
  };
  const mockTunnel = {
    getPublicBaseUrl: () => 'https://example-test.trycloudflare.com'
  };

  const store = new Store();
  const workflow = new WorkflowManager({
    store,
    whatsapp: mockWhatsapp,
    tunnel: mockTunnel,
    watchDir: mockDriveDir,
    excelFileName: 'PTW_Test_Summary.xlsx'
  });

  // 1. Detect new PTW PDF -> triggers Stage 1 WhatsApp
  const rec = await workflow.handleDetectedFile(pdfDrivePath, true);
  assert(rec && rec.id, 'Record should be created');
  assert.strictEqual(rec.ptwType, 'Height PTW');
  assert.strictEqual(rec.ptwRefNumber, 'IIUL/Height/Tesla/December/2026/031', 'PTW Reference Number should be extracted from Page 1');
  assert.strictEqual(rec.overallStatus, 'PENDING_STAGE1');
  assert.strictEqual(sentMessages.length, 1);
  assert.strictEqual(sentMessages[0].count, 2, 'Stage 1 should notify 2 Approvers');

  // 2. Stage 1 Approve -> embeds Stage 1 & triggers Stage 2
  const s1Res = await workflow.submitStage(rec.stage1.token, {
    actorName: 'Afzal Abdulla',
    actorRole: 'NBH',
    actorPhone: '+256 752600170',
    decision: 'APPROVED',
    remarks: 'Permit verified and approved.'
  });
  assert.strictEqual(s1Res.overallStatus, 'PENDING_STAGE2');
  assert.strictEqual(sentMessages.length, 2);
  assert.strictEqual(sentMessages[1].count, 4, 'Stage 2 should notify 4 Authorisers');

  // 3. Stage 2 Authoriser + 2 photos -> embeds 2 photos & triggers Stage 3 separate link
  const s2Img1 = path.join(tmpRoot, 's2_1.jpg');
  const s2Img2 = path.join(tmpRoot, 's2_2.jpg');
  await makeDummyImage(s2Img1, { r: 30, g: 120, b: 200 });
  await makeDummyImage(s2Img2, { r: 40, g: 160, b: 90 });

  const s2Res = await workflow.submitStage(
    s1Res.stage2.token,
    {
      actorName: 'Allan',
      actorRole: 'DE',
      actorPhone: '+256 766411210',
      decision: 'APPROVED FOR WORK',
      remarks: 'Harness & site condition verified.'
    },
    [
      { path: s2Img1, originalname: 'harness_check.jpg', mimetype: 'image/jpeg' },
      { path: s2Img2, originalname: 'anchor_point.jpg', mimetype: 'image/jpeg' }
    ]
  );
  assert.strictEqual(s2Res.overallStatus, 'AUTHORISED_FOR_WORK');
  assert.notStrictEqual(s2Res.stage3.token, s1Res.stage2.token, 'Stage 3 must have a separate link');
  assert.strictEqual(sentMessages.length, 3);
  assert.strictEqual(sentMessages[2].count, 6, 'Stage 3 optional audit should notify 6 Validators');

  // 4. Stage 3 Validator + 2 photos + OK tab -> final PDF overwritten in Drive & Excel updated
  const s3Img1 = path.join(tmpRoot, 's3_1.jpg');
  const s3Img2 = path.join(tmpRoot, 's3_2.jpg');
  await makeDummyImage(s3Img1, { r: 200, g: 120, b: 30 });
  await makeDummyImage(s3Img2, { r: 120, g: 40, b: 180 });

  const s3Res = await workflow.submitStage(
    s2Res.stage3.token,
    {
      actorName: 'Rajendra',
      actorRole: 'QH',
      actorPhone: '+256 752600002',
      decision: 'OK',
      remarks: 'Audit validated, OK to proceed.'
    },
    [
      { path: s3Img1, originalname: 'audit_view1.jpg', mimetype: 'image/jpeg' },
      { path: s3Img2, originalname: 'audit_view2.jpg', mimetype: 'image/jpeg' }
    ]
  );
  assert.strictEqual(s3Res.overallStatus, 'FINAL_VALIDATED_OK');
  assert.strictEqual(sentMessages.length, 3, 'Only 3 action-stage broadcasts should occur (no extra broadcast on completion)');

  // 5. Duplicate PTW Number intake must be skipped (no new workflow, no WhatsApp message)
  const dupRes = await workflow.handleCloudIntake({
    driveFileId: 'dup-file-id-123',
    fileName: 'UG-999999_TEST SITE_Height Work Permit (For Group Working Only) (1).pdf',
    country: 'Uganda',
    siteId: 'UG-999999',
    pdfBuffer: sampleBytes
  });
  assert.strictEqual(dupRes.skipped, true, 'Duplicate PTW Number should be skipped');
  assert.strictEqual(dupRes.record.id, rec.id, 'Duplicate should resolve to existing record');
  assert.strictEqual(sentMessages.length, 3, 'Duplicate PTW Number must not send WhatsApp');

  // Verify final Drive PDF was overwritten and has >1 page (original + certificate page)
  const finalDrivePdf = await PDFDocument.load(fs.readFileSync(pdfDrivePath));
  assert(finalDrivePdf.getPageCount() >= 2, 'Overwritten Drive PDF should include approval & photo record page');

  // Verify Excel exists in mockDriveDir, has 3 worksheets, and captures PTW Reference Number
  const excelPath = path.join(mockDriveDir, 'PTW_Test_Summary.xlsx');
  assert(fs.existsSync(excelPath), 'Excel summary should exist in Drive folder');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(excelPath);
  assert.strictEqual(wb.worksheets.length, 3, 'Excel should have 3 worksheets');
  const trackerSheet = wb.getWorksheet('PTW Flow Tracker');
  assert.strictEqual(trackerSheet.getCell('A2').value, 'IIUL/Height/Tesla/December/2026/031');

  // Clean up test record from DB and temp folder so real DB stays pristine
  delete store.state.records[rec.id];
  delete store.state.tokens[rec.stage1.token];
  delete store.state.tokens[s1Res.stage2.token];
  delete store.state.tokens[s2Res.stage3.token];
  for (const k of Object.keys(store.state.knownFiles)) {
    if (k.includes('_tmp_e2e')) delete store.state.knownFiles[k];
  }
  store.save();
  fs.rmSync(tmpRoot, { recursive: true, force: true });

  console.log('E2E WORKFLOW TEST PASSED:', {
    ptwId: rec.id,
    finalPages: finalDrivePdf.getPageCount(),
    whatsappBroadcasts: sentMessages.length,
    excelSheets: wb.worksheets.map((w) => w.name)
  });
}

runTest().catch((err) => {
  console.error('E2E TEST FAILED:', err);
  process.exit(1);
});
