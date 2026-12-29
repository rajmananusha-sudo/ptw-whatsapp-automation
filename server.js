if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = '2';
}
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { Store, DATA_DIR, UPLOADS_DIR } = require('./src/store');
const { TunnelService } = require('./src/tunnelService');
const { WhatsAppService } = require('./src/whatsappService');
const { WorkflowManager } = require('./src/workflowManager');
const { BoqManager } = require('./src/boqManager');
const { classifyBoqFile, BOQ_EXCEL_FILENAME } = require('./src/boqCatalog');
const { getCloudSyncUrl, getCloudSyncSecret, deleteCloudFile } = require('./src/cloudDriveSync');

function removeLocalFileSafe(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch (err) {
    console.warn(`Failed to delete local file ${filePath}:`, err.message);
  }
  return false;
}

function removeLocalDirSafe(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return true;
    }
  } catch (err) {
    console.warn(`Failed to delete local dir ${dirPath}:`, err.message);
  }
  return false;
}

function collectAndDeleteRecordFiles(rec, recordId) {
  let removed = 0;
  const candidates = [
    rec.originalLocalPath,
    rec.workingPdfPath,
    rec.approvedPdfPath,
    rec.drivePath
  ];
  for (const stg of [rec.stage1, rec.stage2, rec.stage3]) {
    if (stg && Array.isArray(stg.photos)) {
      for (const p of stg.photos) {
        if (p && p.localPath) candidates.push(p.localPath);
      }
    }
  }
  const seen = new Set();
  for (const p of candidates) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    if (removeLocalFileSafe(p)) removed += 1;
  }
  if (recordId) {
    const uploadDir = path.join(UPLOADS_DIR, recordId);
    if (removeLocalDirSafe(uploadDir)) removed += 1;
  }
  return removed;
}

function markKnownFileDeleted(store, rec) {
  if (!store?.state?.knownFiles || !rec) return;
  const keys = [rec.drivePath, rec.relativePath, rec.driveFileId && `drive:${rec.driveFileId}`]
    .filter(Boolean)
    .map((k) => String(k));
  for (const k of keys) {
    if (store.state.knownFiles[k]) {
      store.state.knownFiles[k] = {
        ...store.state.knownFiles[k],
        status: 'deleted',
        deletedAt: new Date().toISOString()
      };
    }
  }
}

const PORT = Number(process.env.PORT || 4290);
const DRIVE_WATCH_DIR = process.env.DRIVE_WATCH_DIR || 'G:\\My Drive\\Civil Checksheet Submissions';
const EXCEL_REPORT_FILENAME = process.env.EXCEL_REPORT_FILENAME || 'PTW_Workflow_Summary_Report.xlsx';

const app = express();
app.use(express.json({ limit: '35mb' }));
app.use(express.urlencoded({ extended: true }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'Invalid JSON payload' });
  }
  next(err);
});

const tempUploadDir = path.join(UPLOADS_DIR, '_tmp');
fs.mkdirSync(tempUploadDir, { recursive: true });
const upload = multer({
  dest: tempUploadDir,
  limits: { fileSize: 15 * 1024 * 1024, files: 4 }
});

const store = new Store();
const resolvedPublicUrl = process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '';
const tunnel = new TunnelService(PORT, resolvedPublicUrl);
const whatsapp = new WhatsAppService(store);
const workflow = new WorkflowManager({
  store,
  whatsapp,
  tunnel,
  watchDir: DRIVE_WATCH_DIR,
  excelFileName: EXCEL_REPORT_FILENAME
});
const boqManager = new BoqManager({
  store,
  whatsapp,
  tunnel,
  watchDir: DRIVE_WATCH_DIR,
  excelFileName: BOQ_EXCEL_FILENAME
});

// Serve static assets: never stale-cache JS/CSS/HTML so APK WebViews always get updates
app.use(
  '/static',
  express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
      if (/\.(js|css|html)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=86400');
      }
    }
  })
);

// Ultra-fast health check for Render (must respond in <5s even under load)
app.get('/healthz', (req, res) => {
  res.status(200).type('text/plain').send('ok');
});

function sendNoCacheHtml(res, filePath) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(filePath);
}

// Admin Dashboard
app.get('/', (req, res) => {
  sendNoCacheHtml(res, path.join(__dirname, 'public', 'index.html'));
});

// Mobile Stage Review & Capture Portal
app.get('/ptw/:token', (req, res) => {
  sendNoCacheHtml(res, path.join(__dirname, 'public', 'ptw.html'));
});

// Mobile BOQ Validation & Approval Portal
app.get('/boq/:token', (req, res) => {
  sendNoCacheHtml(res, path.join(__dirname, 'public', 'boq.html'));
});

// Read-Only Field Team Monitor & Download Portal
app.get('/field', (req, res) => {
  sendNoCacheHtml(res, path.join(__dirname, 'public', 'field.html'));
});

// Direct Android APK Download Redirects
const APK_RELEASE_BASE =
  process.env.APK_RELEASE_BASE ||
  'https://github.com/rajmananusha-sudo/ptw-whatsapp-automation/releases/download/latest-apk';

app.get('/download/Indus-Africa-PTW-Admin.apk', (req, res) => {
  res.redirect(302, `${APK_RELEASE_BASE}/Indus-Africa-PTW-Admin.apk`);
});

app.get('/download/Indus-Africa-PTW-Field.apk', (req, res) => {
  res.redirect(302, `${APK_RELEASE_BASE}/Indus-Africa-PTW-Field.apk`);
});

app.get('/download/PTW-Admin.apk', (req, res) => {
  res.redirect(302, `${APK_RELEASE_BASE}/Indus-Africa-PTW-Admin.apk`);
});

app.get('/download/PTW-Field.apk', (req, res) => {
  res.redirect(302, `${APK_RELEASE_BASE}/Indus-Africa-PTW-Field.apk`);
});

// ========================
// SYSTEM STATUS & WHATSAPP
// ========================
app.get('/api/status', (req, res) => {
  const records = store.getAllRecords();
  const counts = {
    total: records.length,
    pendingStage1: records.filter((r) => r.overallStatus === 'PENDING_STAGE1').length,
    pendingStage2: records.filter((r) => r.overallStatus === 'PENDING_STAGE2').length,
    authorised: records.filter((r) =>
      ['AUTHORISED_FOR_WORK', 'PENDING_STAGE3'].includes(r.overallStatus)
    ).length,
    finalOk: records.filter((r) => r.overallStatus === 'FINAL_VALIDATED_OK').length,
    rejectedOrHold: records.filter((r) =>
      ['STAGE1_REJECTED', 'STAGE2_REJECTED', 'STAGE3_NOT_OK', 'LOCKED_NO_ACTION'].includes(r.overallStatus)
    ).length,
    lockedNoAction: records.filter((r) => r.overallStatus === 'LOCKED_NO_ACTION').length
  };

  res.json({
    port: PORT,
    driveWatchDir: DRIVE_WATCH_DIR,
    driveAccessible: fs.existsSync(DRIVE_WATCH_DIR),
    cloudBridgeConfigured: Boolean(getCloudSyncUrl()),
    fieldMonitorUrl: `${tunnel.getPublicBaseUrl()}/field`,
    excelFileName: EXCEL_REPORT_FILENAME,
    excelDrivePath: path.join(DRIVE_WATCH_DIR, EXCEL_REPORT_FILENAME),
    tunnel: tunnel.getStatus(),
    whatsapp: whatsapp.getStatus(),
    counts,
    logs: store.state.logs.slice(0, 35)
  });
});

app.post('/api/whatsapp/connect', async (req, res) => {
  const forceFresh = Boolean(req.body && req.body.forceFresh);
  await whatsapp.connect({ forceFresh });

  // Wait up to 4 seconds for QR code or connection if currently connecting
  const started = Date.now();
  while (
    whatsapp.status === 'connecting' &&
    !whatsapp.qrDataUrl &&
    Date.now() - started < 4000
  ) {
    await new Promise((r) => setTimeout(r, 250));
  }

  res.json({ ok: true, whatsapp: whatsapp.getStatus() });
});

app.post('/api/whatsapp/logout', async (req, res) => {
  await whatsapp.logout();
  res.json({ ok: true, whatsapp: whatsapp.getStatus() });
});

app.post('/api/whatsapp/test', async (req, res) => {
  const { phone, message } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'Phone number required' });
  const result = await whatsapp.sendMessageToPhone(
    phone,
    message || '✅ Test message from PTW WhatsApp Automation Studio.'
  );
  res.json(result);
});

app.post('/api/whatsapp/verify-contacts', async (req, res) => {
  try {
    const c = store.getContacts();
    const all = workflow.dedupeContacts(c.approvers, c.authorisers, c.validators);
    const results = await whatsapp.verifyContacts(all);
    const inactive = results.filter((r) => !r.exists);
    if (inactive.length > 0) {
      store.addLog(
        'warn',
        `WhatsApp number verification found ${inactive.length} inactive/invalid number(s): ${inactive.map((x) => `${x.name} (${x.phone})`).join(', ')}`
      );
    } else {
      store.addLog('success', `All ${results.length} unique WhatsApp numbers verified active.`);
    }
    res.json({ ok: true, results });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ========================
// CONTACTS MANAGEMENT
// ========================
app.get('/api/contacts', (req, res) => {
  res.json(store.getContacts());
});

app.put('/api/contacts', (req, res) => {
  const updated = store.updateContacts(req.body || {});
  store.addLog('info', 'Updated Approver/Authoriser/Validator contact lists.');
  res.json({ ok: true, contacts: updated });
});

// ========================
// PTW RECORDS & DRIVE OPS
// ========================
function summarizeAdminRecord(r) {
  return {
    id: r.id,
    ptwRefNumber: r.ptwRefNumber || r.id,
    ptwType: r.ptwType,
    country: r.country,
    siteId: r.siteId,
    siteName: r.siteName,
    supervisorName: r.supervisorName || '',
    supervisorPhone: r.supervisorPhone || '',
    fileName: r.fileName,
    overallStatus: r.overallStatus,
    lockedNoAction: r.lockedNoAction || null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    stage1Url: r.stage1?.token ? workflow.buildStageUrl(r.stage1.token) : null,
    stage2Url: r.stage2?.token ? workflow.buildStageUrl(r.stage2.token) : null,
    stage3Url: r.stage3?.token ? workflow.buildStageUrl(r.stage3.token) : null,
    stage1: {
      status: r.stage1?.status,
      decision: r.stage1?.decision,
      actorName: r.stage1?.actorName,
      actorRole: r.stage1?.actorRole,
      timestamp: r.stage1?.timestamp
    },
    stage2: {
      status: r.stage2?.status,
      decision: r.stage2?.decision,
      actorName: r.stage2?.actorName,
      actorRole: r.stage2?.actorRole,
      timestamp: r.stage2?.timestamp,
      photos: r.stage2?.photos ? new Array(r.stage2.photos.length) : []
    },
    stage3: {
      status: r.stage3?.status,
      decision: r.stage3?.decision,
      actorName: r.stage3?.actorName,
      actorRole: r.stage3?.actorRole,
      timestamp: r.stage3?.timestamp,
      photos: r.stage3?.photos ? new Array(r.stage3.photos.length) : []
    }
  };
}

function decorateRecord(r) {
  return {
    ...r,
    stage1Url: r.stage1?.token ? workflow.buildStageUrl(r.stage1.token) : null,
    stage2Url: r.stage2?.token ? workflow.buildStageUrl(r.stage2.token) : null,
    stage3Url: r.stage3?.token ? workflow.buildStageUrl(r.stage3.token) : null
  };
}

async function streamRecordPdf(rec, res, asDownload = false) {
  await workflow.ensureLocalAssets(rec);
  const filePath = fs.existsSync(rec.workingPdfPath) ? rec.workingPdfPath : rec.originalLocalPath;
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('PDF file missing');
  res.setHeader('Content-Type', 'application/pdf');
  const disp = asDownload ? 'attachment' : 'inline';
  res.setHeader('Content-Disposition', `${disp}; filename="${encodeURIComponent(rec.fileName)}"`);
  fs.createReadStream(filePath).pipe(res);
}

function sanitizeFieldRecord(r) {
  return {
    id: r.id,
    ptwRefNumber: r.ptwRefNumber || r.id,
    ptwType: r.ptwType,
    country: r.country,
    siteId: r.siteId,
    siteName: r.siteName,
    supervisorName: r.supervisorName || '',
    supervisorPhone: r.supervisorPhone || '',
    fileName: r.fileName,
    overallStatus: r.overallStatus,
    lockedNoAction: r.lockedNoAction || null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    canDownloadAuthorised: [
      'AUTHORISED_FOR_WORK',
      'PENDING_STAGE3',
      'FINAL_VALIDATED_OK',
      'PENDING_STAGE2'
    ].includes(r.overallStatus),
    stage1: {
      status: r.stage1?.status,
      decision: r.stage1?.decision,
      actorName: r.stage1?.actorName,
      actorRole: r.stage1?.actorRole,
      timestamp: r.stage1?.timestamp
    },
    stage2: {
      status: r.stage2?.status,
      decision: r.stage2?.decision,
      actorName: r.stage2?.actorName,
      actorRole: r.stage2?.actorRole,
      timestamp: r.stage2?.timestamp,
      photoCount: r.stage2?.photos?.length || 0
    },
    stage3: {
      status: r.stage3?.status,
      decision: r.stage3?.decision,
      actorName: r.stage3?.actorName,
      actorRole: r.stage3?.actorRole,
      timestamp: r.stage3?.timestamp,
      photoCount: r.stage3?.photos?.length || 0
    }
  };
}

app.get('/api/field/ptws', (req, res) => {
  workflow.lockExpiredPendingPtws(new Date(), { backgroundSync: true }).catch(() => {});
  res.json(store.getAllRecords().map(sanitizeFieldRecord));
});

app.get('/api/field/ptws/:id/pdf', async (req, res) => {
  const rec = store.getRecord(req.params.id);
  if (!rec) return res.status(404).send('PTW not found');
  const dl = req.query.download === '1';
  await streamRecordPdf(rec, res, dl);
});

app.get('/api/ptws', (req, res) => {
  workflow.lockExpiredPendingPtws(new Date(), { backgroundSync: true }).catch(() => {});
  res.json(store.getAllRecords().map(summarizeAdminRecord));
});

app.get('/api/sites/depths', (req, res) => {
  res.json({ ok: true, siteDepths: store.getSiteDepths() });
});

app.put('/api/sites/:siteId/depth', (req, res) => {
  try {
    const siteId = decodeURIComponent(req.params.siteId || '').trim();
    if (!siteId) return res.status(400).json({ ok: false, error: 'siteId is required' });
    const { excExcluded, foundationDepthM, taggedBy } = req.body || {};
    const entry = store.setSiteDepth(siteId, { excExcluded, foundationDepthM, taggedBy });
    store.addLog(
      'info',
      entry
        ? `Site ${siteId} tagged as Foundation Depth < 1.8m (Excavation PTW excluded from compliance).`
        : `Site ${siteId} Foundation Depth < 1.8m exclusion cleared (Excavation PTW required).`
    );
    setImmediate(() => {
      workflow.refreshExcel().catch(() => {});
    });
    res.json({ ok: true, siteId, depth: entry, siteDepths: store.getSiteDepths() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/api/ptws/:id/pdf', async (req, res) => {
  const rec = store.getRecord(req.params.id);
  if (!rec) return res.status(404).send('PTW not found');
  await streamRecordPdf(rec, res, false);
});

app.delete('/api/ptws/:id', async (req, res) => {
  try {
    const deleted = store.deleteRecord(req.params.id);
    if (!deleted) return res.status(404).json({ ok: false, error: 'PTW not found' });

    const localFilesRemoved = collectAndDeleteRecordFiles(deleted, req.params.id);
    markKnownFileDeleted(store, deleted);
    store.save();

    let driveDeleted = false;
    let driveMessage = '';
    if (deleted.driveFileId) {
      try {
        const dRes = await deleteCloudFile({
          driveFileId: deleted.driveFileId,
          fileName: deleted.fileName,
          siteId: deleted.siteId,
          country: deleted.country,
          kind: 'PTW'
        });
        driveDeleted = Boolean(dRes && dRes.ok && !dRes.skipped);
        driveMessage = dRes?.skipped
          ? 'Cloud Drive sync not configured'
          : driveDeleted
            ? 'Deleted from Google Drive'
            : (dRes?.error || 'Drive deletion not supported by bridge');
      } catch (err) {
        driveMessage = `Drive cleanup warning: ${err.message}`;
      }
    }

    await workflow.refreshExcel();
    store.addLog(
      'warn',
      `Admin permanently deleted PTW ${deleted.ptwRefNumber || deleted.id} (${deleted.siteId}). Local files removed: ${localFilesRemoved}.`
    );
    res.json({
      ok: true,
      kind: 'PTW',
      deletedId: req.params.id,
      localFilesRemoved,
      driveDeleted,
      driveMessage
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/ptws/reextract-refs', async (req, res) => {
  const updatedCount = await workflow.reextractBadRefs();
  res.json({ ok: true, updatedCount });
});

app.post('/api/ptws/deduplicate', async (req, res) => {
  const removedCount = await workflow.deduplicateExistingRecords();
  res.json({ ok: true, removedCount });
});

app.post('/api/ptws/:id/resend', async (req, res) => {
  const rec = store.getRecord(req.params.id);
  if (!rec) return res.status(404).json({ error: 'PTW not found' });

  if (workflow.isSameDayExpired(rec)) {
    await workflow.lockSingleRecord(rec);
  }
  if (rec.overallStatus === 'LOCKED_NO_ACTION') {
    return res.status(400).json({ error: 'PTW is Locked for No Action (unattended on raised date).' });
  }

  let stage = 0;
  if (rec.overallStatus === 'PENDING_STAGE1') stage = 1;
  else if (rec.overallStatus === 'PENDING_STAGE2') stage = 2;
  else if (['AUTHORISED_FOR_WORK', 'PENDING_STAGE3'].includes(rec.overallStatus)) stage = 3;

  if (!stage) {
    return res.status(400).json({ error: `PTW is already finished (${rec.overallStatus}).` });
  }

  const results = await workflow.dispatchStageNotifications(rec, stage);
  res.json({ ok: true, stage, results });
});

app.get('/api/drive/files', async (req, res) => {
  try {
    const files = await workflow.listDrivePtwFiles();
    res.json({ ok: true, count: files.length, files });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/drive/scan', async (req, res) => {
  const triggered = await workflow.scanForNewFiles();
  res.json({ ok: true, triggeredCount: triggered.length, triggered: triggered.map(decorateRecord) });
});

app.post('/api/drive/trigger', async (req, res) => {
  try {
    const { drivePath } = req.body || {};
    if (!drivePath || !fs.existsSync(drivePath)) {
      return res.status(400).json({ error: 'Drive PDF file does not exist.' });
    }
    const rec = await workflow.handleDetectedFile(drivePath, true);
    if (!rec) {
      return res.status(400).json({
        error: 'File is not recognized as Excavation, Height, or Electrical Work Permit PDF.'
      });
    }
    res.json({ ok: true, record: decorateRecord(rec) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/excel/download', async (req, res) => {
  await workflow.refreshExcel();
  const localExcel = path.join(DATA_DIR, EXCEL_REPORT_FILENAME);
  if (!fs.existsSync(localExcel)) return res.status(404).send('Excel report not generated yet');
  res.download(localExcel, EXCEL_REPORT_FILENAME);
});

app.post('/api/excel/refresh', async (req, res) => {
  const result = await workflow.refreshExcel();
  res.json({ ok: true, ...result });
});

// ========================
// 24x7 CLOUD DRIVE BRIDGE
// ========================
app.post('/api/cloud/drive-intake', async (req, res) => {
  try {
    const expectedSecret = getCloudSyncSecret();
    const suppliedSecret = String(req.body?.secret || req.headers['x-cloud-secret'] || '').trim();
    if (expectedSecret && suppliedSecret !== expectedSecret) {
      return res.status(401).json({ ok: false, error: 'Unauthorized cloud sync secret' });
    }

    const { driveFileId, fileName, country, siteId, siteName, pdfBase64 } = req.body || {};
    if (!fileName || !pdfBase64) {
      return res.status(400).json({ ok: false, error: 'fileName and pdfBase64 are required' });
    }

    const pdfBuffer = Buffer.from(pdfBase64, 'base64');
    if (classifyBoqFile(fileName)) {
      // Acknowledge immediately so Google Apps Script never hits its 60s UrlFetch timeout during OCR
      setImmediate(() => {
        boqManager
          .handleCloudBoqIntake({
            driveFileId,
            fileName,
            country,
            siteId,
            siteName,
            pdfBuffer
          })
          .catch((err) => {
            store.addLog('error', `Async BOQ intake failed for ${fileName}: ${err.message}`);
          });
      });
      return res.json({ ok: true, kind: 'BOQ', queued: true, fileName });
    }

    const result = await workflow.handleCloudIntake({
      driveFileId,
      fileName,
      country,
      siteId,
      siteName,
      pdfBuffer
    });
    res.json({
      ok: true,
      kind: 'PTW',
      ...result,
      record: result.record ? decorateRecord(result.record) : undefined
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ========================
// MOBILE STAGE PORTAL APIs
// ========================
app.get('/api/ptw/token/:token', async (req, res) => {
  const resolved = store.resolveToken(req.params.token);
  if (!resolved) {
    return res.status(404).json({ error: 'Invalid or expired PTW link.' });
  }

  const { stage, record } = resolved;
  if (workflow.isSameDayExpired(record)) {
    workflow.applyLockNoActionToRecord(record, new Date());
    setImmediate(() => {
      workflow.syncLockedPdf(record).then(() => workflow.refreshExcel()).catch(() => {});
    });
  }
  if (!record.supervisorPhone && !record.supervisorChecked) {
    setImmediate(() => {
      workflow.ensureSupervisorMetadata(record).catch(() => {});
    });
  }
  const contacts = store.getContacts();
  const stageContacts =
    stage === 1 ? contacts.approvers : stage === 2 ? contacts.authorisers : contacts.validators;

  const isStageActive =
    (stage === 1 && record.overallStatus === 'PENDING_STAGE1') ||
    (stage === 2 && record.overallStatus === 'PENDING_STAGE2') ||
    (stage === 3 && ['AUTHORISED_FOR_WORK', 'PENDING_STAGE3'].includes(record.overallStatus));

  const mapPhotoUrl = (photo, stg) => ({
    name: photo.originalName,
    url: `/api/media/${record.id}/stage${stg}/${path.basename(photo.localPath)}`
  });

  res.json({
    stage,
    isStageActive,
    stageContacts,
    record: {
      id: record.id,
      ptwRefNumber: record.ptwRefNumber || record.id,
      ptwType: record.ptwType,
      country: record.country,
      siteId: record.siteId,
      siteName: record.siteName,
      supervisorName: record.supervisorName || '',
      supervisorPhone: record.supervisorPhone || '',
      fileName: record.fileName,
      overallStatus: record.overallStatus,
      lockedNoAction: record.lockedNoAction || null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      stage1: {
        status: record.stage1?.status,
        decision: record.stage1?.decision,
        actorName: record.stage1?.actorName,
        actorRole: record.stage1?.actorRole,
        timestamp: record.stage1?.timestamp,
        remarks: record.stage1?.remarks
      },
      stage2: {
        status: record.stage2?.status,
        decision: record.stage2?.decision,
        actorName: record.stage2?.actorName,
        actorRole: record.stage2?.actorRole,
        timestamp: record.stage2?.timestamp,
        remarks: record.stage2?.remarks,
        photos: (record.stage2?.photos || []).map((p) => mapPhotoUrl(p, 2))
      },
      stage3: {
        status: record.stage3?.status,
        decision: record.stage3?.decision,
        actorName: record.stage3?.actorName,
        actorRole: record.stage3?.actorRole,
        timestamp: record.stage3?.timestamp,
        remarks: record.stage3?.remarks,
        photos: (record.stage3?.photos || []).map((p) => mapPhotoUrl(p, 3))
      }
    }
  });
});

app.get('/api/ptw/token/:token/pdf', async (req, res) => {
  const resolved = store.resolveToken(req.params.token);
  if (!resolved) return res.status(404).send('Invalid link');
  await streamRecordPdf(resolved.record, res, false);
});

app.post('/api/ptw/token/:token/submit', upload.array('photos', 2), async (req, res) => {
  try {
    const updated = await workflow.submitStage(req.params.token, req.body || {}, req.files || []);
    res.json({ ok: true, record: decorateRecord(updated) });
  } catch (err) {
    // Cleanup temp uploaded files on validation failure
    for (const f of req.files || []) {
      try {
        if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
      } catch {}
    }
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/api/media/:ptwId/:stageDir/:filename', async (req, res) => {
  const safePtw = path.basename(req.params.ptwId);
  const safeStage = path.basename(req.params.stageDir);
  const safeFile = path.basename(req.params.filename);
  const target = path.join(UPLOADS_DIR, safePtw, safeStage, safeFile);
  if (!fs.existsSync(target)) {
    const rec = store.getRecord(safePtw);
    if (rec) await workflow.ensureLocalAssets(rec);
  }
  if (!fs.existsSync(target)) return res.status(404).send('Image not found');
  res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
  res.sendFile(target);
});

// ========================
// BOQ CHECKSHEET APIs
// ========================
function summarizeBoqRecord(r, includeUrls = true) {
  return {
    id: r.id,
    boqType: r.boqType,
    boqStage: r.boqStage || (/(?:^|[^a-z])casting(?:[^a-z]|$)/i.test(`${r.boqType} ${r.fileName}`) ? 'Casting' : /(?:^|[^a-z])rfai(?:[^a-z]|$)/i.test(`${r.boqType} ${r.fileName}`) ? 'RFAI' : /(?:^|[^a-z])fat(?:[^a-z]|$)/i.test(`${r.boqType} ${r.fileName}`) ? 'FAT' : 'Grid'),
    boqRefNumber: r.boqRefNumber,
    country: r.country,
    siteId: r.siteId,
    siteName: r.siteName,
    buildPartner: r.buildPartner,
    gridPartner: r.gridPartner,
    fillingDate: r.fillingDate,
    qeName: r.qeName,
    qePhone: r.qePhone,
    deName: r.deName,
    dePhone: r.dePhone,
    bpRepName: r.bpRepName,
    bpRepPhone: r.bpRepPhone,
    fileName: r.fileName,
    overallStatus: r.overallStatus,
    totals: r.totals || {},
    emailStatus: r.emailStatus || null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    stage1Url: includeUrls && r.stage1?.token ? boqManager.buildBoqUrl(r.stage1.token) : null,
    stage2Url: includeUrls && r.stage2?.token ? boqManager.buildBoqUrl(r.stage2.token) : null,
    stage3Url: includeUrls && r.stage3?.token ? boqManager.buildBoqUrl(r.stage3.token) : null,
    stage1: {
      status: r.stage1?.status,
      decision: r.stage1?.decision,
      actorName: r.stage1?.actorName,
      timestamp: r.stage1?.timestamp,
      remarks: r.stage1?.remarks,
      waStatus: r.stage1?.waStatus || null
    },
    stage2: {
      status: r.stage2?.status,
      decision: r.stage2?.decision,
      actorName: r.stage2?.actorName,
      timestamp: r.stage2?.timestamp,
      remarks: r.stage2?.remarks,
      waStatus: r.stage2?.waStatus || null
    }
  };
}

app.get('/api/boq', (req, res) => {
  res.json(store.getAllBoqRecords().map((r) => summarizeBoqRecord(r, true)));
});

app.post('/api/boq/:id/re-notify', async (req, res) => {
  try {
    const rec = store.getBoqRecord(req.params.id);
    if (!rec) return res.status(404).json({ ok: false, error: 'BOQ not found' });
    const stage =
      rec.overallStatus === 'PENDING_QE' ? 1 :
      rec.overallStatus === 'PENDING_DE' ? 2 :
      rec.overallStatus === 'FINAL_APPROVED' ? 3 : 1;
    const result = await boqManager.dispatchBoqStageNotification(rec, stage);
    res.json({ ok: Boolean(result?.ok), stage, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/field/boq', (req, res) => {
  res.json(store.getAllBoqRecords().map((r) => summarizeBoqRecord(r, false)));
});

app.get('/api/boq/excel/download', async (req, res) => {
  await boqManager.refreshBoqExcel();
  const localExcel = path.join(DATA_DIR, BOQ_EXCEL_FILENAME);
  if (!fs.existsSync(localExcel)) return res.status(404).send('BOQ Excel report not generated yet');
  res.download(localExcel, BOQ_EXCEL_FILENAME);
});

app.get('/api/boq/:id/pdf', async (req, res) => {
  const rec = store.getBoqRecord(req.params.id);
  if (!rec) return res.status(404).send('BOQ not found');
  await boqManager.ensureLocalAssets(rec);
  const filePath = fs.existsSync(rec.workingPdfPath) ? rec.workingPdfPath : rec.originalLocalPath;
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('BOQ PDF missing');
  res.setHeader('Content-Type', 'application/pdf');
  const disp = req.query.download === '1' ? 'attachment' : 'inline';
  res.setHeader('Content-Disposition', `${disp}; filename="${encodeURIComponent(rec.fileName)}"`);
  fs.createReadStream(filePath).pipe(res);
});

app.get('/api/field/boq/:id/pdf', async (req, res) => {
  const rec = store.getBoqRecord(req.params.id);
  if (!rec) return res.status(404).send('BOQ not found');
  if (rec.overallStatus !== 'FINAL_APPROVED') {
    return res.status(403).send('Field users can only download Final Approved BOQ Checksheets.');
  }
  await boqManager.ensureLocalAssets(rec);
  const filePath = fs.existsSync(rec.workingPdfPath) ? rec.workingPdfPath : rec.originalLocalPath;
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('BOQ PDF missing');
  res.setHeader('Content-Type', 'application/pdf');
  const disp = req.query.download === '1' ? 'attachment' : 'inline';
  res.setHeader('Content-Disposition', `${disp}; filename="${encodeURIComponent('Approved_' + rec.fileName)}"`);
  fs.createReadStream(filePath).pipe(res);
});

app.post('/api/boq/:id/resend', async (req, res) => {
  const rec = store.getBoqRecord(req.params.id);
  if (!rec) return res.status(404).json({ ok: false, error: 'BOQ not found' });
  let stage = 0;
  if (rec.overallStatus === 'PENDING_QE') stage = 1;
  else if (rec.overallStatus === 'PENDING_DE') stage = 2;
  else if (rec.overallStatus === 'FINAL_APPROVED') stage = 3;
  if (!stage) return res.status(400).json({ ok: false, error: 'No active stage to resend' });
  const result = await boqManager.dispatchBoqStageNotification(rec, stage);
  res.json({ ok: true, stage, result });
});

app.post('/api/boq/:id/reextract', async (req, res) => {
  try {
    const rec = await boqManager.reextractPendingBoq(req.params.id);
    res.json({ ok: true, record: summarizeBoqRecord(rec, true) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete('/api/boq/:id', async (req, res) => {
  try {
    const deleted = store.deleteBoqRecord(req.params.id);
    if (!deleted) return res.status(404).json({ ok: false, error: 'BOQ not found' });

    const localFilesRemoved = collectAndDeleteRecordFiles(deleted, req.params.id);
    markKnownFileDeleted(store, deleted);
    store.save();

    let driveDeleted = false;
    let driveMessage = '';
    if (deleted.driveFileId) {
      try {
        const dRes = await deleteCloudFile({
          driveFileId: deleted.driveFileId,
          fileName: deleted.fileName,
          siteId: deleted.siteId,
          country: deleted.country,
          kind: 'BOQ'
        });
        driveDeleted = Boolean(dRes && dRes.ok && !dRes.skipped);
        driveMessage = dRes?.skipped
          ? 'Cloud Drive sync not configured'
          : driveDeleted
            ? 'Deleted from Google Drive'
            : (dRes?.error || 'Drive deletion not supported by bridge');
      } catch (err) {
        driveMessage = `Drive cleanup warning: ${err.message}`;
      }
    }

    await boqManager.refreshBoqExcel();
    store.addLog(
      'warn',
      `Admin permanently deleted BOQ ${deleted.boqRefNumber || deleted.id} (${deleted.siteId}). Local files removed: ${localFilesRemoved}.`
    );
    res.json({
      ok: true,
      kind: 'BOQ',
      deletedId: req.params.id,
      localFilesRemoved,
      driveDeleted,
      driveMessage
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/boq/token/:token', async (req, res) => {
  const resolved = store.resolveBoqToken(req.params.token);
  if (!resolved) return res.status(404).json({ error: 'Invalid or expired BOQ link.' });
  const { stage, record } = resolved;
  const isStageActive =
    (stage === 1 && record.overallStatus === 'PENDING_QE') ||
    (stage === 2 && record.overallStatus === 'PENDING_DE');
  res.json({
    stage,
    isStageActive,
    record: {
      id: record.id,
      boqRefNumber: record.boqRefNumber,
      siteId: record.siteId,
      siteName: record.siteName,
      country: record.country,
      buildPartner: record.buildPartner,
      gridPartner: record.gridPartner,
      qeName: record.qeName,
      qePhone: record.qePhone,
      deName: record.deName,
      dePhone: record.dePhone,
      bpRepName: record.bpRepName,
      bpRepPhone: record.bpRepPhone,
      fileName: record.fileName,
      overallStatus: record.overallStatus,
      totals: record.totals,
      items: record.items,
      stage1: record.stage1,
      stage2: record.stage2,
      createdAt: record.createdAt
    }
  });
});

app.get('/api/boq/token/:token/pdf', async (req, res) => {
  const resolved = store.resolveBoqToken(req.params.token);
  if (!resolved) return res.status(404).send('Invalid BOQ link');
  const rec = resolved.record;
  await boqManager.ensureLocalAssets(rec);
  const filePath = fs.existsSync(rec.workingPdfPath) ? rec.workingPdfPath : rec.originalLocalPath;
  if (!filePath || !fs.existsSync(filePath)) return res.status(404).send('BOQ PDF missing');
  res.setHeader('Content-Type', 'application/pdf');
  const disp = req.query.download === '1' ? 'attachment' : 'inline';
  res.setHeader('Content-Disposition', `${disp}; filename="${encodeURIComponent(rec.fileName)}"`);
  fs.createReadStream(filePath).pipe(res);
});

app.post('/api/boq/token/:token/submit', async (req, res) => {
  try {
    const updated = await boqManager.submitBoqStage(req.params.token, req.body || {});
    res.json({ ok: true, record: summarizeBoqRecord(updated, true) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ========================
// STARTUP
// ========================
const server = app.listen(PORT, async () => {
  console.log(`PTW WhatsApp Automation running on http://localhost:${PORT}`);
  if (
    String(process.env.AUTO_START_CLOUDFLARED || 'true') === 'true' &&
    !resolvedPublicUrl &&
    !process.env.RENDER
  ) {
    tunnel.start();
  }
  await store.restoreFromCloudIfEmpty();
  await workflow.start();
  await whatsapp.connect();
});

// Log main-thread event-loop stalls (>2s) to aid diagnostics without blocking /healthz
let lastBeat = Date.now();
setInterval(() => {
  const now = Date.now();
  const lag = now - lastBeat - 2000;
  lastBeat = now;
  if (lag > 2000) {
    console.warn(`[EventLoopLag] ${lag}ms stall detected at ${new Date(now).toISOString()}`);
  }
}, 2000).unref();

process.on('unhandledRejection', (err) => {
  console.error('Unhandled promise rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
});

process.on('SIGINT', () => {
  workflow.stop();
  tunnel.stop();
  server.close(() => process.exit(0));
});
