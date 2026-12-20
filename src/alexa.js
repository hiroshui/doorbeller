import AlexaRemote from 'alexa-remote2';
import { loadSession, saveSession } from './session.js';
const refreshIntervalMs = 24 * 60 * 60 * 1000;
const firstRetryMs = 60 * 1000;
const maxRetryMs = 30 * 60 * 1000;
export const log = (event, details = {}) => console.log(JSON.stringify({ time: new Date().toISOString(), event, ...details }));
export function deadline(operation, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), ms);
    Promise.resolve().then(operation).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
export class AlexaClient {
  constructor(cfg, remote = new AlexaRemote(), now = Date.now) {
    this.cfg = cfg; this.remote = remote; this.state = 'starting';
    this.now = now;
    this.retryDelay = firstRetryMs;
    remote.generateCookie = (_email, _password, callback) => callback(new Error('Interactive login required'));
    // Speak must neither refresh authentication nor silently retry a side effect.
    const original = remote.httpsGet.bind(remote);
    remote.httpsGet = (path, callback, flags) => {
      if (path === '/api/behaviors/preview') {
        if (!this.ready()) return callback(new Error('Unavailable'));
        return remote.httpsGetCall(path, callback, { ...flags, isRetry: true, timeout: cfg.timeoutMs });
      }
      return original(path, callback, flags);
    };
    remote.on('cookie', () => {
      if (this.stopped || remote.cookieData?.tokenDate === 0) return;
      try { saveSession(cfg.session, remote.cookieData); }
      catch { this.sessionError = true; this.state = 'session_error'; log('session_write_failed'); }
    });
  }
  scheduleRetry(state) {
    this.state = state;
    this.retryAt = this.now() + this.retryDelay;
    this.retryDelay = Math.min(maxRetryMs, this.retryDelay * 2);
  }
  start() {
    if (this.stopped || this.initializing) return;
    let session;
    try { session = loadSession(this.cfg.session); } catch { /* The login may still be pending. */ }
    if (!session?.localCookie || !session.refreshToken || !session.macDms) {
      this.scheduleRetry('login_required');
      return;
    }
    // The library normally reuses a cookie younger than 24 hours, even after a 401.
    if (this.state === 'login_required' || this.now() >= this.refreshAt) session.tokenDate = 0;
    this.initializing = true;
    this.sessionError = false;
    this.retryAt = undefined;
    this.state = 'authenticating';
    this.watchdog = setTimeout(() => { this.state = 'unavailable'; log('alexa_init_timeout'); }, 30000);
    // Keep retries and the daily refresh on the same schedule.
    this.remote.init({ cookie: session, formerRegistrationData: session, amazonPage: 'amazon.de', alexaServiceHost: 'alexa.amazon.de', acceptLanguage: 'de-DE', setupProxy: false, usePushConnection: false, cookieRefreshInterval: 0 }, err => {
      clearTimeout(this.watchdog);
      this.initializing = false;
      if (this.stopped) return;
      if (this.sessionError) {
        this.scheduleRetry('session_error');
        return;
      }
      if (err) {
        this.scheduleRetry('login_required');
        log('alexa_auth_failed');
        return;
      }
      this.retryDelay = firstRetryMs;
      const expiry = this.remote.cookieData?.tokenDate + refreshIntervalMs;
      const now = this.now();
      this.refreshAt = expiry > now ? expiry : now + refreshIntervalMs;
      try { this.resolveTargets(); this.state = 'ready'; log('alexa_ready'); }
      catch { this.state = 'invalid_targets'; log('alexa_targets_invalid'); }
    });
  }
  resolveTargets() {
    const devices = Object.values(this.remote.serialNumbers);
    if (this.cfg.targets.length === 1 && this.cfg.targets[0] === 'all') {
      const available = devices.filter(device =>
        device.online === true &&
        device.capabilities?.includes('AUDIO_PLAYER') &&
        device.deviceFamily !== 'WHA' &&
        !device.isMultiroomDevice
      );
      if (!available.length) throw new Error('No online Alexa audio devices');
      return [...new Set(available.map(d => d.serialNumber))];
    }
    return [...new Set(this.cfg.targets.map(target => {
      const matches = devices.filter(d => d.serialNumber === target || d.accountName === target);
      if (matches.length !== 1 || !matches[0].capabilities?.includes('AUDIO_PLAYER') || matches[0].online === false) throw new Error('Invalid target');
      return matches[0].serialNumber;
    }))];
  }
  ready() { return !this.sessionError && this.state === 'ready'; }
  async check() {
    if (this.stopped || this.initializing || ['starting', 'checking'].includes(this.state)) return;
    const now = this.now();
    if (this.retryAt !== undefined || now >= this.refreshAt) {
      if (this.retryAt === undefined || now >= this.retryAt) this.start();
      return;
    }
    this.state = 'checking';
    try {
      const authenticated = await deadline(() => new Promise((resolve, reject) => {
        this.remote.checkAuthentication((ok, err) => ok === null ? reject(err) : resolve(ok));
      }), this.cfg.timeoutMs);
      if (this.stopped) return;
      if (!authenticated) {
        this.scheduleRetry('login_required');
        log('alexa_auth_failed');
        return;
      }
      this.remote.lastAuthCheck = Date.now();
      await deadline(() => new Promise((resolve, reject) => this.remote.initDeviceState(err => err ? reject(err) : resolve())), this.cfg.timeoutMs);
      if (!this.stopped) { this.resolveTargets(); this.state = 'ready'; }
    } catch {
      if (!this.stopped) { this.state = 'unavailable'; log('alexa_check_failed'); }
    }
  }
  async announce() {
    if (!this.ready()) throw new Error('Unavailable');
    const targets = this.resolveTargets(); // Validate all before sending anything.
    const results = await Promise.allSettled(targets.map(serial => deadline(() => new Promise((resolve, reject) => {
      const skill = this.cfg.output === 'skill';
      const command = !skill ? 'speak' : this.cfg.skill.launch === 'text' ? 'textCommand' : 'skill';
      const value = !skill ? this.cfg.text : this.cfg.skill.launch === 'text' ? `öffne ${this.cfg.skill.invocation}` : this.cfg.skill.id;
      this.remote.sendSequenceCommand(serial, command, value, (err, result) => {
        if (err || result?.success === false || result?.error || result?.errors) reject(new Error('Alexa rejected request'));
        else resolve();
      });
    }), this.cfg.timeoutMs)));
    const failed = results.filter(r => r.status === 'rejected');
    log('announcement_result', { total: targets.length, succeeded: targets.length - failed.length, failed: failed.length, timeouts: failed.filter(r => r.reason.code === 'TIMEOUT').length });
    if (failed.length) { this.state = 'unavailable'; throw new Error('Announcement failed or partial'); }
  }
  stop() { this.stopped = true; clearTimeout(this.watchdog); this.state = 'stopping'; this.remote.stop(); }
}
