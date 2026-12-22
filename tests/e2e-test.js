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
    <text x="28" y="210" font-family="Arial, sans-serif" font-size="16" fill="#111111">Site Supervisor Name: Mugambe</text>
    <text x="520" y="145" font-family="Arial, sans-serif" font-size="16" fill="#111111">Country: Uganda</text>
    <text x="520" y="210" font-family="Arial, sans-serif" font-size="16" fill="#111111">Site Supervisor Contact Number: 0772594748</text>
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
  const directMessages = [];
  let callCounter = 0;
  const mockWhatsapp = {
    async createVideoCallLink() {
      callCounter += 1;
      return `https://call.whatsapp.com/video/TESTCALL${callCounter}`;
    },
    async sendMessageToPhone(phone, text) {
      directMessages.push({ phone, text });
      return { ok: true, phone };
    },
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
  assert.strictEqual(rec.supervisorName, 'Mugambe', 'Site Supervisor Name should be extracted from Page 1');
  assert.strictEqual(rec.supervisorPhone, '+256772594748', 'Site Supervisor Contact should normalize to +256...');
  assert.strictEqual(rec.overallStatus, 'PENDING_STAGE1');
  assert.strictEqual(sentMessages.length, 1);
  assert.strictEqual(sentMessages[0].count, 2, 'Stage 1 should notify 2 Approvers');
  assert.strictEqual(sentMessages[0].pdfPath, null, 'WhatsApp stage alert must not attach separate PDF');
  assert(!rec.stage1.videoCallUrl, 'Stage 1 must NOT generate a WhatsApp video call link');
  assert(!sentMessages[0].text.includes('call.whatsapp.com'), 'Stage 1 WhatsApp alert must NOT include video call link');
  await assert.rejects(
    () => workflow.handleStageVideoCallAction(rec.stage1.token, { refresh: true }),
    /only required for Stage 2/i
  );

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
  assert.strictEqual(sentMessages[1].pdfPath, null, 'Stage 2 alert must not attach separate PDF');
  assert(sentMessages[1].text.includes('+256772594748'), 'Stage 2 alert must include supervisor phone');
  assert(s1Res.stage2.videoCallUrl && s1Res.stage2.videoCallUrl.startsWith('https://call.whatsapp.com/video/'), 'Stage 2 should generate WhatsApp video call link');
  assert(sentMessages[1].text.includes(s1Res.stage2.videoCallUrl), 'Stage 2 alert must include WhatsApp video call link');

  const vcAction = await workflow.handleStageVideoCallAction(s1Res.stage2.token, { notifySupervisor: true });
  assert.strictEqual(vcAction.ok, true);
  assert.strictEqual(vcAction.supervisorNotified, true);
  assert.strictEqual(directMessages.length, 1, 'Supervisor should receive direct WhatsApp invite with video link');
  assert(directMessages[0].text.includes(vcAction.videoCallUrl));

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
  assert(s2Res.stage3.videoCallUrl && s2Res.stage3.videoCallUrl.startsWith('https://call.whatsapp.com/video/'), 'Stage 3 should generate WhatsApp video call link');
  assert(sentMessages[2].text.includes(s2Res.stage3.videoCallUrl), 'Stage 3 alert must include WhatsApp video call link');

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

  // 6. Verify Same-Day Cutoff Auto-Lock (Locked for No Action & Last Milestone Freeze)
  // 6a. Same-day pending record must NOT lock
  const sameDayPdf = path.join(siteDir, 'UG-999998_SAME_DAY_Height Work Permit (For Group Working Only).pdf');
  const svgSame = svg.replace('2026/031', '2026/901').replace('UG-999999', 'UG-999998');
  const sameDoc = await PDFDocument.create();
  const sameJpg = await sameDoc.embedJpg(await sharp(Buffer.from(svgSame)).jpeg({ quality: 90 }).toBuffer());
  const samePg = sameDoc.addPage([595, 842]);
  samePg.drawImage(sameJpg, { x: 0, y: 0, width: 595, height: 842 });
  fs.writeFileSync(sameDayPdf, await sameDoc.save());

  const recSameDay = await workflow.handleDetectedFile(sameDayPdf, true);
  assert.strictEqual(workflow.isSameDayExpired(recSameDay, new Date()), false, 'Same-day pending PTW must remain active');

  // 6b. Yesterday Stage 1 unattended -> locks at Stage 1
  const oldS1Pdf = path.join(siteDir, 'UG-999997_OLD_S1_Height Work Permit (For Group Working Only).pdf');
  const svgOld1 = svg.replace('2026/031', '2026/902').replace('UG-999999', 'UG-999997');
  const old1Doc = await PDFDocument.create();
  const old1Jpg = await old1Doc.embedJpg(await sharp(Buffer.from(svgOld1)).jpeg({ quality: 90 }).toBuffer());
  old1Doc.addPage([595, 842]).drawImage(old1Jpg, { x: 0, y: 0, width: 595, height: 842 });
  fs.writeFileSync(oldS1Pdf, await old1Doc.save());

  const recOldS1 = await workflow.handleDetectedFile(oldS1Pdf, true);
  const yesterdayIso = new Date(Date.now() - 2 * 86400000).toISOString();
  recOldS1.createdAt = yesterdayIso;
  store.saveRecord(recOldS1);

  // 6c. Yesterday Stage 1 APPROVED, Stage 2 unattended -> freezes at Stage 1 Approved / Stage 2 Locked
  const oldS2Pdf = path.join(siteDir, 'UG-999996_OLD_S2_Height Work Permit (For Group Working Only).pdf');
  const svgOld2 = svg.replace('2026/031', '2026/903').replace('UG-999999', 'UG-999996');
  const old2Doc = await PDFDocument.create();
  const old2Jpg = await old2Doc.embedJpg(await sharp(Buffer.from(svgOld2)).jpeg({ quality: 90 }).toBuffer());
  old2Doc.addPage([595, 842]).drawImage(old2Jpg, { x: 0, y: 0, width: 595, height: 842 });
  fs.writeFileSync(oldS2Pdf, await old2Doc.save());

  const recOldS2 = await workflow.handleDetectedFile(oldS2Pdf, true);
  await workflow.submitStage(recOldS2.stage1.token, {
    actorName: 'Hamza',
    actorRole: 'DH',
    actorPhone: '+256 757939986',
    decision: 'APPROVED',
    remarks: 'Stage 1 approved same day.'
  });
  recOldS2.createdAt = yesterdayIso;
  store.saveRecord(recOldS2);

  // Completed Stage 2 (AUTHORISED_FOR_WORK) from earlier day must NOT be locked
  s2Res.createdAt = yesterdayIso; // note: rec was progressed to s3Res above (FINAL_VALIDATED_OK); also verify AUTHORISED_FOR_WORK directly:
  const mockAuthRec = {
    ...recSameDay,
    id: 'PTW-MOCK-AUTH',
    overallStatus: 'AUTHORISED_FOR_WORK',
    createdAt: yesterdayIso
  };
  assert.strictEqual(workflow.isSameDayExpired(mockAuthRec, new Date()), false, 'Already Authorised PTW must NOT be locked');

  const lockedList = await workflow.lockExpiredPendingPtws(new Date());
  const lockedIds = lockedList.map((r) => r.id);
  assert(lockedIds.includes(recOldS1.id), 'Yesterday PENDING_STAGE1 should be locked');
  assert(lockedIds.includes(recOldS2.id), 'Yesterday PENDING_STAGE2 should be locked');
  assert(!lockedIds.includes(recSameDay.id), 'Today PENDING_STAGE1 must not be locked');

  const locked1 = store.getRecord(recOldS1.id);
  assert.strictEqual(locked1.overallStatus, 'LOCKED_NO_ACTION');
  assert.strictEqual(locked1.lockedNoAction.lockedStage, 1);
  assert.strictEqual(locked1.stage1.decision, 'LOCKED FOR NO ACTION');
  await assert.rejects(
    () => workflow.submitStage(locked1.stage1.token, { actorName: 'Hamza', decision: 'APPROVED' }),
    /Locked for No Action/i
  );

  const locked2 = store.getRecord(recOldS2.id);
  assert.strictEqual(locked2.overallStatus, 'LOCKED_NO_ACTION');
  assert.strictEqual(locked2.lockedNoAction.lockedStage, 2);
  assert.strictEqual(locked2.stage1.decision, 'APPROVED', 'Stage 1 milestone must remain preserved');
  assert.strictEqual(locked2.stage2.decision, 'LOCKED FOR NO ACTION');
  await assert.rejects(
    () =>
      workflow.submitStage(
        locked2.stage2.token,
        { actorName: 'Allan', decision: 'APPROVED FOR WORK' },
        [
          { path: s2Img1, originalname: 'p1.jpg', mimetype: 'image/jpeg' },
          { path: s2Img2, originalname: 'p2.jpg', mimetype: 'image/jpeg' }
        ]
      ),
    /Locked for No Action/i
  );

  // Clean up test record from DB and temp folder so real DB stays pristine
  for (const rToClean of [rec, recSameDay, recOldS1, recOldS2]) {
    delete store.state.records[rToClean.id];
    if (rToClean.stage1?.token) delete store.state.tokens[rToClean.stage1.token];
    if (rToClean.stage2?.token) delete store.state.tokens[rToClean.stage2.token];
    if (rToClean.stage3?.token) delete store.state.tokens[rToClean.stage3.token];
  }
  for (const k of Object.keys(store.state.knownFiles)) {
    if (k.includes('_tmp_e2e')) delete store.state.knownFiles[k];
  }
  store.save();
  fs.rmSync(tmpRoot, { recursive: true, force: true });

  console.log('E2E WORKFLOW TEST PASSED:', {
    ptwId: rec.id,
    finalPages: finalDrivePdf.getPageCount(),
    whatsappBroadcasts: sentMessages.length,
    excelSheets: wb.worksheets.map((w) => w.name),
    lockedTestedCount: lockedList.length
  });
}

runTest().catch((err) => {
  console.error('E2E TEST FAILED:', err);
  process.exit(1);
});
