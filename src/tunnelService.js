const { spawn } = require('child_process');
const EventEmitter = require('events');

class TunnelService extends EventEmitter {
  constructor(port, manualBaseUrl = '') {
    super();
    this.port = port;
    this.manualBaseUrl = (manualBaseUrl || '').trim().replace(/\/+$/, '');
    this.tunnelUrl = this.manualBaseUrl || '';
    this.process = null;
    this.status = this.manualBaseUrl ? 'manual' : 'stopped';
    this.lastError = null;
  }

  getPublicBaseUrl() {
    if (this.manualBaseUrl) return this.manualBaseUrl;
    if (this.tunnelUrl) return this.tunnelUrl;
    return `http://localhost:${this.port}`;
  }

  start() {
    if (this.manualBaseUrl) {
      this.status = 'manual';
      return;
    }
    if (this.process) return;

    this.status = 'starting';
    this.lastError = null;

    const proc = spawn(
      'cloudflared',
      ['tunnel', '--url', `http://localhost:${this.port}`, '--no-autoupdate'],
      { windowsHide: true }
    );
    this.process = proc;

    const handleOutput = (chunk) => {
      const text = chunk.toString('utf8');
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && match[0]) {
        if (this.tunnelUrl !== match[0]) {
          this.tunnelUrl = match[0];
          this.status = 'connected';
          this.emit('url', this.tunnelUrl);
        }
      }
    };

    proc.stdout.on('data', handleOutput);
    proc.stderr.on('data', handleOutput);

    proc.on('error', (err) => {
      this.status = 'error';
      this.lastError = err.message;
      this.process = null;
    });

    proc.on('exit', (code) => {
      this.process = null;
      if (this.status !== 'stopped') {
        this.status = 'disconnected';
        if (code !== 0) {
          this.lastError = `cloudflared exited with code ${code}`;
        }
        setTimeout(() => {
          if (this.status === 'disconnected' && !this.manualBaseUrl) {
            this.start();
          }
        }, 5000);
      }
    });
  }

  stop() {
    this.status = 'stopped';
    if (this.process) {
      try {
        this.process.kill();
      } catch {}
      this.process = null;
    }
  }

  getStatus() {
    return {
      status: this.status,
      publicBaseUrl: this.getPublicBaseUrl(),
      hasPublicHttps: this.getPublicBaseUrl().startsWith('https://'),
      lastError: this.lastError
    };
  }
}

module.exports = { TunnelService };
