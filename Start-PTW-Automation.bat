@echo off
title PTW WhatsApp & Google Drive Automation
cd /d "%~dp0"
echo Starting PTW WhatsApp Automation Server on port 4290...
start "" "http://localhost:4290"
node server.js
pause
