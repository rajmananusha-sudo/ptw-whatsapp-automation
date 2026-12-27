const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ORIGINALS_DIR, WORKING_DIR } = require('./store');
const { parseSiteMetadata } = require('./config');
const {
  BOQ_EMAIL_RECIPIENTS,
  APPROVED_BOQ_FOLDER_NAME,
  BOQ_EXCEL_FILENAME,
  extractBoqStage,
  classifyBoqFile,
  normalizeUgandaPhone,
  recalculateBoqTotals
} = require('./boqCatalog');
const { extractBoqMetadataAndItems } = require('./boqPdfExtractor');
const { rebuildBoqPdfWithApproval } = require('./boqPdfEngine');
const { generateBoqExcelReport } = require('./boqExcelEngine');
const {
  getCloudSyncUrl,
  saveCloudAsset,
  loadCloudAssetToFile,
  pushCloudApprovedBoqAndEmail,
  pushCloudExcel
} = require('./cloudDriveSync');

function fmtUgx(n) {
  return Math.round(Number(n || 0)).toLocaleString('en-US');
}

class BoqManager {
  constructor({ store, whatsapp, tunnel, watchDir, excelFileName = BOQ_EXCEL_FILENAME }) {
    this.store = store;
    this.whatsapp = whatsapp;
    this.tunnel = tunnel;
    this.watchDir = watchDir;
    this.excelFileName = excelFileName;
    this.excelQueue = Promise.resolve();
    this.intakeQueue = Promise.resolve();
    this.processingFiles = new Set();
  }

  buildBoqUrl(token) {
    return `${this.tunnel.getPublicBaseUrl()}/boq/${token}`;
  }

  async ensureLocalAssets(rec) {
    if (!rec) return;
    if (rec.originalLocalPath && !fs.existsSync(rec.originalLocalPath) && rec.originalCloudAsset) {
      fs.mkdirSync(path.dirname(rec.originalLocalPath), { recursive: true });
      await loadCloudAssetToFile(rec.originalCloudAsset, rec.originalLocalPath);
    }
    if (rec.workingPdfPath && !fs.existsSync(rec.workingPdfPath)) {
      fs.mkdirSync(path.dirname(rec.workingPdfPath), { recursive: true });
      if (rec.workingCloudAsset) {
        const ok = await loadCloudAssetToFile(rec.workingCloudAsset, rec.workingPdfPath);
        if (ok) return;
      }
      if (rec.originalLocalPath && fs.existsSync(rec.originalLocalPath)) {
        fs.copyFileSync(rec.originalLocalPath, rec.workingPdfPath);
      }
    }
  }

  async handleDetectedBoqFile(filePath, forceTrigger = false, extraMeta = {}) {
    const boqType = classifyBoqFile(filePath);
    if (!boqType) return null;

    const norm = path.resolve(filePath);
    if (this.processingFiles.has(norm)) return null;
    this.processingFiles.add(norm);

    try {
      const existingByPath = this.store
        .getAllBoqRecords()
        .find((r) => r.drivePath && path.resolve(r.drivePath) === norm);
      if (existingByPath && !forceTrigger) {
        return existingByPath;
      }

      const meta = parseSiteMetadata(filePath, this.watchDir);
      if (extraMeta.country) meta.country = extraMeta.country;
      if (extraMeta.siteId) meta.siteId = extraMeta.siteId;
      if (extraMeta.siteName) meta.siteName = extraMeta.siteName;

      const extracted = await extractBoqMetadataAndItems(
        filePath,
        meta,
        this.store.getContacts()
      );

      // Duplicate check by boqRefNumber + fileName
      const dup = this.store.getAllBoqRecords().find(
        (r) =>
          (extracted.boqRefNumber && r.boqRefNumber === extracted.boqRefNumber) ||
          (r.fileName === meta.fileName && r.siteId === extracted.siteId)
      );
      if (dup && !forceTrigger) {
        return dup;
      }

      const boqId = `BOQ-${Date.now().toString(36).toUpperCase()}-${crypto
        .randomBytes(2)
        .toString('hex')
        .toUpperCase()}`;
      const boqOrigDir = path.join(ORIGINALS_DIR, 'boq');
      const boqWorkDir = path.join(WORKING_DIR, 'boq');
      fs.mkdirSync(boqOrigDir, { recursive: true });
      fs.mkdirSync(boqWorkDir, { recursive: true });

      const originalLocalPath = path.join(boqOrigDir, `${boqId}_${meta.fileName}`);
      const workingPdfPath = path.join(boqWorkDir, `${boqId}_${meta.fileName}`);
      fs.copyFileSync(filePath, originalLocalPath);
      fs.copyFileSync(filePath, workingPdfPath);

      const originalCloudAsset = `boq-orig-${boqId}.pdf`;
      const workingCloudAsset = `boq-work-${boqId}.pdf`;
      if (getCloudSyncUrl()) {
        saveCloudAsset({
          assetKey: originalCloudAsset,
          localPath: originalLocalPath,
          mimeType: 'application/pdf'
        }).catch(() => {});
      }

      const stage1Token = this.store.createBoqToken(boqId, 1);

      const record = {
        id: boqId,
        boqType,
        boqStage: extractBoqStage(`${boqType} ${meta.fileName}`),
        boqRefNumber: extracted.boqRefNumber,
        country: meta.country || 'Uganda',
        siteId: extracted.siteId || meta.siteId,
        siteName: extracted.siteName || meta.siteName,
        buildPartner: extracted.buildPartner || '',
        gridPartner: extracted.gridPartner || '',
        fillingDate: extracted.fillingDate || '',
        qeName: extracted.qeName || '',
        qePhone: extracted.qePhone || '',
        deName: extracted.deName || '',
        dePhone: extracted.dePhone || '',
        bpRepName: extracted.bpRepName || '',
        bpRepPhone: extracted.bpRepPhone || '',
        bpSignatureDataUrl: extracted.bpSignatureDataUrl || null,
        fileName: meta.fileName,
        drivePath: norm,
        driveFileId: extraMeta.driveFileId || null,
        originalLocalPath,
        workingPdfPath,
        originalCloudAsset,
        workingCloudAsset,
        items: extracted.items,
        totals: extracted.totals,
        overallStatus: 'PENDING_QE',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        stage1: {
          token: stage1Token,
          status: 'PENDING',
          actorName: extracted.qeName || null,
          actorPhone: extracted.qePhone || null,
          decision: null,
          remarks: '',
          timestamp: null
        },
        stage2: {
          token: null,
          status: 'LOCKED',
          actorName: extracted.deName || null,
          actorPhone: extracted.dePhone || null,
          decision: null,
          remarks: '',
          timestamp: null
        },
        stage3: {
          token: null,
          status: 'LOCKED',
          recipientName: extracted.bpRepName || extracted.buildPartner || 'Build Partner Rep',
          recipientPhone: extracted.bpRepPhone || null,
          sentAt: null
        },
        emailStatus: null
      };

      this.store.saveBoqRecord(record);
      this.store.addLog(
        'info',
        `New Grid BOQ ${record.id} (${record.siteId}) detected. Submitted UGX ${fmtUgx(record.totals.submittedTotal)}. Routing Stage 1 to QE (${record.qePhone || 'No Phone'}).`
      );

      await this.dispatchBoqStageNotification(record, 1);
      await this.refreshBoqExcel();
      return record;
    } finally {
      this.processingFiles.delete(norm);
    }
  }

  handleCloudBoqIntake(payload) {
    // Serialize cloud BOQ OCR intake so concurrent uploads never OOM a 512MB Render container
    const run = this.intakeQueue.then(() => this._processCloudBoqIntake(payload));
    this.intakeQueue = run.catch(() => {});
    return run;
  }

  async _processCloudBoqIntake({ driveFileId, fileName, country, siteId, siteName, pdfBuffer }) {
    const cloudDir = path.join(ORIGINALS_DIR, '_cloud_boq_intake');
    fs.mkdirSync(cloudDir, { recursive: true });
    const safeName = path.basename(fileName);
    const intakePath = path.join(cloudDir, safeName);
    fs.writeFileSync(intakePath, pdfBuffer);

    const existing = this.store.getAllBoqRecords().find(
      (r) => (driveFileId && r.driveFileId === driveFileId) || r.fileName === safeName
    );
    if (existing) {
      // If previous attempt had no QE phone (e.g. blank fields), allow re-intake to replace & route
      if (existing.overallStatus === 'PENDING_QE' && !existing.qePhone) {
        delete this.store.state.boqRecords[existing.id];
        if (existing.stage1?.token) delete this.store.state.boqTokens[existing.stage1.token];
        this.store.save();
      } else {
        return { ok: true, skipped: true, reason: 'Duplicate BOQ checksheet', record: existing };
      }
    }

    const rec = await this.handleDetectedBoqFile(intakePath, true, {
      driveFileId,
      country: country || 'Uganda',
      siteId,
      siteName
    });
    return { ok: true, created: Boolean(rec), record: rec };
  }

  async reextractPendingBoq(boqId) {
    const rec = this.store.getBoqRecord(boqId);
    if (!rec) throw new Error('BOQ not found');
    await this.ensureLocalAssets(rec);
    const srcPath =
      rec.originalLocalPath && fs.existsSync(rec.originalLocalPath)
        ? rec.originalLocalPath
        : rec.workingPdfPath;
    if (!srcPath || !fs.existsSync(srcPath)) throw new Error('Original BOQ PDF missing');

    const extracted = await extractBoqMetadataAndItems(
      srcPath,
      { country: rec.country, siteId: rec.siteId, siteName: rec.siteName, fileName: rec.fileName },
      this.store.getContacts()
    );
    rec.bpRepName = extracted.bpRepName || rec.bpRepName;
    rec.bpRepPhone = extracted.bpRepPhone || rec.bpRepPhone;
    if (extracted.bpSignatureDataUrl) rec.bpSignatureDataUrl = extracted.bpSignatureDataUrl;
    rec.qeName = extracted.qeName || rec.qeName;
    rec.qePhone = extracted.qePhone || rec.qePhone;
    rec.deName = extracted.deName || rec.deName;
    rec.dePhone = extracted.dePhone || rec.dePhone;
    rec.items = extracted.items;
    rec.totals = extracted.totals;
    if (rec.stage3) {
      rec.stage3.recipientName = rec.bpRepName || rec.buildPartner || rec.stage3.recipientName;
      rec.stage3.recipientPhone = rec.bpRepPhone || rec.stage3.recipientPhone;
    }
    this.store.saveBoqRecord(rec);
    await this.refreshBoqExcel();
    return rec;
  }

  async dispatchBoqStageNotification(record, stage) {
    let phone = '';
    let msg = '';
    let stageObj = null;

    if (stage === 1) {
      phone = normalizeUgandaPhone(record.qePhone);
      stageObj = record.stage1;
      if (!phone) {
        this.store.addLog('warn', `BOQ ${record.id} (${record.siteId}): Missing valid +256 QE Mobile Number.`);
        return { ok: false, error: 'Missing QE +256 mobile number' };
      }
      const url = this.buildBoqUrl(record.stage1.token);
      const waLink = `https://wa.me/${phone.replace(/[^\d]/g, '')}`;
      msg = [
        `*IMAPP Africa (PTW+BOQ) — Stage 1: QE Validation*`,
        `Site: *${record.siteId}* (${record.siteName})`,
        `Partner: ${record.buildPartner || '-'} | Ref: ${record.boqRefNumber}`,
        `Submitted Amount: *UGX ${fmtUgx(record.totals?.submittedTotal)}*`,
        ``,
        `Dear ${record.qeName || 'QE'}, please validate BOQ quantities & remarks:`,
        url,
        ``,
        `📱 *Quick Contact:* ${waLink}`
      ].join('\n');
    } else if (stage === 2) {
      phone = normalizeUgandaPhone(record.dePhone);
      stageObj = record.stage2;
      if (!phone) {
        this.store.addLog('warn', `BOQ ${record.id} (${record.siteId}): Missing valid +256 DE Mobile Number.`);
        return { ok: false, error: 'Missing DE +256 mobile number' };
      }
      const url = this.buildBoqUrl(record.stage2.token);
      const waLink = `https://wa.me/${phone.replace(/[^\d]/g, '')}`;
      msg = [
        `*IMAPP Africa (PTW+BOQ) — Stage 2: DE Final Validation*`,
        `Site: *${record.siteId}* (${record.siteName})`,
        `Partner: ${record.buildPartner || '-'} | Ref: ${record.boqRefNumber}`,
        `QE Validated Amount: *UGX ${fmtUgx(record.totals?.qeTotal)}*`,
        ``,
        `Dear ${record.deName || 'DE'}, QE has validated. Please review & finalise quantities:`,
        url,
        ``,
        `📱 *Quick Contact:* ${waLink}`
      ].join('\n');
    } else if (stage === 3) {
      phone = normalizeUgandaPhone(record.bpRepPhone);
      stageObj = record.stage3;
      if (!phone) {
        this.store.addLog('warn', `BOQ ${record.id} (${record.siteId}): Approved, but missing BP Representative +256 mobile number.`);
        return { ok: false, error: 'Missing BP Rep +256 mobile number' };
      }
      const url = this.buildBoqUrl(record.stage3.token);
      msg = [
        `*IMAPP Africa (PTW+BOQ) — Final Approved BOQ*`,
        `Site: *${record.siteId}* (${record.siteName})`,
        `Partner: ${record.buildPartner || '-'} | Ref: ${record.boqRefNumber}`,
        `Final Approved Amount: *UGX ${fmtUgx(record.totals?.finalApprovedTotal)}*`,
        ``,
        `Your BOQ Checksheet is Final Approved by DE. View & download Final Approved BOQ:`,
        url
      ].join('\n');
    } else {
      return { ok: false, error: 'Unknown stage' };
    }

    const res = await this.whatsapp.sendMessageToPhone(phone, msg);
    if (stageObj) {
      stageObj.waStatus = res?.ok ? 'SENT' : `FAILED: ${res?.error || 'unknown'}`;
      stageObj.waSentAt = new Date().toISOString();
      this.store.saveBoqRecord(record);
    }
    if (res?.ok) {
      this.store.addLog('success', `BOQ ${record.id} Stage ${stage} WhatsApp sent to ${phone}.`);
    } else {
      this.store.addLog('error', `BOQ ${record.id} Stage ${stage} WhatsApp FAILED for ${phone}: ${res?.error || 'unknown'}`);
    }
    return res;
  }

  async submitBoqStage(token, payload = {}) {
    const resolved = this.store.resolveBoqToken(token);
    if (!resolved) throw new Error('Invalid or expired BOQ link.');
    const { stage, record } = resolved;

    if (stage === 1 && record.overallStatus !== 'PENDING_QE') {
      throw new Error(`Stage 1 (QE) is already completed (${record.overallStatus}).`);
    }
    if (stage === 2 && record.overallStatus !== 'PENDING_DE') {
      throw new Error(`Stage 2 (DE) is not active (${record.overallStatus}).`);
    }
    if (stage === 3) {
      throw new Error('This BOQ is Final Approved and read-only.');
    }

    const edits = Array.isArray(payload.items) ? payload.items : [];
    const editMap = new Map();
    for (const e of edits) {
      if (e && e.itemCode) editMap.set(String(e.itemCode), e);
    }

    const actorName = String(payload.actorName || '').trim() || (stage === 1 ? record.qeName : record.deName) || (stage === 1 ? 'QE' : 'DE');
    const actorPhone = normalizeUgandaPhone(payload.actorPhone || (stage === 1 ? record.qePhone : record.dePhone));
    const overallRemarks = String(payload.remarks || '').trim();

    // Validate item-level edits & mandatory comment on any quantity increase
    for (const it of record.items) {
      const edit = editMap.get(it.itemCode);
      if (!edit) continue;

      if (it.autoLabour) {
        // Labour 18% cannot be manually edited
        continue;
      }

      const prevQty = stage === 1 ? Number(it.submittedQty || 0) : Number(it.qeQty ?? it.submittedQty ?? 0);
      const rawNewQty = edit.qty !== undefined ? Number(edit.qty) : prevQty;
      if (!Number.isFinite(rawNewQty) || rawNewQty < 0) {
        throw new Error(`Invalid quantity for ${it.itemCode} (${it.description}).`);
      }

      const itemRemark = String(edit.remark || '').trim();
      if (rawNewQty > prevQty && !itemRemark) {
        throw new Error(
          `Mandatory comment required when increasing quantity for ${it.itemCode} (${it.description}): ${prevQty} -> ${rawNewQty}.`
        );
      }

      if (stage === 1) {
        it.qeQty = rawNewQty;
        it.deQty = rawNewQty;
        it.qeRemark = itemRemark;
      } else {
        it.deQty = rawNewQty;
        it.deRemark = itemRemark;
      }
    }

    const recalc = recalculateBoqTotals(record.items);
    record.items = recalc.items;
    record.totals = recalc.totals;

    const nowIso = new Date().toISOString();
    const rawSig = String(payload.signatureDataUrl || payload.signature || '').trim();
    const signatureDataUrl = /^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/i.test(rawSig)
      ? rawSig
      : null;

    if (stage === 1) {
      record.stage1 = {
        ...record.stage1,
        status: 'COMPLETED',
        decision: 'QE_VALIDATED',
        actorName,
        actorPhone: actorPhone || record.qePhone,
        remarks: overallRemarks,
        signatureDataUrl: signatureDataUrl || record.stage1?.signatureDataUrl || null,
        timestamp: nowIso
      };
      const stage2Token = this.store.createBoqToken(record.id, 2);
      record.stage2 = {
        ...record.stage2,
        token: stage2Token,
        status: 'PENDING',
        actorName: record.deName || null,
        actorPhone: record.dePhone || null
      };
      record.overallStatus = 'PENDING_DE';
      this.store.saveBoqRecord(record);
      this.store.addLog(
        'info',
        `BOQ ${record.id} (${record.siteId}) QE Validated (UGX ${fmtUgx(record.totals.qeTotal)}). Routing Stage 2 to DE (${record.dePhone || 'No Phone'}).`
      );
      await this.dispatchBoqStageNotification(record, 2);
      await this.refreshBoqExcel();
      return record;
    }

    // Stage 2 (DE Final Validation)
    record.stage2 = {
      ...record.stage2,
      status: 'COMPLETED',
      decision: 'FINAL_APPROVED',
      actorName,
      actorPhone: actorPhone || record.dePhone,
      remarks: overallRemarks,
      signatureDataUrl: signatureDataUrl || record.stage2?.signatureDataUrl || null,
      timestamp: nowIso
    };

    const stage3Token = this.store.createBoqToken(record.id, 3);
    record.stage3 = {
      ...record.stage3,
      token: stage3Token,
      status: 'SENT',
      sentAt: nowIso
    };
    record.overallStatus = 'FINAL_APPROVED';

    await this.ensureLocalAssets(record);
    if (!record.bpSignatureDataUrl && record.originalLocalPath && fs.existsSync(record.originalLocalPath)) {
      try {
        const ext = await extractBoqMetadataAndItems(
          record.originalLocalPath,
          { country: record.country, siteId: record.siteId, siteName: record.siteName, fileName: record.fileName },
          this.store.getContacts()
        );
        if (ext.bpSignatureDataUrl) record.bpSignatureDataUrl = ext.bpSignatureDataUrl;
      } catch {}
    }
    const pdfBytes = await rebuildBoqPdfWithApproval(record);

    if (getCloudSyncUrl()) {
      saveCloudAsset({
        assetKey: record.workingCloudAsset,
        localPath: record.workingPdfPath,
        mimeType: 'application/pdf'
      }).catch(() => {});
    }

    const approvedFileName = `Approved_BOQ_${record.siteId}_${record.fileName}`;
    if (this.watchDir && fs.existsSync(this.watchDir)) {
      try {
        const localBoqDir = path.join(this.watchDir, APPROVED_BOQ_FOLDER_NAME);
        fs.mkdirSync(localBoqDir, { recursive: true });
        fs.writeFileSync(path.join(localBoqDir, approvedFileName), pdfBytes);
      } catch (err) {
        this.store.addLog('warn', `Local Approved BOQ Drive copy warning: ${err.message}`);
      }
    }

    // Save to Drive Approved BOQ Checksheets & Email 5 recipients via Cloud Apps Script Bridge
    try {
      const emailRes = await pushCloudApprovedBoqAndEmail({
        fileName: approvedFileName,
        siteId: record.siteId,
        siteName: record.siteName,
        boqRefNumber: record.boqRefNumber,
        buildPartner: record.buildPartner,
        finalApprovedTotal: record.totals.finalApprovedTotal,
        recipients: BOQ_EMAIL_RECIPIENTS,
        pdfBytes
      });
      record.emailStatus = emailRes?.skipped ? 'CLOUD_BRIDGE_NOT_CONFIGURED' : 'SENT';
    } catch (err) {
      record.emailStatus = `ERROR: ${err.message}`;
      this.store.addLog('warn', `BOQ ${record.id} email/Drive delivery warning: ${err.message}`);
    }

    this.store.saveBoqRecord(record);
    this.store.addLog(
      'success',
      `BOQ ${record.id} (${record.siteId}) FINAL APPROVED by DE! Final Amount: UGX ${fmtUgx(record.totals.finalApprovedTotal)}.`
    );

    await this.dispatchBoqStageNotification(record, 3);
    await this.refreshBoqExcel();
    return record;
  }

  refreshBoqExcel() {
    this.excelQueue = this.excelQueue
      .then(async () => {
        const records = this.store.getAllBoqRecords();
        const res = await generateBoqExcelReport(records, this.watchDir, this.excelFileName);
        if (getCloudSyncUrl() && res.localOut) {
          pushCloudExcel({ fileName: this.excelFileName, localExcelPath: res.localOut }).catch(() => {});
        }
        return res;
      })
      .catch((err) => {
        this.store.addLog('error', `BOQ Excel generation failed: ${err.message}`);
      });
    return this.excelQueue;
  }
}

module.exports = {
  BoqManager
};
