import { createInterface } from 'node:readline/promises';
import { CallService } from './calls.js';
import { BrowserDelivery } from './delivery/browser.js';
import { ringingOrder } from './delivery/index.js';
import { createApp } from './http.js';
import { OwnerPhone } from './owner-phone.js';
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

function setUpRinging(db, speech) {
  const maxCallSeconds = positiveInt('MAX_CALL_SECONDS', 30);
  if (maxCallSeconds < 20) throw new Error('MAX_CALL_SECONDS must be at least 20');
  const ownerPhone = env.OWNER_PHONE ? new OwnerPhone(db, env.OWNER_PHONE) : null;
  const browser = new BrowserDelivery();
  return { browser, ownerPhone, order: ringingOrder(env, browser, { speech, ownerPhone, maxCallSeconds }) };
}

/** Calls OWNER_PHONE with a code, so nobody can point their bots at someone else's number. */
async function verifyPhone(db) {
  const { order, ownerPhone } = setUpRinging(db, await Speech.load(env.MODELS || 'models'));
  const method = order.find((m) => m.say);
  if (!method) throw new Error('Set OWNER_PHONE and PINGRAM_API_KEY first');
  if (ownerPhone.isVerified()) return console.log('OWNER_PHONE is already verified.');
  console.log('Calling OWNER_PHONE with a 6-digit code.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const verified = await ownerPhone.verify((...args) => method.say(...args), () => terminal.question('Code: '));
    if (!verified) throw new Error('That was not the code, so the number is not verified.');
    console.log('Verified. Bots can now ring this phone.');
  } finally {
    terminal.close();
  }
}

async function serve(db, credentials) {
  const port = positiveInt('PORT', 8787);
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/$/, '');
  const quietHours = parseQuietHours(env.QUIET_HOURS ?? DEFAULT_QUIET_HOURS);
  const timeZone = env.TIMEZONE || 'America/Chicago';
  inQuietHours(quietHours, timeZone, Date.now());

  const speech = await Speech.load(env.MODELS || 'models');
  const { order, browser } = setUpRinging(db, speech);
  const calls = new CallService({
    db,
    order,
    // An open page costs nothing, so it always rings along.
    alongside: [browser],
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
    console.log(`Rings: ${order.map((m) => m.name).join(', then ')}`);
    for (const method of order) {
      method.check?.().then(
        (text) => console.log(`${method.name}: ${text}`),
        (err) => console.error(`${method.name} calls will fail: ${err.message}`),
      );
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
        await Promise.all(order.map((method) => method.close?.()));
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
  else if (command === 'verify-phone') await verifyPhone(db);
  else throw new Error('Usage: main.js [add-bot NAME | remove-bot NAME | reset-owner-code | verify-phone]');
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}
