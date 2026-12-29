const fs = require('fs');

function getCloudSyncUrl() {
  return String(process.env.APPS_SCRIPT_DRIVE_SYNC_URL || '').trim();
}

function getCloudSyncSecret() {
  return String(process.env.CLOUD_SYNC_SECRET || '').trim();
}

async function postToAppsScript(payload) {
  const url = getCloudSyncUrl();
  if (!url) return { skipped: true };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: getCloudSyncSecret(),
      ...payload
    })
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok || data?.ok === false) {
    throw new Error(data?.error || `Apps Script HTTP ${res.status}`);
  }
  return data;
}

async function pushCloudPdfOverwrite({ driveFileId, fileName, siteId, country, pdfBytes }) {
  if (!getCloudSyncUrl() || !driveFileId) return { skipped: true };
  return postToAppsScript({
    action: 'overwrite_pdf',
    fileId: driveFileId,
    fileName,
    siteId,
    country,
    base64: Buffer.from(pdfBytes).toString('base64')
  });
}

async function pushCloudExcel({ fileName, localExcelPath }) {
  if (!getCloudSyncUrl() || !localExcelPath || !fs.existsSync(localExcelPath)) {
    return { skipped: true };
  }
  const bytes = fs.readFileSync(localExcelPath);
  return postToAppsScript({
    action: 'upload_excel',
    fileName,
    base64: bytes.toString('base64')
  });
}

async function saveCloudState({ dbJson, waAuthJson }) {
  if (!getCloudSyncUrl()) return { skipped: true };
  return postToAppsScript({
    action: 'save_state',
    ...(typeof dbJson === 'string' ? { dbJson } : {}),
    ...(typeof waAuthJson === 'string' ? { waAuthJson } : {})
  });
}

async function loadCloudState() {
  if (!getCloudSyncUrl()) return { skipped: true };
  return postToAppsScript({ action: 'load_state' });
}

async function saveCloudAsset({ assetKey, localPath, mimeType }) {
  if (!getCloudSyncUrl() || !assetKey || !localPath || !fs.existsSync(localPath)) {
    return { skipped: true };
  }
  const bytes = fs.readFileSync(localPath);
  return postToAppsScript({
    action: 'save_asset',
    assetKey,
    mimeType: mimeType || 'application/octet-stream',
    base64: bytes.toString('base64')
  });
}

async function loadCloudAssetToFile(assetKey, destPath) {
  if (!getCloudSyncUrl() || !assetKey) return false;
  try {
    const res = await postToAppsScript({ action: 'load_asset', assetKey });
    if (res && res.ok && res.base64) {
      fs.writeFileSync(destPath, Buffer.from(res.base64, 'base64'));
      return true;
    }
  } catch {}
  return false;
}

async function pushCloudApprovedBoqAndEmail({
  fileName,
  siteId,
  siteName,
  boqRefNumber,
  buildPartner,
  finalApprovedTotal,
  recipients,
  pdfBytes
}) {
  if (!getCloudSyncUrl() || !pdfBytes) return { skipped: true };
  return postToAppsScript({
    action: 'save_approved_boq_and_email',
    fileName,
    siteId,
    siteName,
    boqRefNumber,
    buildPartner,
    finalApprovedTotal,
    recipients,
    base64: Buffer.from(pdfBytes).toString('base64')
  });
}

async function deleteCloudFile({ driveFileId, fileName, siteId, country, kind }) {
  if (!getCloudSyncUrl() || !driveFileId) return { skipped: true };
  return postToAppsScript({
    action: 'delete_file',
    fileId: driveFileId,
    fileName,
    siteId,
    country,
    kind
  });
}

module.exports = {
  getCloudSyncUrl,
  getCloudSyncSecret,
  pushCloudPdfOverwrite,
  pushCloudExcel,
  saveCloudState,
  loadCloudState,
  saveCloudAsset,
  loadCloudAssetToFile,
  pushCloudApprovedBoqAndEmail,
  deleteCloudFile
};
