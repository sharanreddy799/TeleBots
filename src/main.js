import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { CallService } from './calls.js';
import { BrowserDelivery } from './delivery/browser.js';
import { LinphoneDelivery } from './delivery/linphone.js';
import { createApp } from './http.js';
import { inQuietHours, parseQuietHours } from './quiet-hours.js';
import { Speech } from './speech.js';
import { Credentials, openDb } from './store.js';

const env = process.env;
const DEFAULT_QUIET_HOURS = '22:00-08:00';

function positiveInt(name, fallback) {
  const value = Number(env[name] || fallback);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number above 0`);
  return value;
}

function linphone(speech) {
  if (!env.SIP_ACCOUNT && !env.OWNER_SIP) return null;
  if (!speech) throw new Error('Linphone calls need the speech models. Run scripts/get-models.sh');
  const bin = resolve(env.BARESIP || '.baresip/bin/baresip');
  if (!existsSync(bin)) throw new Error(`${bin} is missing. Run scripts/build-baresip.sh`);
  const nat = env.SIP_NAT || 'linphone';
  if (!['linphone', 'none'].includes(nat)) throw new Error('SIP_NAT must be linphone or none');
  const maxCallSeconds = positiveInt('MAX_CALL_SECONDS', 30);
  if (maxCallSeconds < 20) throw new Error('MAX_CALL_SECONDS must be at least 20');
  return new LinphoneDelivery({ maxCallSeconds, bin, nat, speech, account: env.SIP_ACCOUNT, password: env.SIP_PASSWORD,
    ownerAddress: env.OWNER_SIP, caFile: env.SIP_CA_FILE || '/etc/ssl/certs/ca-certificates.crt' });
}

async function serve(db, credentials) {
  const port = positiveInt('PORT', 8787);
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, '');
  const quietHours = parseQuietHours(env.QUIET_HOURS ?? DEFAULT_QUIET_HOURS);
  const timeZone = env.TIMEZONE || 'America/Chicago';
  inQuietHours(quietHours, timeZone, Date.now());

  const speech = await Speech.load(env.MODELS || 'models');
  const phone = linphone(speech);
  const browser = new BrowserDelivery();
  const calls = new CallService({
    db,
    methods: phone ? [phone, browser] : [browser],
    ringSeconds: positiveInt('RING_SECONDS', 45),
    // The page can stay open longer than a call, so there is time to type.
    maxOpenSeconds: 300,
    perBotPerHour: positiveInt('CALLS_PER_BOT_PER_HOUR', 6),
    perDay: positiveInt('CALLS_PER_DAY', 2),
    quietHours,
    urgentInQuietHours: env.URGENT_IN_QUIET_HOURS === 'yes',
    timeZone,
  });
  const server = createApp({ calls, browser, credentials, speech,
    secureCookies: publicUrl.startsWith('https://') });

  server.listen(port, env.HOST || '127.0.0.1', () => {
    console.log(`TeleBots is running at ${publicUrl}`);
    console.log(quietHours
      ? `Quiet hours: ${env.QUIET_HOURS ?? DEFAULT_QUIET_HOURS} (${timeZone})` : 'Quiet hours: off');
    if (phone) {
      phone.check().then(
        () => console.log(`Linphone: signed in as ${phone.account}, will ring ${phone.ownerAddress}`),
        (err) => console.error(`Linphone calls will fail: ${err.message}`),
      );
    } else {
      console.log('Linphone: not set up, so only the open page can ring');
    }
    if (!credentials.hasOwner()) {
      console.log('\nShown once, so save them now:');
      console.log(`  Your sign-in code for the page:   ${credentials.resetOwnerCode()}`);
      console.log(`  Token for your first bot ("bot"): ${credentials.addBot('bot')}\n`);
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      calls.close();
      server.close(async () => {
        await phone?.close();
        process.exit(0);
      });
      server.closeAllConnections();
    });
  }
}

const [command, name] = process.argv.slice(2);
const db = openDb(env.DATABASE || 'data/telebots.db');
const credentials = new Credentials(db);
try {
  if (!command) await serve(db, credentials);
  else if (command === 'add-bot' && name) console.log(credentials.addBot(name));
  else if (command === 'remove-bot' && name) console.log(credentials.removeBot(name) ? 'Removed.' : 'No such bot.');
  else if (command === 'reset-owner-code') console.log(credentials.resetOwnerCode());
  else throw new Error('Usage: main.js [add-bot NAME | remove-bot NAME | reset-owner-code]');
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
