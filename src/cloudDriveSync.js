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

module.exports = {
  getCloudSyncUrl,
  getCloudSyncSecret,
  pushCloudPdfOverwrite,
  pushCloudExcel
};
