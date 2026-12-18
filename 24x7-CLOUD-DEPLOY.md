# 24×7 Always-On Cloud Deployment Guide (When Your PC Is OFF)

Running the app locally on `http://localhost:4290` stops whenever your Windows PC sleeps or shuts down, because a cloud server cannot read `G:\My Drive\...` from a powered-off PC.

To run **24×7 even when your computer is completely OFF**, deploy this app to a cloud host (such as **Render** with persistent disk, **Railway**, or a **VPS**) and connect Google Drive directly via the included **Google Apps Script Bridge** ([GoogleAppsScript_PTW_Bridge.gs](cloud/GoogleAppsScript_PTW_Bridge.gs)).

---

## Step 1 — Deploy the Node App 24×7 (Render / Railway / Docker VPS)

### Option A: Render (with Persistent Disk)
1. Push `ptw-whatsapp-automation` to a **private** GitHub repository (important: do **not** commit `data/whatsapp-auth/` to a public repo).
2. In Render, click **New → Blueprint** and select your repo (uses `render.yaml` with a persistent `/opt/render/project/src/data` disk so WhatsApp login stays connected across restarts).
3. Set environment variables:
   - `PUBLIC_BASE_URL` = `https://your-service-name.onrender.com`
   - `AUTO_START_CLOUDFLARED` = `false`
   - `CLOUD_SYNC_SECRET` = a strong secret (matching the Apps Script)
   - `APPS_SCRIPT_DRIVE_SYNC_URL` = (paste from Step 2 below)

### Option B: Docker / Cloud VPS (Ubuntu)
```bash
docker build -t ptw-automation .
docker run -d --restart=always -p 4290:4290 \
  -v $(pwd)/data:/app/data \
  -e PUBLIC_BASE_URL=https://ptw.yourdomain.com \
  -e AUTO_START_CLOUDFLARED=false \
  -e APPS_SCRIPT_DRIVE_SYNC_URL=... \
  -e CLOUD_SYNC_SECRET=... \
  ptw-automation
```

---

## Step 2 — Enable 24×7 Google Drive Sync (Apps Script Bridge)

1. Open [script.google.com](https://script.google.com) under the Google account that owns `Civil Checksheet Submissions`.
2. Create a **New Project** and paste the contents of `cloud/GoogleAppsScript_PTW_Bridge.gs`.
3. Update `CLOUD_APP_URL` to your Render/Cloud URL and `CLOUD_SYNC_SECRET` to match.
4. Run **`baselineExistingPtwFiles()`** once in the Apps Script editor (so historical `UG-` PDFs are not sent).
5. Click **Deploy → New deployment → Web app**:
   - **Execute as:** Me
   - **Who has access:** Anyone
   - Copy the **Web app URL** and set it as `APPS_SCRIPT_DRIVE_SYNC_URL` on your cloud server.
6. Go to **Triggers → Add Trigger**:
   - Function: `scanNewUgPtwPdfs`
   - Event source: **Time-driven → Minutes timer → Every minute**

---

## Step 3 — Link WhatsApp Once on the Cloud URL

1. Open your cloud URL (`https://your-service-name.onrender.com`).
2. Scan the WhatsApp QR code once via **WhatsApp → Linked Devices**.
3. Your PC can now be turned completely **OFF** — Google Apps Script detects new `UG-` PTW PDFs 24×7, your cloud app sends WhatsApp links, embeds approvals/photos, overwrites the Drive PDF, and updates `PTW_Workflow_Summary_Report.xlsx` in Google Drive automatically.
