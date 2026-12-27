/**
 * Google Apps Script 24x7 Bridge for PTW WhatsApp Automation
 * -----------------------------------------------------------
 * Runs on Google's cloud servers even when your Windows PC is OFF.
 * Also persists PTW history, Excel data, PDFs, photos, and WhatsApp session
 * inside `_PTW_Automation_State` in Google Drive so Render Free restarts never
 * reset your data or log out WhatsApp.
 */

const CLOUD_APP_URL = 'https://ptw-whatsapp-automation.onrender.com'; // No trailing slash
const CLOUD_SYNC_SECRET = 'ptw-cloud-secret-2026';
const DRIVE_ROOT_FOLDER_NAME = 'Civil Checksheet Submissions';
const STATE_FOLDER_NAME = '_PTW_Automation_State';
const APPROVED_BOQ_FOLDER_NAME = 'Approved BOQ Checksheets';
const EXCEL_REPORT_FILENAME = 'PTW_Workflow_Summary_Report.xlsx';

function isEligibleUgBoqName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (!lower.endsWith('.pdf')) return false;
  if (!lower.startsWith('ug-')) return false;
  return (
    /(?:^|[^a-z])boq(?:[^a-z]|$)/.test(lower) ||
    lower.indexOf('grid boq') !== -1 ||
    lower.indexOf('grid_boq') !== -1
  );
}

function isEligibleUgPtwName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (!lower.endsWith('.pdf')) return false;
  if (!lower.startsWith('ug-')) return false; // ONLY UG- PTWs
  return (
    lower.includes('excavation, piling') ||
    lower.includes('excavation') ||
    lower.includes('below ground level work permit') ||
    lower.includes('height work permit') ||
    lower.includes('electrical work permit')
  );
}

function getRootFolder() {
  const folders = DriveApp.getFoldersByName(DRIVE_ROOT_FOLDER_NAME);
  if (!folders.hasNext()) {
    throw new Error('Drive folder not found: ' + DRIVE_ROOT_FOLDER_NAME);
  }
  return folders.next();
}

function getStateFolder() {
  const root = getRootFolder();
  const existing = root.getFoldersByName(STATE_FOLDER_NAME);
  if (existing.hasNext()) return existing.next();
  return root.createFolder(STATE_FOLDER_NAME);
}

function upsertTextFile(folder, fileName, content) {
  const files = folder.getFilesByName(fileName);
  if (files.hasNext()) {
    const f = files.next();
    f.setContent(content);
    while (files.hasNext()) files.next().setTrashed(true);
    return f.getId();
  }
  return folder.createFile(fileName, content, MimeType.PLAIN_TEXT).getId();
}

function readTextFile(folder, fileName) {
  const files = folder.getFilesByName(fileName);
  if (!files.hasNext()) return null;
  return files.next().getBlob().getDataAsString('UTF-8');
}

function upsertBinaryFile(folder, fileName, mimeType, bytes) {
  const existing = folder.getFilesByName(fileName);
  while (existing.hasNext()) {
    existing.next().setTrashed(true);
  }
  const blob = Utilities.newBlob(bytes, mimeType, fileName);
  return folder.createFile(blob).getId();
}

function getApprovedBoqFolder() {
  const root = getRootFolder();
  const existing = root.getFoldersByName(APPROVED_BOQ_FOLDER_NAME);
  if (existing.hasNext()) return existing.next();
  return root.createFolder(APPROVED_BOQ_FOLDER_NAME);
}

function collectUgPtwFiles(folder, countryHint, siteHint, out) {
  const files = folder.getFiles();
  while (files.hasNext()) {
    const file = files.next();
    const name = file.getName();
    if (isEligibleUgPtwName(name) || isEligibleUgBoqName(name)) {
      out.push({
        file: file,
        country: countryHint || 'Uganda',
        siteId: siteHint || name.split('_')[0]
      });
    }
  }
  const subs = folder.getFolders();
  while (subs.hasNext()) {
    const sub = subs.next();
    const subName = sub.getName();
    if (subName === STATE_FOLDER_NAME || subName === APPROVED_BOQ_FOLDER_NAME) continue;
    if (/^(zambia|nigeria|zm-|ng-)/i.test(subName)) continue;
    const nextCountry = /^uganda$/i.test(subName) ? 'Uganda' : countryHint;
    const nextSite = /^ug-/i.test(subName) ? subName : siteHint;
    collectUgPtwFiles(sub, nextCountry, nextSite, out);
  }
}

function getSeenMap() {
  const raw = PropertiesService.getScriptProperties().getProperty('SEEN_PTW_IDS') || '{}';
  try { return JSON.parse(raw); } catch (e) { return {}; }
}

function saveSeenMap(map) {
  PropertiesService.getScriptProperties().setProperty('SEEN_PTW_IDS', JSON.stringify(map));
}

function baselineExistingPtwFiles() {
  const root = getRootFolder();
  const list = [];
  collectUgPtwFiles(root, 'Uganda', '', list);
  const seen = getSeenMap();
  list.forEach(function (item) {
    seen[item.file.getId()] = item.file.getLastUpdated().getTime();
  });
  saveSeenMap(seen);
  Logger.log('Baselined ' + list.length + ' UG- PTW PDFs.');
}

function resetBoqSeenIds() {
  const root = getRootFolder();
  const list = [];
  collectUgPtwFiles(root, 'Uganda', '', list);
  const seen = getSeenMap();
  let cleared = 0;
  list.forEach(function (item) {
    const name = item.file.getName();
    if (isEligibleUgBoqName(name)) {
      const id = item.file.getId();
      if (seen[id]) {
        delete seen[id];
        cleared++;
      }
      Logger.log('BOQ in Drive: ' + name + ' | id=' + id + ' | updated=' + item.file.getLastUpdated().toISOString());
    }
  });
  saveSeenMap(seen);
  Logger.log('Cleared ' + cleared + ' BOQ seen entries.');
}

function scanNewUgPtwPdfs() {
  // Keep Render Free instance awake cleanly with ultra-light /healthz ping
  try {
    UrlFetchApp.fetch(CLOUD_APP_URL + '/healthz', { muteHttpExceptions: true });
  } catch (e) {}

  const root = getRootFolder();
  const list = [];
  collectUgPtwFiles(root, 'Uganda', '', list);
  const seen = getSeenMap();
  let sent = 0;
  let boqFound = 0;

  list.forEach(function (item) {
    const id = item.file.getId();
    const updatedAt = item.file.getLastUpdated().getTime();
    const isBoq = isEligibleUgBoqName(item.file.getName());
    if (isBoq) boqFound++;
    if (seen[id] && (!isBoq || seen[id] >= updatedAt)) return;

    const blob = item.file.getBlob();
    const payload = {
      secret: CLOUD_SYNC_SECRET,
      driveFileId: id,
      fileName: item.file.getName(),
      country: item.country,
      siteId: item.siteId,
      pdfBase64: Utilities.base64Encode(blob.getBytes())
    };

    const resp = UrlFetchApp.fetch(CLOUD_APP_URL + '/api/cloud/drive-intake', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    if (resp.getResponseCode() >= 200 && resp.getResponseCode() < 300) {
      seen[id] = updatedAt;
      sent++;
      Logger.log('Sent to Render: ' + item.file.getName() + ' -> ' + resp.getContentText());
    } else {
      Logger.log('Failed intake for ' + item.file.getName() + ': ' + resp.getContentText());
    }
  });

  if (sent > 0) saveSeenMap(seen);
  Logger.log('Scan done. Total eligible=' + list.length + ', BOQ=' + boqFound + ', sent=' + sent);
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    if (CLOUD_SYNC_SECRET && body.secret !== CLOUD_SYNC_SECRET) {
      return jsonOut({ ok: false, error: 'Unauthorized' });
    }

    if (body.action === 'overwrite_pdf' && body.fileId && body.base64) {
      const bytes = Utilities.base64Decode(body.base64);
      const oldFile = DriveApp.getFileById(body.fileId);
      const blob = Utilities.newBlob(bytes, 'application/pdf', oldFile.getName());
      const parents = oldFile.getParents();
      const parent = parents.hasNext() ? parents.next() : getRootFolder();

      const newFile = parent.createFile(blob);
      const seen = getSeenMap();
      seen[newFile.getId()] = Date.now();
      saveSeenMap(seen);
      oldFile.setTrashed(true);

      return jsonOut({ ok: true, newFileId: newFile.getId() });
    }

    if (body.action === 'upload_excel' && body.base64) {
      const root = getRootFolder();
      const bytes = Utilities.base64Decode(body.base64);
      const name = body.fileName || EXCEL_REPORT_FILENAME;
      const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      const fileId = upsertBinaryFile(root, name, mime, bytes);
      return jsonOut({ ok: true, fileId: fileId });
    }

    if (body.action === 'save_state') {
      const stateDir = getStateFolder();
      if (typeof body.dbJson === 'string') {
        upsertTextFile(stateDir, 'ptw-db.json', body.dbJson);
      }
      if (typeof body.waAuthJson === 'string') {
        upsertTextFile(stateDir, 'whatsapp-auth-bundle.json', body.waAuthJson);
      }
      return jsonOut({ ok: true });
    }

    if (body.action === 'load_state') {
      const stateDir = getStateFolder();
      return jsonOut({
        ok: true,
        dbJson: readTextFile(stateDir, 'ptw-db.json'),
        waAuthJson: readTextFile(stateDir, 'whatsapp-auth-bundle.json')
      });
    }

    if (body.action === 'save_asset' && body.assetKey && body.base64) {
      const stateDir = getStateFolder();
      const bytes = Utilities.base64Decode(body.base64);
      const fileId = upsertBinaryFile(
        stateDir,
        body.assetKey,
        body.mimeType || 'application/octet-stream',
        bytes
      );
      return jsonOut({ ok: true, fileId: fileId });
    }

    if (body.action === 'load_asset' && body.assetKey) {
      const stateDir = getStateFolder();
      const files = stateDir.getFilesByName(body.assetKey);
      if (!files.hasNext()) return jsonOut({ ok: false, error: 'Asset not found' });
      const b64 = Utilities.base64Encode(files.next().getBlob().getBytes());
      return jsonOut({ ok: true, base64: b64 });
    }

    if (body.action === 'save_approved_boq_and_email' && body.base64) {
      const boqFolder = getApprovedBoqFolder();
      const bytes = Utilities.base64Decode(body.base64);
      const fileName = body.fileName || ('Approved_BOQ_' + (body.siteId || 'Site') + '.pdf');
      const fileId = upsertBinaryFile(boqFolder, fileName, 'application/pdf', bytes);

      const recipients = Array.isArray(body.recipients) && body.recipients.length
        ? body.recipients
        : [
            'rajendra.singh1@industowers.com',
            'A-Allan.Lochaim@industowers.com',
            'Hamza.Yiga@industowers.com',
            'Afzal.A@industowers.com',
            'QESH.uganda@industowers.com'
          ];
      const blob = Utilities.newBlob(bytes, 'application/pdf', fileName);
      const amt = Number(body.finalApprovedTotal || 0).toLocaleString('en-US');
      const subject = 'Final Approved BOQ Checksheet - ' + (body.siteId || '') + ' ' + (body.siteName || '');
      const htmlBody =
        '<p>Dear Team,</p>' +
        '<p>The Grid BOQ Checksheet has been <strong>Final Approved after DE Validation</strong>.</p>' +
        '<ul>' +
        '<li><strong>BOQ Ref:</strong> ' + (body.boqRefNumber || '-') + '</li>' +
        '<li><strong>Site:</strong> ' + (body.siteId || '-') + ' - ' + (body.siteName || '-') + '</li>' +
        '<li><strong>Build Partner:</strong> ' + (body.buildPartner || '-') + '</li>' +
        '<li><strong>Final Approved Amount:</strong> UGX ' + amt + '</li>' +
        '</ul>' +
        '<p>The Final Approved BOQ PDF is attached and saved in Google Drive under <em>Civil Checksheet Submissions / ' + APPROVED_BOQ_FOLDER_NAME + '</em>.</p>' +
        '<p>Regards,<br/>IMAPP Africa (PTW+BOQ)</p>';

      MailApp.sendEmail({
        to: recipients.join(','),
        subject: subject,
        htmlBody: htmlBody,
        attachments: [blob]
      });

      return jsonOut({ ok: true, fileId: fileId, emailedTo: recipients.length });
    }

    return jsonOut({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return jsonOut({ ok: false, error: err.message });
  }
}
