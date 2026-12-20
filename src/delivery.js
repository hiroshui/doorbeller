import { log } from './alexa.js';
const alexaAlertDelayMs = 5 * 60 * 1000;
export class Delivery {
  constructor(alexa, push, now = Date.now) { this.alexa = alexa; this.push = push; this.now = now; }
  ready() { return this.alexa.ready() || this.push.ready(); }
  get state() { return this.ready() ? 'ready' : 'unavailable'; }
  status() { return { alexa: this.alexa.state, push: this.push.state }; }
  async checkAlexaAlert() {
    if (this.alexa.ready()) {
      this.alexaUnavailableSince = undefined;
      this.alexaAlertSent = false;
      return;
    }

    const now = this.now();
    const since = this.alexaUnavailableSince ??= now;
    if (now - since < alexaAlertDelayMs || this.alexaAlertSent || this.alexaAlertPending || !this.push.ready()) return;

    this.alexaAlertPending = true;
    try {
      await this.push.alertAlexa();
      if (this.alexaUnavailableSince === since) this.alexaAlertSent = true;
    } catch {
      // The publisher reports the failure and the next check can try again.
    } finally { this.alexaAlertPending = false; }
  }
  async announce() {
    const available = [this.alexa, this.push].filter(client => client.ready());
    if (!available.length) throw new Error('No available delivery');
    const results = await Promise.allSettled(available.map(client => client.announce()));
    const succeeded = results.filter(result => result.status === 'fulfilled').length;
    log('delivery_result', { attempted: available.length, succeeded, failed: results.length - succeeded });
    // Never repeat a successful output because another output failed.
    if (!succeeded) throw new Error('All delivery outputs failed');
  }
}
