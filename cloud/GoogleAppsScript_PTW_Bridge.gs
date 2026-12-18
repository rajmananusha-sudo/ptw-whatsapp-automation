/**
 * Google Apps Script 24x7 Bridge for PTW WhatsApp Automation
 * -----------------------------------------------------------
 * Runs on Google's cloud servers even when your Windows PC is OFF.
 *
 * Setup:
 * 1. Go to https://script.google.com -> New Project -> paste this entire file.
 * 2. Update CLOUD_APP_URL, CLOUD_SYNC_SECRET, and DRIVE_ROOT_FOLDER_NAME below.
 * 3. Run `baselineExistingPtwFiles()` ONCE (so old historical PDFs are not sent to WhatsApp).
 * 4. Click Deploy -> New deployment -> Web app (Execute as: Me, Who has access: Anyone).
 *    Copy the Web App URL into `.env` / Render env `APPS_SCRIPT_DRIVE_SYNC_URL`.
 * 5. Add a Time-driven Trigger for `scanNewUgPtwPdfs` -> Every 1 minute.
 */

const CLOUD_APP_URL = 'https://ptw-whatsapp-automation.onrender.com'; // No trailing slash
const CLOUD_SYNC_SECRET = 'ptw-cloud-secret-2026';
const DRIVE_ROOT_FOLDER_NAME = 'Civil Checksheet Submissions';
const EXCEL_REPORT_FILENAME = 'PTW_Workflow_Summary_Report.xlsx';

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

function collectUgPtwFiles(folder, countryHint, siteHint, out) {
  const files = folder.getFiles();
  while (files.hasNext()) {
    const file = files.next();
    const name = file.getName();
    if (isEligibleUgPtwName(name)) {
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
    // Skip Zambia/Nigeria folders completely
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

/**
 * Run ONCE before enabling the 1-minute trigger so existing PDFs are baselined.
 */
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

/**
 * Run every 1 minute via Apps Script Time-driven trigger.
 */
function scanNewUgPtwPdfs() {
  // Keep Render Free instance awake during 1-minute trigger
  try {
    UrlFetchApp.fetch(CLOUD_APP_URL + '/api/status', { muteHttpExceptions: true });
  } catch (e) {}

  const root = getRootFolder();
  const list = [];
  collectUgPtwFiles(root, 'Uganda', '', list);
  const seen = getSeenMap();
  let sent = 0;

  list.forEach(function (item) {
    const id = item.file.getId();
    if (seen[id]) return;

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
      seen[id] = Date.now();
      sent++;
    } else {
      Logger.log('Failed intake for ' + item.file.getName() + ': ' + resp.getContentText());
    }
  });

  if (sent > 0) saveSeenMap(seen);
}

/**
 * Web App endpoint called by the 24x7 Cloud App to overwrite Drive PDFs and update the Excel file.
 */
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    if (CLOUD_SYNC_SECRET && body.secret !== CLOUD_SYNC_SECRET) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'Unauthorized' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (body.action === 'overwrite_pdf' && body.fileId && body.base64) {
      const bytes = Utilities.base64Decode(body.base64);
      const oldFile = DriveApp.getFileById(body.fileId);
      const blob = Utilities.newBlob(bytes, 'application/pdf', oldFile.getName());
      const parents = oldFile.getParents();
      const parent = parents.hasNext() ? parents.next() : getRootFolder();

      // Create updated file & trash old copy (and record new fileId in seen map)
      const newFile = parent.createFile(blob);
      const seen = getSeenMap();
      seen[newFile.getId()] = Date.now();
      saveSeenMap(seen);
      oldFile.setTrashed(true);

      return ContentService.createTextOutput(JSON.stringify({ ok: true, newFileId: newFile.getId() }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (body.action === 'upload_excel' && body.base64) {
      const root = getRootFolder();
      const bytes = Utilities.base64Decode(body.base64);
      const name = body.fileName || EXCEL_REPORT_FILENAME;
      const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      const blob = Utilities.newBlob(bytes, mime, name);

      const existing = root.getFilesByName(name);
      while (existing.hasNext()) {
        existing.next().setTrashed(true);
      }
      const created = root.createFile(blob);
      return ContentService.createTextOutput(JSON.stringify({ ok: true, fileId: created.getId() }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'Unknown action' }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: err.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
