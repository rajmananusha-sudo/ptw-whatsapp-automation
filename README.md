---
title: Indus Africa PTW
emoji: 🛡️
colorFrom: blue
colorTo: green
sdk: docker
app_port: 7860
pinned: false
---

# PTW WhatsApp & Google Drive Automation

Connects **Civil Checksheet Studio** Google Drive PDF outputs (`G:\My Drive\Civil Checksheet Submissions`) with a **3-Stage WhatsApp Approval, Authorisation & Audit Validation** workflow — without modifying Civil Checksheet Studio itself.

## Tracked PTW Checksheets
- **Excavation PTW**: `Excavation, Piling & Other Below Ground Level Work Permit`
- **Height PTW**: `Height Work Permit (For Group Working Only)`
- **Electrical PTW**: `Electrical Work Permit`

## 3-Stage Workflow
1. **Stage 1 — PTW Approver** (`Afzal Abdulla (NBH) +256 752600170`, `Hamza (DH) +256 757939986`)
   - Receives WhatsApp notification + mobile link to view the PDF and tap **Approve** or **Reject**.
   - Embeds Approver name, role, decision, and timestamp into the PDF and overwrites the Drive PDF.
2. **Stage 2 — PTW Authoriser** (`Allan`, `Kassim`, `Andrew`, `Roggers` — DE)
   - Triggered automatically when Stage 1 is Approved.
   - Receives WhatsApp notification + link to view the updated PDF, attach/capture **2 verification photos**, and submit **Approve for Work** / **Reject for Work**.
   - Embeds Authoriser decision, timestamp, and both photos into the PDF and overwrites the Drive PDF.
3. **Stage 3 — PTW Validator / Auditor** (`Afzal Abdulla`, `Hamza`, `Rajendra`, `Godwin`, `Saibal`, `Prashat`)
   - Triggered automatically when Stage 2 is Approved for Work.
   - Receives a **separate validation link** to capture **2 audit images** and select the **OK / Not OK** tab to proceed with work.
   - Embeds final Validation decision, timestamp, and both audit photos into the final PDF and overwrites the original Drive PDF.

## Excel Flow & Summary Report
- Automatically generates and updates `PTW_Workflow_Summary_Report.xlsx` inside `G:\My Drive\Civil Checksheet Submissions` with 3 sheets:
  1. `Executive Summary`
  2. `PTW Flow Tracker`
  3. `Stage Audit Log`

## Quick Start
1. Double-click `Start-PTW-Automation.bat` (or run `node server.js`).
2. Dashboard opens at `http://localhost:4290`.
3. Scan the WhatsApp QR code shown on the dashboard using **WhatsApp → Linked Devices**.
4. Cloudflare Tunnel automatically generates a public `https://....trycloudflare.com` URL so all WhatsApp links work on any mobile phone.
