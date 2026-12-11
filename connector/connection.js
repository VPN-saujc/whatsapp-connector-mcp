'use strict';
const fs = require('node:fs');
const path = require('node:path');
const QRCode = require('qrcode');
const { LocalAuth } = require('whatsapp-web.js');
const { CompatibleClient } = require('./compatibility');

class Connection {
  constructor(stateDir, store, options = {}) {
    this.stateDir = stateDir;
    this.store = store;
    this.factory = options.factory || (opts => new CompatibleClient(opts));
    this.qrEncoder = options.qrEncoder || (qr => QRCode.toDataURL(qr, { width: 320, margin: 3 }));
    this.state = { status: 'idle', changedAt: Date.now(), qr: null, qrExpiresAt: null,
      connectedAt: null, lastConnectedAt: null, retryAt: null, importing: false, importedChats: 0,
      totalChats: 0, importErrors: 0 };
    this.generation = 0;
    this.attempts = 0;
    this.client = null;
    this.busy = false;
    this.stopped = false;
    this.desired = fs.existsSync(path.join(stateDir, 'enabled'));
  }
  update(status, extras = {}) {
    this.state = { ...this.state, status, changedAt: Date.now(), ...extras };
    // Never log account data, QR codes or message contents.
    console.log(JSON.stringify({ event: 'connection', status }));
  }
  snapshot() {
    const current = { ...this.state, ...this.store.stats() };
    if (current.qrExpiresAt < Date.now()) current.qr = null;
    return current;
  }
  async start() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    this.desired = true;
    fs.writeFileSync(path.join(this.stateDir, 'enabled'), '1', { mode: 0o600 });
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    clearTimeout(this.watchdog);
    const generation = ++this.generation;
    const previous = this.client;
    this.client = null;
    this.update('starting', { qr: null, qrExpiresAt: null, connectedAt: null, retryAt: null, importing: false });
    try {
      if (previous) await Promise.race([previous.destroy().catch(() => {}),
        new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('close_timeout')), 15000); t.unref(); })]);
      const client = this.factory({
        authStrategy: new LocalAuth({ dataPath: path.join(this.stateDir, 'auth') }),
        deviceName: 'WhatsApp Connector', browserName: 'Chrome', takeoverOnConflict: false,
        authTimeoutMs: 90000,
        webVersionCache: { type: 'local', path: path.join(this.stateDir, 'web-cache') },
        puppeteer: { headless: true, args: ['--disable-dev-shm-usage', ...(process.env.WA_DISABLE_CHROMIUM_SANDBOX === '1' ? ['--no-sandbox', '--disable-setuid-sandbox'] : [])] }
      });
      this.client = client;
      const current = () => generation === this.generation && !this.stopped;
      let qrNumber = 0;
      client.on('qr', async qr => {
        if (!current()) return;
        this.armWatchdog(90000);
        const number = ++qrNumber;
        const expires = Date.now() + (number === 1 ? 55000 : 18000);
        try {
          const image = await this.qrEncoder(qr);
          if (current() && qrNumber === number && !['authenticated', 'connected'].includes(this.state.status))
            this.update('qr', { qr: image, qrExpiresAt: expires, retryAt: null });
        } catch { if (current()) this.retry('error'); }
      });
      client.on('authenticated', () => {
        if (!current()) return;
        this.update('authenticated', { qr: null, qrExpiresAt: null });
        this.armWatchdog();
      });
      client.on('ready', () => {
        if (!current()) return;
        clearTimeout(this.watchdog);
        this.attempts = 0;
        this.update('connected', { connectedAt: Date.now(), lastConnectedAt: Date.now(), qr: null, retryAt: null });
        // Archive on demand and from live events; do not load 500 messages from every chat at startup.

      });
      client.on('auth_failure', () => { if (current()) this.retry('auth_failure'); });
      client.on('disconnected', reason => {
        if (current()) this.retry(reason === 'LOGOUT' ? 'logged_out' : 'disconnected');
      });
      client.on('change_state', state => {
        if (!current() || this.state.status === 'qr') return;
        if (state === 'CONFLICT') this.retry('disconnected');
      });
      client.on('message_create', message => {
        if (!current()) return;
        try { this.store.messages([message]); } catch (error) {
          if (!this.state.storageError) console.error(JSON.stringify({ event: 'storage_failed', name: error.name,
            message: error.message, types: { id: typeof message.id?._serialized, from: typeof message.from,
              to: typeof message.to, author: typeof message.author, timestamp: typeof message.timestamp, body: typeof message.body } }));
          this.state.storageError = true;
        }
      });
      client.on('message_edit', (message, body) => {
        if (current()) { try { this.store.edit(message.id._serialized, body); } catch { this.state.storageError = true; } }
      });
      client.on('message_revoke_everyone', message => {
        if (current()) { try { this.store.revoke(message.id._serialized); } catch { this.state.storageError = true; } }
      });
      this.armWatchdog();
      // Initialization can remain pending during QR pairing; do not hold the operation lock.
      Promise.resolve(client.initialize()).catch(error => {
        if (!current()) return;
        // An orphan Chromium can retain the profile after a lost transport.
        // Let systemd clean this service's cgroup, without deleting LocalAuth.
        const locked = /already running|SingletonLock|ProcessSingleton/i.test(error.message || '');
        console.error(JSON.stringify({ event: 'initialize_failed', name: error.name, reason: locked ? 'browser_profile_locked' : 'initialization_failed' }));
        if (locked) process.exit(1);
        this.retry('error');
      });
    } catch (error) {
      console.error(JSON.stringify({ event: 'start_failed', name: error.name }));
      // A browser that cannot close must be cleaned up by systemd before another starts.
      if (error.message === 'close_timeout') process.exit(1);
      this.retry('error');
    } finally { this.busy = false; }
  }
  async requestQr() {
    if (this.busy || this.stopped || ['starting', 'authenticated', 'connected'].includes(this.state.status)) return;
    if (this.state.status !== 'qr' || !this.client?.pupPage) return this.start();
    this.busy = true;
    const generation = this.generation;
    let timer;
    try {
      await Promise.race([this.client.pupPage.evaluate(() => {
        const state = window.require('WAWebSocketModel').Socket.state;
        if (!['UNPAIRED', 'UNPAIRED_IDLE'].includes(state)) return;
        // Same QR refresh primitive used by the installed client's pairing API.
        window.require('WAWebLaunchSocketUtils').refreshQR();
      }), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('qr_timeout')), 10000);
        timer.unref();
      })]);
      // Leave the current QR visible until WhatsApp replaces it or it expires.
    } catch (error) {
      console.error(JSON.stringify({ event: 'qr_refresh_failed', name: error.name,
        timeout: error.message === 'qr_timeout', unavailable: /not a function|Cannot read|Unknown module/.test(error.message || '') }));
      if (generation === this.generation && this.state.status === 'qr') this.retry('error');
      throw new Error('No se pudo renovar el QR. Reintentá en unos segundos.');
    } finally { clearTimeout(timer); this.busy = false; }
  }
  armWatchdog(delay = 180000) {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.retry('error'), delay);
    this.watchdog.unref();
  }
  retry(status) {
    if (this.stopped || !this.desired || this.retryTimer) return;
    clearTimeout(this.watchdog);
    ++this.generation; // Ignore events still emitted by the old client.
    const delay = Math.min(300000, 10000 * 2 ** Math.min(this.attempts++, 5));
    this.update(status, { qr: null, qrExpiresAt: null, connectedAt: null, importing: false, retryAt: Date.now() + delay });
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.start(); }, delay);
    this.retryTimer.unref();
  }
  async importHistory(client, current) {
    this.state = { ...this.state, importing: true, importedChats: 0, importErrors: 0 };
    const chats = (await client.getChats()).filter(c => !c.id._serialized.endsWith('@newsletter') &&
      !c.id._serialized.endsWith('@broadcast'));
    if (!current()) return;
    this.state.totalChats = chats.length;
    for (const chat of chats) {
      if (!current()) return;
      this.store.chat(chat);
      try {
        let timeout;
        const messages = await Promise.race([chat.fetchMessages({ limit: 500 }),
          new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('history_timeout')), 60000); timeout.unref(); })
        ]).finally(() => clearTimeout(timeout));
        if (!current()) return;
        this.store.messages(messages);
        this.store.synced(chat.id._serialized);
      } catch { this.store.synced(chat.id._serialized, true); this.state.importErrors++; }
      this.state.importedChats++;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (current()) this.state.importing = false;
  }
  async stop() {
    this.stopped = true;
    ++this.generation;
    clearTimeout(this.retryTimer);
    clearTimeout(this.watchdog);
    if (this.client) await this.client.destroy().catch(() => {});
  }
}
module.exports = { Connection };
