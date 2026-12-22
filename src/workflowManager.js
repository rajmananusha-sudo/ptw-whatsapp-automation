const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chokidar = require('chokidar');
const { classifyPtwFile, parseSiteMetadata, normalizePhone, getSiteTimeZone, getLocalDateYmd } = require('./config');
const { ORIGINALS_DIR, UPLOADS_DIR, WORKING_DIR } = require('./store');
const { generateStampedPdf, formatDisplayTime } = require('./pdfEngine');
const { generateExcelReport } = require('./excelEngine');
const { extractPtwRefFromPdf, extractPtwHeaderDetailsFromPdf, extractPtwRefFromFilename, normalizePtwRefMatch } = require('./pdfRefExtractor');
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
    this.lockSweepTimer = null;
    this.isLockSweepRunning = false;
    this.selfWritingPaths = new Set();
    this.processingPaths = new Set();
    this.processingPtwKeys = new Set();
    this.excelQueue = Promise.resolve();
  }

  normalizeDriveKey(filePath) {
    return path.resolve(filePath).toLowerCase();
  }

  normalizePtwKey(ptwRefNumber) {
    const s = String(ptwRefNumber || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!s || s.startsWith('ptw-')) return null;
    return s;
  }

  findExistingByPtwRef(ptwRefNumber) {
    const ptwKey = this.normalizePtwKey(ptwRefNumber);
    if (!ptwKey) return null;
    return (
      this.store.getAllRecords().find((r) => this.normalizePtwKey(r.ptwRefNumber) === ptwKey) || null
    );
  }

  statusRank(status) {
    switch (status) {
      case 'FINAL_VALIDATED_OK': return 6;
      case 'AUTHORISED_FOR_WORK':
      case 'PENDING_STAGE3': return 5;
      case 'LOCKED_NO_ACTION':
      case 'PENDING_STAGE2': return 4;
      case 'PENDING_STAGE1': return 3;
      case 'STAGE3_NOT_OK': return 2;
      case 'STAGE2_REJECTED':
      case 'STAGE1_REJECTED': return 1;
      default: return 0;
    }
  }

  isSameDayExpired(record, nowDate = new Date()) {
    if (!record || !['PENDING_STAGE1', 'PENDING_STAGE2'].includes(record.overallStatus)) {
      return false;
    }
    const tz = getSiteTimeZone();
    const raisedDate = getLocalDateYmd(record.createdAt, tz);
    const todayDate = getLocalDateYmd(nowDate, tz);
    if (!raisedDate || !todayDate) return false;
    return raisedDate < todayDate;
  }

  getLastMilestoneInfo(record) {
    if (record.overallStatus === 'PENDING_STAGE2' || record.stage1?.decision === 'APPROVED') {
      return {
        lockedStage: 2,
        lastMilestone: 'Stage 1 Approved — Stage 2 Authorisation Unattended'
      };
    }
    return {
      lockedStage: 1,
      lastMilestone: 'Stage 1 Approval Unattended'
    };
  }

  applyLockNoActionToRecord(record, nowDate = new Date()) {
    const tz = getSiteTimeZone();
    const nowIso = nowDate.toISOString();
    const raisedDate = getLocalDateYmd(record.createdAt, tz);
    const lockedDate = getLocalDateYmd(nowDate, tz);
    const { lockedStage, lastMilestone } = this.getLastMilestoneInfo(record);

    record.overallStatus = 'LOCKED_NO_ACTION';
    record.lockedNoAction = {
      locked: true,
      lockedAt: nowIso,
      raisedDate,
      lockedDate,
      timeZone: tz,
      lockedStage,
      lastMilestone
    };

    if (lockedStage === 1) {
      record.stage1 = {
        ...record.stage1,
        status: 'LOCKED_NO_ACTION',
        decision: 'LOCKED FOR NO ACTION',
        remarks: record.stage1?.remarks || `Auto-locked: not attended on raised date (${raisedDate})`,
        lockedAt: nowIso
      };
      record.stage2 = { ...record.stage2, status: 'LOCKED' };
      record.stage3 = { ...record.stage3, status: 'LOCKED' };
    } else {
      record.stage2 = {
        ...record.stage2,
        status: 'LOCKED_NO_ACTION',
        decision: 'LOCKED FOR NO ACTION',
        remarks: record.stage2?.remarks || `Auto-locked: Stage 2 not attended on raised date (${raisedDate})`,
        lockedAt: nowIso
      };
      record.stage3 = { ...record.stage3, status: 'LOCKED' };
    }

    record.history = record.history || [];
    record.history.push({
      time: nowIso,
      stage: `Stage ${lockedStage} (Same-Day Freeze)`,
      event: 'LOCKED_NO_ACTION',
      actor: 'System',
      details: `PTW raised on ${raisedDate} was unattended on ${raisedDate} (${tz}). Frozen at milestone: ${lastMilestone}.`
    });

    this.store.saveRecord(record);
    return record;
  }

  async syncLockedPdf(record) {
    try {
      await this.ensureLocalAssets(record);
      const { workingPath, outBytes } = await generateStampedPdf(record);
      record.workingPdfPath = workingPath;
      this.store.saveRecord(record);
      await this.overwriteDrivePdf(record, outBytes);
    } catch (err) {
      this.store.addLog(
        'warn',
        `Locked PDF stamp deferred for ${record.ptwRefNumber || record.id}: ${err.message}`
      );
    }
  }

  async lockSingleRecord(record, nowDate = new Date()) {
    this.applyLockNoActionToRecord(record, nowDate);
    this.store.addLog(
      'warn',
      `Auto-locked ${record.ptwRefNumber || record.id} as LOCKED_NO_ACTION (${record.lockedNoAction.lastMilestone}; raised ${record.lockedNoAction.raisedDate}).`
    );
    await this.syncLockedPdf(record);
    await this.refreshExcel();
    return record;
  }

  async lockExpiredPendingPtws(nowDate = new Date()) {
    if (this.isLockSweepRunning) return [];
    this.isLockSweepRunning = true;
    const lockedRecords = [];
    try {
      const records = this.store.getAllRecords();
      for (const rec of records) {
        if (!this.isSameDayExpired(rec, nowDate)) continue;
        this.applyLockNoActionToRecord(rec, nowDate);
        lockedRecords.push(rec);
        this.store.addLog(
          'warn',
          `Auto-locked ${rec.ptwRefNumber || rec.id} as LOCKED_NO_ACTION (${rec.lockedNoAction.lastMilestone}; raised ${rec.lockedNoAction.raisedDate}).`
        );
      }

      for (const rec of lockedRecords) {
        await this.syncLockedPdf(rec);
      }

      if (lockedRecords.length > 0) {
        await this.refreshExcel();
      }
      return lockedRecords;
    } finally {
      this.isLockSweepRunning = false;
    }
  }

  async start() {
    await this.reextractBadRefs().catch((err) => {
      this.store.addLog('warn', `Ref backfill warning: ${err.message}`);
    });
    await this.deduplicateExistingRecords().catch((err) => {
      this.store.addLog('warn', `Dedup cleanup warning: ${err.message}`);
    });
    await this.lockExpiredPendingPtws().catch((err) => {
      this.store.addLog('warn', `Same-day lock sweep warning: ${err.message}`);
    });

    // Run same-day expiry check every 60s in both local Drive and Cloud Bridge modes
    this.lockSweepTimer = setInterval(() => {
      this.lockExpiredPendingPtws().catch((err) => {
        this.store.addLog('error', `Same-day lock sweep error: ${err.message}`);
      });
    }, 60 * 1000);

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
    if (this.lockSweepTimer) {
      clearInterval(this.lockSweepTimer);
      this.lockSweepTimer = null;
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
      const headerDetails = await extractPtwHeaderDetailsFromPdf(originalLocalPath, meta.fileName, meta.country);
      const ptwRefNumber = headerDetails.ptwRefNumber || id;
      const ptwKey = this.normalizePtwKey(ptwRefNumber);

      if (ptwKey && this.processingPtwKeys.has(ptwKey)) {
        try { fs.unlinkSync(originalLocalPath); } catch {}
        return null;
      }
      if (ptwKey) this.processingPtwKeys.add(ptwKey);

      try {
        const dupRes = await this.handleExistingPtwNumber({
          ptwRefNumber,
          tempPdfPath: originalLocalPath,
          hash,
          fileName: meta.fileName,
          drivePath: filePath,
          driveFileId: null,
          meta
        });
        if (dupRes) {
          this.store.state.knownFiles[key] = {
            path: filePath,
            hash,
            status: dupRes.updatedExisting ? 'tracked' : 'duplicate_skipped',
            ptwId: dupRes.record.id,
            lastSeenAt: new Date().toISOString()
          };
          this.store.save();
          return dupRes.record;
        }

        const now = new Date().toISOString();

        const record = {
          id,
          ptwRefNumber,
          ptwType,
          country: meta.country,
          siteId: meta.siteId,
          siteName: meta.siteName,
          supervisorName: headerDetails.supervisorName || '',
          supervisorPhone: headerDetails.supervisorPhone || '',
          supervisorChecked: true,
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
        this.store.addLog('info', `New ${ptwType} queued (${ptwRefNumber}) for ${meta.siteId} (${meta.siteName}).`);

        await this.dispatchStageNotifications(record, 1);
        await this.refreshExcel();
        return record;
      } finally {
        if (ptwKey) this.processingPtwKeys.delete(ptwKey);
      }
    } finally {
      this.processingPaths.delete(key);
    }
  }

  async handleExistingPtwNumber({ ptwRefNumber, tempPdfPath, hash, fileName, drivePath, driveFileId, meta }) {
    const existing = this.findExistingByPtwRef(ptwRefNumber);
    if (!existing) return null;

    const isRejected = ['STAGE1_REJECTED', 'STAGE2_REJECTED', 'STAGE3_NOT_OK'].includes(existing.overallStatus);
    const isPendingS1 = existing.overallStatus === 'PENDING_STAGE1';
    const isDifferentPdf = hash && existing.originalHash && hash !== existing.originalHash;

    // Update in-place only if revised PDF arrived for a rejected permit or before Stage 1 acted
    if ((isRejected || isPendingS1) && isDifferentPdf) {
      const targetOrig = existing.originalLocalPath || path.join(ORIGINALS_DIR, `${existing.id}.pdf`);
      fs.mkdirSync(path.dirname(targetOrig), { recursive: true });
      fs.copyFileSync(tempPdfPath, targetOrig);
      try { fs.unlinkSync(tempPdfPath); } catch {}

      const now = new Date().toISOString();
      existing.originalLocalPath = targetOrig;
      existing.workingPdfPath = targetOrig;
      existing.originalHash = hash;
      existing.fileName = fileName || existing.fileName;
      if (drivePath) existing.drivePath = drivePath;
      if (driveFileId) existing.driveFileId = driveFileId;
      if (meta?.siteName) existing.siteName = meta.siteName;

      saveCloudAsset({
        assetKey: `orig_${existing.id}.pdf`,
        localPath: targetOrig,
        mimeType: 'application/pdf'
      }).catch(() => {});

      if (isRejected) {
        existing.overallStatus = 'PENDING_STAGE1';
        const s1Token = this.store.createToken(existing.id, 1);
        existing.stage1 = { status: 'PENDING', token: s1Token, notifications: [] };
        existing.stage2 = { status: 'LOCKED', token: null, photos: [], notifications: [] };
        existing.stage3 = { status: 'LOCKED', token: null, photos: [], notifications: [] };
        existing.history.push({
          time: now,
          stage: 'Intake',
          event: 'REVISED_PTW_DETECTED',
          actor: 'System',
          details: `Replaced previously rejected PTW (${ptwRefNumber}) with latest file: ${fileName}`
        });
        this.store.saveRecord(existing);
        this.store.addLog('info', `Revised PTW (${ptwRefNumber}) replaced rejected record ${existing.id}; re-notifying Stage 1.`);
        await this.dispatchStageNotifications(existing, 1);
      } else {
        existing.history.push({
          time: now,
          stage: 'Intake',
          event: 'UPDATED_PDF_BEFORE_APPROVAL',
          actor: 'System',
          details: `Updated PDF in-place for ${ptwRefNumber}: ${fileName}`
        });
        this.store.saveRecord(existing);
        this.store.addLog('info', `Updated Stage 1 PDF in-place for ${ptwRefNumber} (${existing.id}) without duplicate alert.`);
      }

      await this.refreshExcel();
      return { updatedExisting: true, record: existing };
    }

    // Otherwise skip repeated/duplicate PTW Number cleanly
    try { fs.unlinkSync(tempPdfPath); } catch {}
    this.store.addLog(
      'info',
      `Skipped duplicate PTW (${ptwRefNumber}) — already active/completed as ${existing.id} (${existing.overallStatus}).`
    );
    return { skipped: true, duplicate: true, record: existing };
  }

  async handleCloudIntake({ driveFileId, fileName, country, siteId, siteName, pdfBuffer }) {
    if (!fileName || !pdfBuffer) {
      throw new Error('fileName and pdfBuffer are required');
    }
    const ptwType = classifyPtwFile(fileName);
    if (!ptwType) {
      return { skipped: true, reason: 'Only UG- Excavation, Height, or Electrical PTW PDFs are processed.' };
    }

    const existingFile = this.store.getAllRecords().find(
      (r) => (driveFileId && r.driveFileId === driveFileId) || r.fileName === fileName
    );
    if (existingFile) {
      return { duplicate: true, record: existingFile };
    }

    const hash = crypto.createHash('sha256').update(pdfBuffer).digest('hex');
    const id = `PTW-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const originalLocalPath = path.join(ORIGINALS_DIR, `${id}.pdf`);
    fs.writeFileSync(originalLocalPath, pdfBuffer);

    const parsedMeta = parseSiteMetadata(path.join(country || 'Uganda', siteId || 'UG-Unknown', fileName), '');
    const headerDetails = await extractPtwHeaderDetailsFromPdf(originalLocalPath, fileName, country || parsedMeta.country || 'Uganda');
    const ptwRefNumber = headerDetails.ptwRefNumber || id;
    const ptwKey = this.normalizePtwKey(ptwRefNumber);

    if (ptwKey && this.processingPtwKeys.has(ptwKey)) {
      try { fs.unlinkSync(originalLocalPath); } catch {}
      return { skipped: true, duplicate: true, reason: 'PTW Number currently being processed.' };
    }
    if (ptwKey) this.processingPtwKeys.add(ptwKey);

    try {
      const dupRes = await this.handleExistingPtwNumber({
        ptwRefNumber,
        tempPdfPath: originalLocalPath,
        hash,
        fileName,
        drivePath: `gdrive://${driveFileId || fileName}`,
        driveFileId: driveFileId || null,
        meta: parsedMeta
      });
      if (dupRes) {
        return {
          skipped: Boolean(dupRes.skipped),
          duplicate: Boolean(dupRes.duplicate),
          updatedExisting: Boolean(dupRes.updatedExisting),
          record: dupRes.record
        };
      }

      const now = new Date().toISOString();

      const record = {
        id,
        ptwRefNumber,
        ptwType,
        country: country || parsedMeta.country || 'Uganda',
        siteId: siteId || parsedMeta.siteId,
        siteName: siteName || parsedMeta.siteName,
        supervisorName: headerDetails.supervisorName || '',
        supervisorPhone: headerDetails.supervisorPhone || '',
        supervisorChecked: true,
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
    } finally {
      if (ptwKey) this.processingPtwKeys.delete(ptwKey);
    }
  }

  buildStageUrl(token) {
    return `${this.tunnel.getPublicBaseUrl()}/ptw/${token}`;
  }

  async ensureSupervisorMetadata(record) {
    if (!record || record.supervisorPhone || record.supervisorChecked) return record;
    record.supervisorChecked = true;
    try {
      await this.ensureLocalAssets(record);
      const pdfPath =
        record.originalLocalPath && fs.existsSync(record.originalLocalPath)
          ? record.originalLocalPath
          : record.workingPdfPath;
      if (pdfPath && fs.existsSync(pdfPath)) {
        const details = await extractPtwHeaderDetailsFromPdf(pdfPath, record.fileName, record.country || 'Uganda');
        if (details.supervisorName && !record.supervisorName) {
          record.supervisorName = details.supervisorName;
        }
        if (details.supervisorPhone && !record.supervisorPhone) {
          record.supervisorPhone = details.supervisorPhone;
        }
      }
    } catch (err) {
      this.store.addLog('warn', `Supervisor metadata lookup warning for ${record.id}: ${err.message}`);
    }
    this.store.saveRecord(record);
    return record;
  }

  async ensureStageVideoCallLink(record, stage, { forceRefresh = false } = {}) {
    if (!record || (stage !== 2 && stage !== 3)) return null;
    const stageObj = stage === 2 ? record.stage2 : record.stage3;
    if (!stageObj) return null;
    if (!forceRefresh && stageObj.videoCallUrl) return stageObj.videoCallUrl;
    if (typeof this.whatsapp?.createVideoCallLink !== 'function') return stageObj.videoCallUrl || null;

    const url = await this.whatsapp.createVideoCallLink();
    if (!url) return stageObj.videoCallUrl || null;

    const nowIso = new Date().toISOString();
    stageObj.videoCallUrl = url;
    stageObj.videoCallGeneratedAt = nowIso;
    record.history = record.history || [];
    record.history.push({
      time: nowIso,
      stage: `Stage ${stage}`,
      event: 'VIDEO_CALL_LINK_CREATED',
      actor: 'System',
      details: `Generated WhatsApp video call link: ${url}`
    });
    this.store.saveRecord(record);
    return url;
  }

  async handleStageVideoCallAction(token, { refresh = false, notifySupervisor = false } = {}) {
    const resolved = this.store.resolveToken(token);
    if (!resolved) {
      throw new Error('Invalid or expired PTW link.');
    }
    const { stage, record } = resolved;
    if (stage === 1) {
      throw new Error('WhatsApp video call verification is only required for Stage 2 (Authoriser) and Stage 3 (Validator).');
    }
    if (this.isSameDayExpired(record)) {
      await this.lockSingleRecord(record).catch(() => {});
    }
    if (record.overallStatus === 'LOCKED_NO_ACTION') {
      throw new Error('This PTW is Locked for No Action. Video verification is disabled.');
    }
    const isActive =
      (stage === 2 && record.overallStatus === 'PENDING_STAGE2') ||
      (stage === 3 && ['AUTHORISED_FOR_WORK', 'PENDING_STAGE3'].includes(record.overallStatus));
    if (!isActive) {
      throw new Error(`Stage ${stage} is already completed (${record.overallStatus}).`);
    }

    await this.ensureSupervisorMetadata(record);
    const stageObj = stage === 2 ? record.stage2 : record.stage3;
    const videoCallUrl = await this.ensureStageVideoCallLink(record, stage, { forceRefresh: Boolean(refresh) });
    if (!videoCallUrl) {
      return {
        ok: false,
        videoCallUrl: stageObj?.videoCallUrl || null,
        supervisorName: record.supervisorName || '',
        supervisorPhone: record.supervisorPhone || '',
        error: 'Could not generate WhatsApp Video Call link right now (check WhatsApp Web connection or use direct WhatsApp chat).'
      };
    }

    let supervisorNotified = false;
    let notifyError = null;
    if (notifySupervisor) {
      if (!record.supervisorPhone) {
        notifyError = 'Site Supervisor contact number is missing from this PTW PDF.';
      } else {
        const msg = [
          `📹 *PTW Video Verification Call (${stage === 2 ? 'Authoriser' : 'Validator'})*`,
          `*Ref:* ${record.ptwRefNumber || record.id}`,
          `*Site:* ${record.siteId} — ${record.siteName}`,
          `👉 *Tap to Join WhatsApp Video Call:*`,
          videoCallUrl
        ].join('\n');
        const sendRes = await this.whatsapp.sendMessageToPhone(record.supervisorPhone, msg);
        supervisorNotified = Boolean(sendRes?.ok);
        if (!supervisorNotified) {
          notifyError = sendRes?.error || 'Failed to send link to Site Supervisor on WhatsApp.';
        } else {
          stageObj.supervisorNotifiedAt = new Date().toISOString();
          record.history.push({
            time: stageObj.supervisorNotifiedAt,
            stage: `Stage ${stage}`,
            event: 'SUPERVISOR_VIDEO_LINK_SENT',
            actor: 'System',
            details: `Sent video call link to ${record.supervisorName || 'Supervisor'} (${record.supervisorPhone})`
          });
          this.store.saveRecord(record);
        }
      }
    }

    return {
      ok: true,
      videoCallUrl,
      supervisorName: record.supervisorName || '',
      supervisorPhone: record.supervisorPhone || '',
      supervisorNotified,
      notifyError
    };
  }

  buildWhatsAppMessage(record, stage) {
    const token =
      stage === 1 ? record.stage1.token : stage === 2 ? record.stage2.token : record.stage3.token;
    const link = this.buildStageUrl(token);
    const displayRef = record.ptwRefNumber || record.id;
    const supDisplay = [record.supervisorName, record.supervisorPhone].filter(Boolean).join(' • ');
    const supLine = supDisplay ? `*Site Supervisor:* ${supDisplay}` : null;
    const videoUrl = stage === 2 ? record.stage2?.videoCallUrl : stage === 3 ? record.stage3?.videoCallUrl : null;
    const videoLine = videoUrl ? `*WhatsApp Video Call:* ${videoUrl}` : null;

    if (stage === 1) {
      return [
        `🛡️ *PTW Stage 1 Approval*`,
        `*Ref:* ${displayRef}`,
        `*Site:* ${record.siteId} — ${record.siteName} (${record.ptwType})`,
        `👉 *View PDF & Approve / Reject:*`,
        link
      ].join('\n');
    }

    if (stage === 2) {
      return [
        `⚠️ *PTW Stage 2 Authorisation (+2 Pics)*`,
        `*Ref:* ${displayRef}`,
        `*Site:* ${record.siteId} — ${record.siteName} (${record.ptwType})`,
        `*Stage 1 Approved:* ${record.stage1.actorName}`,
        supLine,
        videoLine,
        `📸 *View PDF, Video Call & Upload 2 Pics:*`,
        link
      ].filter(Boolean).join('\n');
    }

    return [
      `✅ *PTW Stage 3 Audit (Optional +2 Pics)*`,
      `*Ref:* ${displayRef}`,
      `*Site:* ${record.siteId} — ${record.siteName} (${record.ptwType})`,
      `*Authorised By:* ${record.stage2.actorName}`,
      supLine,
      videoLine,
      `📋 *View PDF, Video Call & Validate:*`,
      link
    ].filter(Boolean).join('\n');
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
    if (stage === 2 || stage === 3) {
      await this.ensureSupervisorMetadata(record);
      await this.ensureStageVideoCallLink(record, stage).catch(() => null);
    }
    const contacts = this.store.getContacts();
    const list =
      stage === 1 ? contacts.approvers : stage === 2 ? contacts.authorisers : contacts.validators;

    const msg = this.buildWhatsAppMessage(record, stage);
    // Do not attach a separate PDF file; users open/view the PDF directly inside the portal link
    const results = await this.whatsapp.broadcastToContacts(list, msg, null, null);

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
    if (record.overallStatus === 'LOCKED_NO_ACTION') {
      throw new Error(
        `This PTW is Locked for No Action (${record.lockedNoAction?.lastMilestone || 'unattended on raised date'}). No further action is allowed.`
      );
    }
    if ((stage === 1 || stage === 2) && this.isSameDayExpired(record)) {
      await this.lockSingleRecord(record);
      throw new Error(
        `This PTW was raised on ${record.lockedNoAction?.raisedDate || 'an earlier date'} and was not attended on the same date. It is now Locked for No Action.`
      );
    }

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

      if (
        ['PENDING_STAGE1', 'PENDING_STAGE2'].includes(rec.overallStatus) &&
        !rec.supervisorPhone &&
        !rec.supervisorChecked
      ) {
        await this.ensureSupervisorMetadata(rec);
        if (rec.supervisorPhone || rec.supervisorName) updatedCount++;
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

  async deduplicateExistingRecords() {
    const records = this.store.getAllRecords();
    const groups = new Map();
    for (const rec of records) {
      const k = this.normalizePtwKey(rec.ptwRefNumber);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(rec);
    }

    let removedCount = 0;
    for (const [ptwKey, list] of groups.entries()) {
      if (list.length <= 1) continue;
      list.sort((a, b) => {
        const rDiff = this.statusRank(b.overallStatus) - this.statusRank(a.overallStatus);
        if (rDiff !== 0) return rDiff;
        const uDiff = new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt);
        if (uDiff !== 0) return uDiff;
        return new Date(b.createdAt) - new Date(a.createdAt);
      });

      const keeper = list[0];
      const losers = list.slice(1);
      for (const loser of losers) {
        delete this.store.state.records[loser.id];
        for (const [tok, info] of Object.entries(this.store.state.tokens || {})) {
          if (info && info.ptwId === loser.id) {
            delete this.store.state.tokens[tok];
          }
        }
        removedCount++;
        this.store.addLog(
          'info',
          `Deduplicated ${ptwKey}: kept latest/progressed ${keeper.id} (${keeper.overallStatus}), removed duplicate ${loser.id} (${loser.overallStatus}).`
        );
      }
    }

    if (removedCount > 0) {
      this.store.save();
      await this.refreshExcel();
    }
    return removedCount;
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
