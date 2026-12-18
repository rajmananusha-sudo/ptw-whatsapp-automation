const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DEFAULT_ROLES } = require('./config');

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
    logs: []        // recent activity logs
  };
}

class Store {
  constructor() {
    this.state = this.load();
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
          logs: Array.isArray(parsed.logs) ? parsed.logs : []
        };
      }
    } catch (err) {
      console.error('Failed to load DB, starting fresh:', err.message);
    }
    return defaultState();
  }

  save() {
    const tmp = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, DB_FILE);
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
    if (this.state.logs.length > 500) {
      this.state.logs = this.state.logs.slice(0, 500);
    }
    this.save();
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
}

module.exports = {
  Store,
  DATA_DIR,
  ORIGINALS_DIR,
  WORKING_DIR,
  UPLOADS_DIR,
  AUTH_DIR
};
