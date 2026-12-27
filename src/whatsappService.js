const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const QRCode = require('qrcode');
const pino = require('pino');
const { normalizePhone } = require('./config');
const { AUTH_DIR } = require('./store');
const { saveCloudState, getCloudSyncUrl } = require('./cloudDriveSync');

class WhatsAppService extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.sock = null;
    this.status = 'disconnected'; // disconnected | connecting | qr_ready | connected | error
    this.qrString = null;
    this.qrDataUrl = null;
    this.user = null;
    this.lastError = null;
    this.reconnectTimer = null;
    this.intentionalDisconnect = false;
    this.sentMessageCache = new Map();
    this.authSyncTimer = null;
    this.lastAuthBundleHash = '';

    // Watchdog: auto-reconnect every 45s if dropped unexpectedly while auth exists
    this.watchdogTimer = setInterval(() => {
      if (
        !this.intentionalDisconnect &&
        (this.status === 'disconnected' || this.status === 'error') &&
        fs.existsSync(path.join(AUTH_DIR, 'creds.json'))
      ) {
        this.connect().catch(() => {});
      }
    }, 45000);
  }

  scheduleAuthBackup(clear = false, delayMs = 10 * 60 * 1000) {
    if (!getCloudSyncUrl()) return;
    if (clear) {
      clearTimeout(this.authSyncTimer);
      this.authSyncTimer = null;
      this.lastAuthBundleHash = '';
      saveCloudState({ waAuthJson: '' }).catch(() => {});
      return;
    }
    if (this.authSyncTimer) return;
    this.authSyncTimer = setTimeout(async () => {
      this.authSyncTimer = null;
      try {
        const credsPath = path.join(AUTH_DIR, 'creds.json');
        if (!fs.existsSync(credsPath)) return;
        const files = (await fs.promises.readdir(AUTH_DIR)).filter((f) => f.endsWith('.json'));
        const bundle = {};
        for (const f of files) {
          bundle[f] = await fs.promises.readFile(path.join(AUTH_DIR, f), 'utf8');
        }
        const raw = JSON.stringify(bundle);
        const h = crypto.createHash('sha256').update(raw).digest('hex');
        if (h === this.lastAuthBundleHash) return;
        this.lastAuthBundleHash = h;
        await saveCloudState({ waAuthJson: raw }).catch(() => {});
      } catch {}
    }, delayMs);
    if (this.authSyncTimer.unref) this.authSyncTimer.unref();
  }

  getStatus() {
    return {
      status: this.status,
      qrDataUrl: this.qrDataUrl,
      user: this.user,
      lastError: this.lastError
    };
  }

  async connect({ forceFresh = false } = {}) {
    if (!forceFresh && this.status === 'connected') {
      return { alreadyConnected: true, status: this.getStatus() };
    }
    if (!forceFresh && this.status === 'qr_ready' && this.qrDataUrl) {
      return { qrReady: true, status: this.getStatus() };
    }
    if (!forceFresh && this.status === 'connecting') {
      return { connecting: true, status: this.getStatus() };
    }

    if (forceFresh && this.sock) {
      this.intentionalDisconnect = true;
      clearTimeout(this.reconnectTimer);
      try {
        this.sock.end(undefined);
      } catch {}
      this.sock = null;
    }

    this.intentionalDisconnect = false;
    this.status = 'connecting';
    this.lastError = null;
    this.qrString = null;
    this.qrDataUrl = null;
    this.emit('status', this.getStatus());

    try {
      const baileys = await import('@whiskeysockets/baileys');
      const makeWASocket = baileys.makeWASocket || baileys.default;
      const {
        useMultiFileAuthState,
        DisconnectReason,
        fetchLatestBaileysVersion,
        makeCacheableSignalKeyStore,
        Browsers
      } = baileys;

      const logger = pino({ level: 'silent' });
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      let version;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        version = undefined;
      }

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        logger,
        printQRInTerminal: false,
        browser: Browsers.windows('Chrome'),
        syncFullHistory: false,
        markOnlineOnConnect: false,
        keepAliveIntervalMs: 25000,
        connectTimeoutMs: 25000,
        getMessage: async (key) => {
          return this.sentMessageCache.get(key?.id)?.message || undefined;
        }
      });

      this.sock = sock;

      sock.ev.on('creds.update', async () => {
        await saveCreds();
        if (this.status === 'connected') this.scheduleAuthBackup(false);
      });

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.qrString = qr;
          this.status = 'qr_ready';
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
          } catch {
            this.qrDataUrl = null;
          }
          this.emit('status', this.getStatus());
          this.store.addLog('info', 'WhatsApp QR code ready for scanning in Admin Dashboard.');
        }

        if (connection === 'open') {
          this.status = 'connected';
          this.qrString = null;
          this.qrDataUrl = null;
          this.lastError = null;
          this.user = sock.user || null;
          this.emit('status', this.getStatus());
          this.store.addLog('success', `WhatsApp connected as ${this.user?.id || 'device'}.`);
          this.scheduleAuthBackup(false, 10000);
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          this.user = null;
          this.qrDataUrl = null;

          if (loggedOut) {
            this.status = 'disconnected';
            this.lastError = 'WhatsApp session logged out. Please scan QR again.';
            try {
              fs.rmSync(AUTH_DIR, { recursive: true, force: true });
              fs.mkdirSync(AUTH_DIR, { recursive: true });
            } catch {}
            this.scheduleAuthBackup(true);
            this.store.addLog('warn', 'WhatsApp logged out; cleared auth session.');
          } else if (!this.intentionalDisconnect) {
            this.status = 'disconnected';
            this.lastError = lastDisconnect?.error?.message || `Connection closed (${statusCode || 'unknown'})`;
            this.emit('status', this.getStatus());
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
              this.connect();
            }, 4000);
          } else {
            this.status = 'disconnected';
          }
          this.emit('status', this.getStatus());
        }
      });
    } catch (err) {
      this.status = 'error';
      this.lastError = err.message;
      this.emit('status', this.getStatus());
      this.store.addLog('error', `WhatsApp init failed: ${err.message}`);
    }
  }

  async logout() {
    this.intentionalDisconnect = true;
    clearTimeout(this.reconnectTimer);
    try {
      if (this.sock) await this.sock.logout();
    } catch {}
    this.sock = null;
    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.user = null;
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    } catch {}
    this.scheduleAuthBackup(true);
    this.emit('status', this.getStatus());
  }

  async _withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      if (timer.unref) timer.unref();
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async _waitConnected(maxWaitMs = 10000) {
    if (this.status === 'connected' && this.sock) return true;
    if ((this.status === 'disconnected' || this.status === 'error') && fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
      this.connect().catch(() => {});
    }
    const start = Date.now();
    while (this.status !== 'connected' && Date.now() - start < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 400));
    }
    return this.status === 'connected' && Boolean(this.sock);
  }

  async sendMessageToPhone(phone, text, pdfAttachmentPath = null, pdfFileName = null) {
    const connected = await this._waitConnected(10000);
    if (!connected) {
      this.store.addLog('error', `WhatsApp send skipped for ${phone}: WhatsApp not connected (${this.status})`);
      return { ok: false, phone, error: 'WhatsApp not connected' };
    }
    const digits = normalizePhone(phone);
    if (!digits) {
      return { ok: false, phone, error: 'Invalid phone number' };
    }

    let jid = `${digits}@s.whatsapp.net`;
    try {
      const lookupList = await this._withTimeout(this.sock.onWhatsApp(digits), 10000, 'onWhatsApp');
      const lookup = Array.isArray(lookupList) ? lookupList[0] : null;
      if (lookup && lookup.exists === false) {
        const msg = `WhatsApp pre-check failed for +${digits}: number is not registered on WhatsApp.`;
        this.store.addLog('warn', msg);
        return { ok: false, phone: digits, error: 'Number not registered on WhatsApp' };
      }
      if (lookup?.jid) {
        jid = lookup.jid;
      }
    } catch (lookupErr) {
      this.store.addLog('warn', `WhatsApp onWhatsApp lookup warning for +${digits}: ${lookupErr.message}`);
    }

    const cacheSent = (sent) => {
      if (sent?.key?.id && sent?.message) {
        this.sentMessageCache.set(sent.key.id, sent);
        if (this.sentMessageCache.size > 200) {
          const oldest = this.sentMessageCache.keys().next().value;
          this.sentMessageCache.delete(oldest);
        }
      }
    };

    const trySendOnce = async () => {
      const sentText = await this._withTimeout(this.sock.sendMessage(jid, { text }), 15000, 'sendMessage');
      cacheSent(sentText);
      if (pdfAttachmentPath && fs.existsSync(pdfAttachmentPath)) {
        const fileBuffer = fs.readFileSync(pdfAttachmentPath);
        const sentDoc = await this._withTimeout(
          this.sock.sendMessage(jid, {
            document: fileBuffer,
            mimetype: 'application/pdf',
            fileName: pdfFileName || path.basename(pdfAttachmentPath)
          }),
          20000,
          'sendDocument'
        );
        cacheSent(sentDoc);
      }
      return sentText;
    };

    try {
      const sentText = await trySendOnce();
      return { ok: true, phone: digits, jid, messageId: sentText?.key?.id || null };
    } catch (err) {
      const detail = err?.output?.payload?.message || err?.data || err?.message || String(err);
      this.store.addLog('warn', `WhatsApp first send attempt failed for +${digits} (${detail}); reconnecting & retrying...`);
      try {
        if (this.sock) {
          try { this.sock.end(undefined); } catch {}
          this.sock = null;
        }
        this.status = 'disconnected';
        const reconnected = await this._waitConnected(12000);
        if (!reconnected) throw new Error('Reconnect timed out');
        const sentRetry = await trySendOnce();
        return { ok: true, phone: digits, jid, messageId: sentRetry?.key?.id || null };
      } catch (retryErr) {
        const retryDetail = retryErr?.output?.payload?.message || retryErr?.data || retryErr?.message || String(retryErr);
        this.store.addLog('error', `WhatsApp send failed for +${digits} after retry: ${retryDetail}`);
        return { ok: false, phone: digits, error: String(retryDetail) };
      }
    }
  }

  async verifyContacts(contacts) {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('WhatsApp is not connected.');
    }
    const results = [];
    for (const person of contacts) {
      const digits = normalizePhone(person.phone);
      if (!digits) {
        results.push({ ...person, digits: '', exists: false, error: 'Invalid phone number' });
        continue;
      }
      try {
        const lookupList = await this.sock.onWhatsApp(digits);
        const lookup = Array.isArray(lookupList) ? lookupList[0] : null;
        const exists = Boolean(lookup && lookup.exists !== false);
        results.push({
          ...person,
          digits,
          exists,
          jid: lookup?.jid || null,
          error: exists ? null : 'Not registered on WhatsApp'
        });
      } catch (err) {
        results.push({ ...person, digits, exists: false, error: err.message });
      }
    }
    return results;
  }

  async broadcastToContacts(contacts, text, pdfAttachmentPath = null, pdfFileName = null) {
    const results = [];
    for (const person of contacts) {
      if (normalizePhone(person.phone).length < 8) continue;
      const res = await this.sendMessageToPhone(person.phone, text, pdfAttachmentPath, pdfFileName);
      results.push({
        name: person.name,
        role: person.role,
        phone: person.phone,
        ...res
      });
      await new Promise((r) => setTimeout(r, 700));
    }
    return results;
  }
}

module.exports = { WhatsAppService };
