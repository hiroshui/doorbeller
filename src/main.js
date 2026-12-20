import { config } from './config.js';
import { AlexaClient, log } from './alexa.js';
import { NtfyClient } from './ntfy.js';
import { Delivery } from './delivery.js';
import { createGateway } from './gateway.js';
process.umask(0o077);
const cfg = config();
const alexa = new AlexaClient(cfg);
const push = new NtfyClient(cfg.push);
const delivery = new Delivery(alexa, push);
const gateway = createGateway(cfg, delivery);
alexa.start();
async function checkOutputs() {
  await Promise.all([alexa.check(), push.check()]);
  if (!closing) await delivery.checkAlexaAlert();
}
let closing = false;
void checkOutputs();
const check = setInterval(checkOutputs, 30000);
gateway.server.listen(cfg.port, '0.0.0.0', () => log('gateway_started'));
async function shutdown() {
  if (closing) return;
  closing = true; clearInterval(check); alexa.stop(); push.stop();
  const kill = setTimeout(() => process.exit(0), cfg.timeoutMs + 1000);
  await gateway.stop(); clearTimeout(kill); process.exit(0);
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
