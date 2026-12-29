const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_ROLES } = require('./config');
const { saveCloudState, loadCloudState, getCloudSyncUrl } = require('./cloudDriveSync');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const ORIGINALS_DIR = path.join(DATA_DIR, 'originals');
const WORKING_DIR = path.join(DATA_DIR, 'working');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const AUTH_DIR = path.join(DATA_DIR, 'whatsapp-auth');
const DB_FILE = path.join(DATA_DIR, 'ptw-db.json');

for (const dir of [DATA_DIR, ORIGINALS_DIR, WORKING_DIR, UPLOADS_DIR, AUTH_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function defaultState() {
  return {
    initializedAt: new Date().toISOString(),
    baselineCompleted: false,
    contacts: JSON.parse(JSON.stringify(DEFAULT_ROLES)),
    knownFiles: {}, // normalizedDrivePath -> { hash, size, lastSeenAt, status: 'baselined' | 'tracked' }
    records: {},    // ptwId -> PTW workflow record
    tokens: {},     // stageToken -> { ptwId, stage: 1|2|3, createdAt }
    boqRecords: {}, // boqId -> BOQ workflow record
    boqTokens: {},  // boqToken -> { boqId, stage: 1|2|3, createdAt }
    logs: [],       // recent activity logs
    siteDepths: {}  // siteId -> { foundationDepthM: number | null, taggedBy: string, taggedAt: string }
  };
}

class Store {
  constructor() {
    this.state = this.load();
    this.cloudSaveTimer = null;
    this.diskSaveTimer = null;
    this.pendingJson = null;
    this.lastCloudDbHash = '';
  }

  async restoreFromCloudIfEmpty() {
    if (!getCloudSyncUrl()) return { restored: false };
    const hasRecords = Object.keys(this.state.records || {}).length > 0;
    const hasCreds = fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
    if (hasRecords && hasCreds) return { restored: false };

    try {
      const cloud = await loadCloudState();
      let restoredDb = false;
      let restoredAuth = false;

      if (!hasRecords && cloud && cloud.dbJson) {
        const parsed = JSON.parse(cloud.dbJson);
        if (parsed && parsed.records) {
          fs.writeFileSync(DB_FILE, JSON.stringify(parsed, null, 2), 'utf8');
          this.state = this.load();
          restoredDb = true;
        }
      }

      if (!hasCreds && cloud && cloud.waAuthJson) {
        const bundle = JSON.parse(cloud.waAuthJson);
        if (bundle && typeof bundle === 'object' && bundle['creds.json']) {
          fs.mkdirSync(AUTH_DIR, { recursive: true });
          for (const [fname, content] of Object.entries(bundle)) {
            const safe = path.basename(fname);
            if (!safe.endsWith('.json')) continue;
            fs.writeFileSync(path.join(AUTH_DIR, safe), String(content), 'utf8');
          }
          restoredAuth = true;
        }
      }

      if (restoredDb || restoredAuth) {
        this.addLog(
          'success',
          `Restored cloud state from Google Drive (records: ${restoredDb}, whatsappAuth: ${restoredAuth}).`
        );
      }
      return { restoredDb, restoredAuth };
    } catch (err) {
      console.warn('Cloud state restore warning:', err.message);
      return { restored: false, error: err.message };
    }
  }

  load() {
    try {
      if (fs.existsSync(DB_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        const def = defaultState();
        return {
          ...def,
          ...parsed,
          contacts: {
            approvers: parsed.contacts?.approvers || def.contacts.approvers,
            authorisers: parsed.contacts?.authorisers || def.contacts.authorisers,
            validators: parsed.contacts?.validators || def.contacts.validators
          },
          knownFiles: parsed.knownFiles || {},
          records: parsed.records || {},
          tokens: parsed.tokens || {},
          boqRecords: parsed.boqRecords || {},
          boqTokens: parsed.boqTokens || {},
          logs: Array.isArray(parsed.logs) ? parsed.logs : [],
          siteDepths: parsed.siteDepths || {}
        };
      }
    } catch (err) {
      console.error('Failed to load DB, starting fresh:', err.message);
    }
    return defaultState();
  }

  scheduleCloudSync(jsonSnapshot) {
    if (!getCloudSyncUrl()) return;
    clearTimeout(this.cloudSaveTimer);
    this.cloudSaveTimer = setTimeout(() => {
      try {
        const dbJson = jsonSnapshot || JSON.stringify(this.state);
        const h = crypto.createHash('sha256').update(dbJson).digest('hex');
        if (h === this.lastCloudDbHash) return;
        this.lastCloudDbHash = h;
        saveCloudState({ dbJson }).catch(() => {});
      } catch {}
    }, 8000);
    if (this.cloudSaveTimer.unref) this.cloudSaveTimer.unref();
  }

  save({ deferDisk = false, syncCloud = true } = {}) {
    const json = JSON.stringify(this.state);
    if (deferDisk) {
      this.pendingJson = json;
      if (!this.diskSaveTimer) {
        this.diskSaveTimer = setTimeout(async () => {
          this.diskSaveTimer = null;
          const payload = this.pendingJson;
          this.pendingJson = null;
          if (!payload) return;
          try {
            const tmp = `${DB_FILE}.tmp`;
            await fs.promises.writeFile(tmp, payload, 'utf8');
            await fs.promises.rename(tmp, DB_FILE);
          } catch {}
        }, 1200);
        if (this.diskSaveTimer.unref) this.diskSaveTimer.unref();
      }
      if (syncCloud) this.scheduleCloudSync(json);
      return;
    }

    if (this.diskSaveTimer) {
      clearTimeout(this.diskSaveTimer);
      this.diskSaveTimer = null;
      this.pendingJson = null;
    }
    const tmp = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, DB_FILE);
    if (syncCloud) this.scheduleCloudSync(json);
  }

  addLog(level, message, meta = {}) {
    const entry = {
      id: crypto.randomUUID(),
      time: new Date().toISOString(),
      level,
      message,
      meta
    };
    this.state.logs.unshift(entry);
    if (this.state.logs.length > 200) {
      this.state.logs = this.state.logs.slice(0, 200);
    }
    this.save({ deferDisk: true, syncCloud: false });
    return entry;
  }

  getContacts() {
    return this.state.contacts;
  }

  updateContacts(contacts) {
    const cleanList = (arr) =>
      arr.filter((c) => c && (String(c.name || '').trim() || String(c.phone || '').replace(/[^\d]/g, '').length >= 8));
    this.state.contacts = {
      approvers: Array.isArray(contacts.approvers) ? cleanList(contacts.approvers) : this.state.contacts.approvers,
      authorisers: Array.isArray(contacts.authorisers) ? cleanList(contacts.authorisers) : this.state.contacts.authorisers,
      validators: Array.isArray(contacts.validators) ? cleanList(contacts.validators) : this.state.contacts.validators
    };
    this.save();
    return this.state.contacts;
  }

  createToken(ptwId, stage) {
    const token = crypto.randomBytes(12).toString('hex');
    this.state.tokens[token] = {
      ptwId,
      stage,
      createdAt: new Date().toISOString()
    };
    this.save();
    return token;
  }

  resolveToken(token) {
    const info = this.state.tokens[token];
    if (!info) return null;
    const record = this.state.records[info.ptwId];
    if (!record) return null;
    return { token, stage: info.stage, record };
  }

  getAllRecords() {
    return Object.values(this.state.records).sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
    );
  }

  getRecord(ptwId) {
    return this.state.records[ptwId] || null;
  }

  saveRecord(record) {
    record.updatedAt = new Date().toISOString();
    this.state.records[record.id] = record;
    this.save();
    return record;
  }

  deleteRecord(ptwId) {
    const rec = this.state.records[ptwId];
    if (!rec) return null;
    delete this.state.records[ptwId];
    if (this.state.tokens) {
      for (const [tok, info] of Object.entries(this.state.tokens)) {
        if (info && info.ptwId === ptwId) delete this.state.tokens[tok];
      }
    }
    this.save();
    return rec;
  }

  // ---- BOQ Checksheet Store Methods ----

  createBoqToken(boqId, stage) {
    const token = crypto.randomBytes(12).toString('hex');
    if (!this.state.boqTokens) this.state.boqTokens = {};
    this.state.boqTokens[token] = {
      boqId,
      stage,
      createdAt: new Date().toISOString()
    };
    this.save();
    return token;
  }

  resolveBoqToken(token) {
    const info = (this.state.boqTokens || {})[token];
    if (!info) return null;
    const record = (this.state.boqRecords || {})[info.boqId];
    if (!record) return null;
    return { token, stage: info.stage, record };
  }

  getAllBoqRecords() {
    return Object.values(this.state.boqRecords || {}).sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
    );
  }

  getBoqRecord(boqId) {
    return (this.state.boqRecords || {})[boqId] || null;
  }

  saveBoqRecord(record) {
    record.updatedAt = new Date().toISOString();
    if (!this.state.boqRecords) this.state.boqRecords = {};
    this.state.boqRecords[record.id] = record;
    this.save();
    return record;
  }

  deleteBoqRecord(boqId) {
    const rec = (this.state.boqRecords || {})[boqId];
    if (!rec) return null;
    delete this.state.boqRecords[boqId];
    if (this.state.boqTokens) {
      for (const [tok, info] of Object.entries(this.state.boqTokens)) {
        if (info && info.boqId === boqId) delete this.state.boqTokens[tok];
      }
    }
    this.save();
    return rec;
  }

  // ---- Foundation Depth Tagging ----

  getSiteDepths() {
    return this.state.siteDepths || {};
  }

  /**
   * Tag or untag a site's foundation depth (< 1.8m excludes Excavation PTW from compliance).
   */
  setSiteDepth(siteId, { excExcluded, foundationDepthM = null, taggedBy = 'Admin' } = {}) {
    const cleanId = String(siteId || '').trim();
    if (!cleanId) throw new Error('siteId is required');
    if (!this.state.siteDepths) this.state.siteDepths = {};

    const depthVal =
      foundationDepthM !== null && foundationDepthM !== undefined && foundationDepthM !== ''
        ? Number(foundationDepthM)
        : null;
    const isExcluded = Boolean(
      excExcluded === true || (depthVal !== null && Number.isFinite(depthVal) && depthVal < 1.8)
    );

    if (!isExcluded) {
      delete this.state.siteDepths[cleanId];
      this.save();
      return null;
    }

    this.state.siteDepths[cleanId] = {
      excExcluded: true,
      foundationDepthM: Number.isFinite(depthVal) ? depthVal : null,
      taggedBy: String(taggedBy || 'Admin').trim(),
      taggedAt: new Date().toISOString()
    };
    this.save();
    return this.state.siteDepths[cleanId];
  }

  /**
   * Get the foundation depth tag for a site.
   */
  getSiteFoundationDepth(siteId) {
    return (this.state.siteDepths || {})[siteId];
  }

  /**
   * Check if foundation depth is tagged and < 1.8m (meaning excavation PTW not required).
   */
  isExcavationExcludedByDepth(siteId) {
    const depthInfo = this.getSiteFoundationDepth(siteId);
    if (!depthInfo) return false;
    return Boolean(
      depthInfo.excExcluded === true ||
      (depthInfo.foundationDepthM !== null && depthInfo.foundationDepthM !== undefined && depthInfo.foundationDepthM < 1.8)
    );
  }
}

module.exports = {
  Store,
  DATA_DIR,
  ORIGINALS_DIR,
  WORKING_DIR,
  UPLOADS_DIR,
  AUTH_DIR
};