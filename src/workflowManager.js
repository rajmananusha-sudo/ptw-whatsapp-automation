const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chokidar = require('chokidar');
const { classifyPtwFile, parseSiteMetadata, normalizePhone } = require('./config');
const { ORIGINALS_DIR, UPLOADS_DIR, WORKING_DIR } = require('./store');
const { generateStampedPdf, formatDisplayTime } = require('./pdfEngine');
const { generateExcelReport } = require('./excelEngine');
const { extractPtwRefFromPdf, extractPtwRefFromFilename, normalizePtwRefMatch } = require('./pdfRefExtractor');
const {
  pushCloudPdfOverwrite,
  pushCloudExcel,
  getCloudSyncUrl,
  saveCloudAsset,
  loadCloudAssetToFile
} = require('./cloudDriveSync');

function computeFileHash(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitForFileStable(filePath, attempts = 5, delayMs = 700) {
  let prevSize = -1;
  for (let i = 0; i < attempts; i++) {
    if (!fs.existsSync(filePath)) return false;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > 0 && stat.size === prevSize) {
        return true;
      }
      prevSize = stat.size;
    } catch {
      // file may be briefly locked
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return fs.existsSync(filePath);
}

async function walkPdfFiles(dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkPdfFiles(full, results);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
      results.push(full);
    }
  }
  await new Promise((r) => setImmediate(r));
  return results;
}

class WorkflowManager {
  constructor({ store, whatsapp, tunnel, watchDir, excelFileName }) {
    this.store = store;
    this.whatsapp = whatsapp;
    this.tunnel = tunnel;
    this.watchDir = watchDir;
    this.excelFileName = excelFileName || 'PTW_Workflow_Summary_Report.xlsx';
    this.watcher = null;
    this.pollTimer = null;
    this.selfWritingPaths = new Set();
    this.processingPaths = new Set();
    this.excelQueue = Promise.resolve();
  }

  normalizeDriveKey(filePath) {
    return path.resolve(filePath).toLowerCase();
  }

  async start() {
    await this.reextractBadRefs().catch((err) => {
      this.store.addLog('warn', `Ref backfill warning: ${err.message}`);
    });
    if (!fs.existsSync(this.watchDir)) {
      this.store.addLog('info', `Local Drive path not present (${this.watchDir}); running in Cloud Bridge mode.`);
      return;
    }

    await this.performInitialScan();
    this.startWatcher();

    // Periodic fallback scan every 60s in case Google Drive Desktop sync skips FS events
    this.pollTimer = setInterval(() => {
      if (this.isScanning) return;
      this.scanForNewFiles().catch((err) => {
        this.store.addLog('error', `Periodic Drive scan error: ${err.message}`);
      });
    }, 60000);
  }

  stop() {
    if (this.watcher) {
      this.watcher.close().catch(() => {});
      this.watcher = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async performInitialScan() {
    const allPdfs = await walkPdfFiles(this.watchDir);
    const shouldBaseline =
      !this.store.state.baselineCompleted &&
      String(process.env.BASELINE_EXISTING_ON_FIRST_RUN || 'true') === 'true';

    if (shouldBaseline) {
      let count = 0;
      for (const pdfPath of allPdfs) {
        const key = this.normalizeDriveKey(pdfPath);
        if (!this.store.state.knownFiles[key]) {
          try {
            const stat = fs.statSync(pdfPath);
            this.store.state.knownFiles[key] = {
              path: pdfPath,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              status: 'baselined',
              lastSeenAt: new Date().toISOString()
            };
            count++;
          } catch {}
        }
      }
      this.store.state.baselineCompleted = true;
      this.store.save();
      this.store.addLog(
        'info',
        `Baselined ${count} existing PDF(s) in Google Drive. Watching for new PTW reports.`
      );
    } else {
      await this.scanForNewFiles();
    }

    await this.refreshExcel();
  }

  startWatcher() {
    this.watcher = chokidar.watch(this.watchDir, {
      ignored: (p, stats) => {
        const base = path.basename(p);
        if (base.startsWith('~$') || base.startsWith('~tmp_') || base.endsWith('.tmp')) return true;
        if (stats && stats.isFile() && !base.toLowerCase().endsWith('.pdf')) return true;
        return false;
      },
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: { stabilityThreshold: 1200, pollInterval: 300 }
    });

    this.watcher.on('add', (filePath) => {
      this.handleDetectedFile(filePath).catch((err) => {
        this.store.addLog('error', `Watcher add failed for ${path.basename(filePath)}: ${err.message}`);
      });
    });
  }

  async scanForNewFiles() {
    if (!fs.existsSync(this.watchDir) || this.isScanning) return [];
    this.isScanning = true;
    try {
      const allPdfs = await walkPdfFiles(this.watchDir);
      const newlyTriggered = [];
      for (const pdfPath of allPdfs) {
        const key = this.normalizeDriveKey(pdfPath);
        if (!this.store.state.knownFiles[key] && !this.selfWritingPaths.has(key)) {
          const rec = await this.handleDetectedFile(pdfPath);
          if (rec) newlyTriggered.push(rec);
        }
      }
      return newlyTriggered;
    } finally {
      this.isScanning = false;
    }
  }

  async listDrivePtwFiles() {
    if (!fs.existsSync(this.watchDir)) return [];
    const allPdfs = await walkPdfFiles(this.watchDir);
    const items = [];
    for (const pdfPath of allPdfs) {
      const ptwType = classifyPtwFile(pdfPath);
      if (!ptwType) continue;
      const meta = parseSiteMetadata(pdfPath, this.watchDir);
      let stat = null;
      try {
        stat = fs.statSync(pdfPath);
      } catch {}
      const key = this.normalizeDriveKey(pdfPath);
      const trackedRecord = this.store.getAllRecords().find(
        (r) => this.normalizeDriveKey(r.drivePath) === key
      );
      items.push({
        drivePath: pdfPath,
        ptwType,
        ...meta,
        size: stat?.size || 0,
        mtime: stat ? new Date(stat.mtimeMs).toISOString() : null,
        trackedId: trackedRecord?.id || null,
        trackedStatus: trackedRecord?.overallStatus || null
      });
    }
    items.sort((a, b) => new Date(b.mtime || 0) - new Date(a.mtime || 0));
    return items;
  }

  async handleDetectedFile(filePath, forceManual = false) {
    const key = this.normalizeDriveKey(filePath);
    if (this.selfWritingPaths.has(key) || this.processingPaths.has(key)) return null;

    const ptwType = classifyPtwFile(filePath);
    if (!ptwType) {
      // Non-PTW checksheet: remember so we don't rescan repeatedly
      try {
        const stat = fs.statSync(filePath);
        this.store.state.knownFiles[key] = {
          path: filePath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          status: 'ignored_non_ptw',
          lastSeenAt: new Date().toISOString()
        };
        this.store.save();
      } catch {}
      return null;
    }

    if (!forceManual && this.store.state.knownFiles[key]) {
      return null;
    }

    if (!forceManual && String(process.env.AUTO_PROCESS_NEW_PDFS || 'true') !== 'true') {
      return null;
    }

    this.processingPaths.add(key);
    try {
      const stable = await waitForFileStable(filePath);
      if (!stable) return null;

      const hash = computeFileHash(filePath);
      // Avoid duplicate active workflow for the exact same file path unless forced
      const existing = this.store.getAllRecords().find(
        (r) => this.normalizeDriveKey(r.drivePath) === key && !r.archived
      );
      if (existing && !forceManual) {
        return existing;
      }

      const id = `PTW-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const originalLocalPath = path.join(ORIGINALS_DIR, `${id}.pdf`);
      fs.copyFileSync(filePath, originalLocalPath);

      const meta = parseSiteMetadata(filePath, this.watchDir);
      const ptwRefNumber = (await extractPtwRefFromPdf(originalLocalPath, meta.fileName)) || id;
      const now = new Date().toISOString();

      const record = {
        id,
        ptwRefNumber,
        ptwType,
        country: meta.country,
        siteId: meta.siteId,
        siteName: meta.siteName,
        fileName: meta.fileName,
        relativePath: meta.relativePath,
        drivePath: filePath,
        driveFileId: null,
        originalLocalPath,
        workingPdfPath: originalLocalPath,
        originalHash: hash,
        overallStatus: 'PENDING_STAGE1',
        createdAt: now,
        updatedAt: now,
        stage1: { status: 'PENDING', token: null, notifications: [] },
        stage2: { status: 'LOCKED', token: null, photos: [], notifications: [] },
        stage3: { status: 'LOCKED', token: null, photos: [], notifications: [] },
        history: [
          {
            time: now,
            stage: 'Intake',
            event: 'PDF_DETECTED',
            actor: 'Drive Watcher',
            details: `Detected ${ptwType} (${meta.fileName}) | PTW Ref: ${ptwRefNumber}`
          }
        ]
      };

      const s1Token = this.store.createToken(id, 1);
      record.stage1.token = s1Token;

      this.store.state.knownFiles[key] = {
        path: filePath,
        hash,
        status: 'tracked',
        ptwId: id,
        lastSeenAt: now
      };
      this.store.saveRecord(record);
      this.store.addLog('info', `New ${ptwType} queued (${id}) for ${meta.siteId} (${meta.siteName}).`);

      await this.dispatchStageNotifications(record, 1);
      await this.refreshExcel();
      return record;
    } finally {
      this.processingPaths.delete(key);
    }
  }

  async handleCloudIntake({ driveFileId, fileName, country, siteId, siteName, pdfBuffer }) {
    if (!fileName || !pdfBuffer) {
      throw new Error('fileName and pdfBuffer are required');
    }
    const ptwType = classifyPtwFile(fileName);
    if (!ptwType) {
      return { skipped: true, reason: 'Only UG- Excavation, Height, or Electrical PTW PDFs are processed.' };
    }

    const existing = this.store.getAllRecords().find(
      (r) => (driveFileId && r.driveFileId === driveFileId) || r.fileName === fileName
    );
    if (existing) {
      return { duplicate: true, record: existing };
    }

    const hash = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
    const id = `PTW-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const originalLocalPath = path.join(ORIGINALS_DIR, `${id}.pdf`);
    fs.writeFileSync(originalLocalPath, pdfBuffer);

    const parsedMeta = parseSiteMetadata(path.join(country || 'Uganda', siteId || 'UG-Unknown', fileName), '');
    const ptwRefNumber = (await extractPtwRefFromPdf(originalLocalPath, fileName)) || id;
    const now = new Date().toISOString();

    const record = {
      id,
      ptwRefNumber,
      ptwType,
      country: country || parsedMeta.country || 'Uganda',
      siteId: siteId || parsedMeta.siteId,
      siteName: siteName || parsedMeta.siteName,
      fileName,
      relativePath: `${country || 'Uganda'}/${siteId || parsedMeta.siteId}/${fileName}`,
      drivePath: `gdrive://${driveFileId || fileName}`,
      driveFileId: driveFileId || null,
      originalLocalPath,
      workingPdfPath: originalLocalPath,
      originalHash: hash,
      overallStatus: 'PENDING_STAGE1',
      createdAt: now,
      updatedAt: now,
      stage1: { status: 'PENDING', token: null, notifications: [] },
      stage2: { status: 'LOCKED', token: null, photos: [], notifications: [] },
      stage3: { status: 'LOCKED', token: null, photos: [], notifications: [] },
      history: [
        {
          time: now,
          stage: 'Intake',
          event: 'CLOUD_PDF_DETECTED',
          actor: 'Cloud Drive Bridge',
          details: `Detected ${ptwType} (${fileName}) | PTW Ref: ${ptwRefNumber}`
        }
      ]
    };

    const s1Token = this.store.createToken(id, 1);
    record.stage1.token = s1Token;
    this.store.saveRecord(record);
    this.store.addLog('info', `Cloud intake ${ptwType} (${ptwRefNumber}) for ${record.siteId}.`);

    saveCloudAsset({
      assetKey: `orig_${id}.pdf`,
      localPath: originalLocalPath,
      mimeType: 'application/pdf'
    }).catch(() => {});

    await this.dispatchStageNotifications(record, 1);
    await this.refreshExcel();
    return { ok: true, record };
  }

  buildStageUrl(token) {
    return `${this.tunnel.getPublicBaseUrl()}/ptw/${token}`;
  }

  buildWhatsAppMessage(record, stage) {
    const token =
      stage === 1 ? record.stage1.token : stage === 2 ? record.stage2.token : record.stage3.token;
    const link = this.buildStageUrl(token);
    const displayRef = record.ptwRefNumber || record.id;

    if (stage === 1) {
      return [
        `🛡️ *NEW PTW APPROVAL REQUIRED (Stage 1/3)*`,
        `*PTW Ref No:* ${displayRef}`,
        `*Permit Type:* ${record.ptwType}`,
        `*Site:* ${record.siteId} — ${record.siteName} (${record.country})`,
        `*Report:* ${record.fileName}`,
        ``,
        `👉 *View PDF & Approve / Reject:*`,
        link,
        ``,
        `_First Approver response updates the PDF & triggers Stage 2 Authoriser._`
      ].join('\n');
    }

    if (stage === 2) {
      return [
        `⚠️ *PTW AUTHORISATION REQUIRED + 2 PICS (Stage 2/3)*`,
        `*PTW Ref No:* ${displayRef}`,
        `*Permit Type:* ${record.ptwType}`,
        `*Site:* ${record.siteId} — ${record.siteName}`,
        `*Stage 1 Approved By:* ${record.stage1.actorName} (${record.stage1.actorRole}) at ${formatDisplayTime(record.stage1.timestamp)}`,
        ``,
        `📸 *View PDF, Upload 2 Verification Pics & Approve/Reject for Work:*`,
        link
      ].join('\n');
    }

    return [
      `✅ *OPTIONAL PTW AUDIT VALIDATION + 2 PICS (Stage 3)*`,
      `*PTW Ref No:* ${displayRef}`,
      `*Permit Type:* ${record.ptwType}`,
      `*Site:* ${record.siteId} — ${record.siteName}`,
      `*Status:* Authorised for Work (Mandatory Stage 2 Complete)`,
      `*Stage 1 Approver:* ${record.stage1.actorName} (${record.stage1.actorRole})`,
      `*Stage 2 Authoriser:* ${record.stage2.actorName} (${record.stage2.actorRole}) — ${record.stage2.decision}`,
      ``,
      `📋 *Optional Auditor Validation Link (Capture 2 Images & OK / Not OK):*`,
      link
    ].join('\n');
  }

  dedupeContacts(...groups) {
    const seen = new Set();
    const out = [];
    for (const grp of groups) {
      for (const person of grp || []) {
        const digits = normalizePhone(person.phone);
        if (!digits || seen.has(digits)) continue;
        seen.add(digits);
        out.push(person);
      }
    }
    return out;
  }

  async notifyOutcome(record, title, extraLines = []) {
    const contacts = this.store.getContacts();
    const recipients = this.dedupeContacts(
      contacts.approvers,
      contacts.authorisers,
      contacts.validators
    );
    const lines = [
      title,
      `*Ref:* ${record.id}`,
      `*Permit Type:* ${record.ptwType}`,
      `*Site:* ${record.siteId} — ${record.siteName}`,
      ...extraLines,
      `📁 Updated PDF & Excel Summary saved in Google Drive.`
    ];
    const results = await this.whatsapp.broadcastToContacts(
      recipients,
      lines.join('\n'),
      record.workingPdfPath || record.originalLocalPath,
      record.fileName
    );
    const sentCount = results.filter((r) => r.ok).length;
    record.history.push({
      time: new Date().toISOString(),
      stage: 'Notification',
      event: 'OUTCOME_BROADCAST',
      actor: 'System',
      details: `Outcome broadcast sent to ${sentCount}/${results.length} unique contacts`
    });
    this.store.saveRecord(record);
    return results;
  }

  async dispatchStageNotifications(record, stage) {
    const contacts = this.store.getContacts();
    const list =
      stage === 1 ? contacts.approvers : stage === 2 ? contacts.authorisers : contacts.validators;

    const msg = this.buildWhatsAppMessage(record, stage);
    const pdfToAttach =
      stage === 1 ? record.originalLocalPath : record.workingPdfPath || record.originalLocalPath;

    const results = await this.whatsapp.broadcastToContacts(list, msg, pdfToAttach, record.fileName);

    const stageObj = stage === 1 ? record.stage1 : stage === 2 ? record.stage2 : record.stage3;
    stageObj.notifications = results;
    stageObj.notifiedAt = new Date().toISOString();

    const sentCount = results.filter((r) => r.ok).length;
    record.history.push({
      time: new Date().toISOString(),
      stage: `Stage ${stage}`,
      event: 'WHATSAPP_SENT',
      actor: 'System',
      details: `Sent to ${sentCount}/${results.length} contacts`
    });
    this.store.saveRecord(record);
    this.store.addLog(
      sentCount > 0 ? 'success' : 'warn',
      `Stage ${stage} WhatsApp dispatch for ${record.id}: ${sentCount}/${results.length} sent.`
    );
    return results;
  }

  async overwriteDrivePdf(record, outBytes) {
    // Cloud Drive overwrite when running 24x7 via Apps Script bridge
    if (record.driveFileId && getCloudSyncUrl()) {
      try {
        const res = await pushCloudPdfOverwrite({
          driveFileId: record.driveFileId,
          fileName: record.fileName,
          siteId: record.siteId,
          country: record.country,
          pdfBytes: outBytes
        });
        if (res && res.newFileId) {
          record.driveFileId = res.newFileId;
          this.store.saveRecord(record);
        }
        this.store.addLog('success', `Cloud Drive PDF overwritten for ${record.ptwRefNumber || record.id}.`);
      } catch (err) {
        this.store.addLog('error', `Cloud Drive PDF overwrite failed: ${err.message}`);
      }
    }

    const targetPath = record.drivePath;
    if (!targetPath || targetPath.startsWith('gdrive://')) return;

    const key = this.normalizeDriveKey(targetPath);
    this.selfWritingPaths.add(key);

    try {
      const dir = path.dirname(targetPath);
      if (fs.existsSync(dir)) {
        let lastErr = null;
        for (let attempt = 1; attempt <= 4; attempt++) {
          try {
            fs.writeFileSync(targetPath, outBytes);
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            await new Promise((r) => setTimeout(r, attempt * 800));
          }
        }
        if (lastErr) throw lastErr;

        const newHash = crypto.createHash('sha256').update(outBytes).digest('hex');
        const stat = fs.statSync(targetPath);
        this.store.state.knownFiles[key] = {
          path: targetPath,
          hash: newHash,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          status: 'tracked',
          ptwId: record.id,
          lastSeenAt: new Date().toISOString()
        };
        this.store.save();
      }
    } finally {
      setTimeout(() => {
        this.selfWritingPaths.delete(key);
      }, 10000);
    }
  }

  async ensureLocalAssets(record) {
    if (!record) return;
    if (record.originalLocalPath && !fs.existsSync(record.originalLocalPath)) {
      fs.mkdirSync(path.dirname(record.originalLocalPath), { recursive: true });
      await loadCloudAssetToFile(`orig_${record.id}.pdf`, record.originalLocalPath);
    }
    for (const stg of [2, 3]) {
      const photos = record[`stage${stg}`]?.photos || [];
      for (const p of photos) {
        if (p.localPath && !fs.existsSync(p.localPath) && p.cloudAssetKey) {
          fs.mkdirSync(path.dirname(p.localPath), { recursive: true });
          await loadCloudAssetToFile(p.cloudAssetKey, p.localPath);
        }
      }
    }
    if (
      record.workingPdfPath &&
      record.workingPdfPath !== record.originalLocalPath &&
      !fs.existsSync(record.workingPdfPath) &&
      record.originalLocalPath &&
      fs.existsSync(record.originalLocalPath)
    ) {
      fs.mkdirSync(WORKING_DIR, { recursive: true });
      await generateStampedPdf(record);
    }
  }

  saveUploadedPhotos(ptwId, stage, files) {
    const dir = path.join(UPLOADS_DIR, ptwId, `stage${stage}`);
    fs.mkdirSync(dir, { recursive: true });
    return files.slice(0, 2).map((file, idx) => {
      const ext = path.extname(file.originalname || '.jpg') || '.jpg';
      const safeName = `stage${stage}_photo${idx + 1}_${Date.now()}${ext}`;
      const dest = path.join(dir, safeName);
      fs.renameSync(file.path, dest);
      const cloudAssetKey = `photo_${ptwId}_s${stage}_${idx + 1}${ext}`;
      saveCloudAsset({
        assetKey: cloudAssetKey,
        localPath: dest,
        mimeType: file.mimetype || 'image/jpeg'
      }).catch(() => {});
      return {
        localPath: dest,
        cloudAssetKey,
        originalName: file.originalname || safeName,
        mimeType: file.mimetype || 'image/jpeg',
        uploadedAt: new Date().toISOString()
      };
    });
  }

  async submitStage(token, payload, uploadedFiles = []) {
    const resolved = this.store.resolveToken(token);
    if (!resolved) {
      throw new Error('Invalid or expired PTW link.');
    }

    const { stage, record } = resolved;
    await this.ensureLocalAssets(record);
    const now = new Date().toISOString();
    const actorName = String(payload.actorName || '').trim();
    const actorRole = String(payload.actorRole || '').trim();
    const actorPhone = String(payload.actorPhone || '').trim();
    const remarks = String(payload.remarks || '').trim();
    const decisionRaw = String(payload.decision || '').trim().toUpperCase();

    if (!actorName) throw new Error('Please select or enter your name.');

    if (stage === 1) {
      if (record.overallStatus !== 'PENDING_STAGE1') {
        throw new Error(`Stage 1 is already completed (${record.stage1.decision} by ${record.stage1.actorName}).`);
      }
      if (!['APPROVED', 'REJECTED'].includes(decisionRaw)) {
        throw new Error('Decision must be APPROVED or REJECTED.');
      }

      record.stage1 = {
        ...record.stage1,
        status: 'COMPLETED',
        decision: decisionRaw,
        actorName,
        actorRole,
        actorPhone,
        remarks,
        timestamp: now
      };

      if (decisionRaw === 'APPROVED') {
        record.overallStatus = 'PENDING_STAGE2';
        const s2Token = this.store.createToken(record.id, 2);
        record.stage2 = { status: 'PENDING', token: s2Token, photos: [], notifications: [] };
      } else {
        record.overallStatus = 'STAGE1_REJECTED';
      }

      record.history.push({
        time: now,
        stage: 'Stage 1 (Approver)',
        event: decisionRaw,
        actor: `${actorName} (${actorRole || 'Approver'})`,
        details: remarks || `Stage 1 ${decisionRaw}`
      });

      this.store.saveRecord(record);
      const { workingPath, outBytes } = await generateStampedPdf(record);
      record.workingPdfPath = workingPath;
      this.store.saveRecord(record);
      await this.overwriteDrivePdf(record, outBytes);

      if (decisionRaw === 'APPROVED') {
        await this.dispatchStageNotifications(record, 2);
      }
      await this.refreshExcel();
      this.store.addLog('success', `${record.id} Stage 1 ${decisionRaw} by ${actorName}. PDF updated in Drive.`);
      return record;
    }

    if (stage === 2) {
      if (record.overallStatus !== 'PENDING_STAGE2') {
        throw new Error(`Stage 2 is not active (current status: ${record.overallStatus}).`);
      }
      if (!['APPROVED FOR WORK', 'REJECTED FOR WORK'].includes(decisionRaw)) {
        throw new Error('Decision must be APPROVED FOR WORK or REJECTED FOR WORK.');
      }
      if (!uploadedFiles || uploadedFiles.length < 2) {
        throw new Error('Authoriser must attach/capture 2 verification photos before submitting.');
      }

      const savedPhotos = this.saveUploadedPhotos(record.id, 2, uploadedFiles);
      record.stage2 = {
        ...record.stage2,
        status: 'COMPLETED',
        decision: decisionRaw,
        actorName,
        actorRole,
        actorPhone,
        remarks,
        photos: savedPhotos,
        timestamp: now
      };

      if (decisionRaw === 'APPROVED FOR WORK') {
        record.overallStatus = 'AUTHORISED_FOR_WORK';
        const s3Token = this.store.createToken(record.id, 3);
        record.stage3 = { status: 'OPTIONAL_PENDING', token: s3Token, photos: [], notifications: [] };
      } else {
        record.overallStatus = 'STAGE2_REJECTED';
      }

      record.history.push({
        time: now,
        stage: 'Stage 2 (Authoriser)',
        event: decisionRaw,
        actor: `${actorName} (${actorRole || 'Authoriser'})`,
        details: `${savedPhotos.length} photos attached. ${remarks || ''}`.trim()
      });

      this.store.saveRecord(record);
      const { workingPath, outBytes } = await generateStampedPdf(record);
      record.workingPdfPath = workingPath;
      this.store.saveRecord(record);
      await this.overwriteDrivePdf(record, outBytes);

      if (decisionRaw === 'APPROVED FOR WORK') {
        await this.dispatchStageNotifications(record, 3);
      }
      await this.refreshExcel();
      this.store.addLog('success', `${record.id} Stage 2 ${decisionRaw} by ${actorName} (+2 pics). PDF updated in Drive.`);
      return record;
    }

    if (stage === 3) {
      if (!['AUTHORISED_FOR_WORK', 'PENDING_STAGE3'].includes(record.overallStatus)) {
        throw new Error(`Stage 3 is not active (current status: ${record.overallStatus}).`);
      }
      if (!['OK', 'NOT OK'].includes(decisionRaw)) {
        throw new Error('Decision must be OK or NOT OK.');
      }
      if (!uploadedFiles || uploadedFiles.length < 2) {
        throw new Error('Auditor / Validator must capture/upload 2 validation photos before submitting.');
      }

      const savedPhotos = this.saveUploadedPhotos(record.id, 3, uploadedFiles);
      record.stage3 = {
        ...record.stage3,
        status: 'COMPLETED',
        decision: decisionRaw,
        actorName,
        actorRole,
        actorPhone,
        remarks,
        photos: savedPhotos,
        timestamp: now
      };

      record.overallStatus = decisionRaw === 'OK' ? 'FINAL_VALIDATED_OK' : 'STAGE3_NOT_OK';

      record.history.push({
        time: now,
        stage: 'Stage 3 (Validator)',
        event: decisionRaw === 'OK' ? 'OK_TO_PROCEED' : 'NOT_OK_HOLD',
        actor: `${actorName} (${actorRole || 'Validator'})`,
        details: `${savedPhotos.length} audit photos attached. ${remarks || ''}`.trim()
      });

      this.store.saveRecord(record);
      const { workingPath, outBytes } = await generateStampedPdf(record);
      record.workingPdfPath = workingPath;
      this.store.saveRecord(record);
      await this.overwriteDrivePdf(record, outBytes);

      await this.refreshExcel();
      this.store.addLog('success', `${record.ptwRefNumber || record.id} Stage 3 ${decisionRaw} by ${actorName}. Final PDF stored in Drive.`);
      return record;
    }

    throw new Error('Unknown stage.');
  }

  async reextractBadRefs() {
    const records = this.store.getAllRecords();
    let updatedCount = 0;
    for (const rec of records) {
      let changed = false;
      const needsRef = !rec.ptwRefNumber || /^PTW-/i.test(rec.ptwRefNumber) || /Country:/i.test(rec.ptwRefNumber);
      if (needsRef) {
        let fixedRef = null;
        if (rec.ptwRefNumber && /Country:/i.test(rec.ptwRefNumber)) {
          fixedRef = normalizePtwRefMatch(rec.ptwRefNumber);
        }
        if (!fixedRef || /^PTW-/i.test(fixedRef)) {
          fixedRef = extractPtwRefFromFilename(rec.fileName);
        }
        if (!fixedRef) {
          await this.ensureLocalAssets(rec);
          const pdfPath = fs.existsSync(rec.originalLocalPath) ? rec.originalLocalPath : rec.workingPdfPath;
          fixedRef = await extractPtwRefFromPdf(pdfPath, rec.fileName);
        }
        if (fixedRef && fixedRef !== rec.ptwRefNumber) {
          rec.ptwRefNumber = fixedRef;
          changed = true;
        }
      }

      if (rec.siteName && /(?:Work Permit|PTW_II[UZN]L|IIUL\s+(?:HEIGHT|ELECTRICAL|EXCAVATION))/i.test(rec.siteName)) {
        const cleanMeta = parseSiteMetadata(path.join(rec.country || 'Uganda', rec.siteId || '', rec.fileName), '');
        if (cleanMeta.siteName && cleanMeta.siteName !== rec.siteName) {
          rec.siteName = cleanMeta.siteName;
          changed = true;
        }
      }

      if (changed) {
        this.store.saveRecord(rec);
        updatedCount++;
      }
    }
    if (updatedCount > 0) {
      this.store.addLog('success', `Normalized PTW Reference Number & Site Name for ${updatedCount} existing record(s).`);
      await this.refreshExcel();
    }
    return updatedCount;
  }

  refreshExcel() {
    this.excelQueue = this.excelQueue
      .then(async () => {
        const records = this.store.getAllRecords();
        const res = await generateExcelReport(records, this.watchDir, this.excelFileName);
        if (res.driveError) {
          this.store.addLog('warn', `Excel saved locally, Drive copy deferred: ${res.driveError}`);
        }
        if (getCloudSyncUrl() && res.localOut) {
          try {
            await pushCloudExcel({ fileName: this.excelFileName, localExcelPath: res.localOut });
          } catch (cloudErr) {
            this.store.addLog('warn', `Cloud Excel sync warning: ${cloudErr.message}`);
          }
        }
        return res;
      })
      .catch((err) => {
        this.store.addLog('error', `Excel generation failed: ${err.message}`);
      });
    return this.excelQueue;
  }
}

module.exports = { WorkflowManager };
