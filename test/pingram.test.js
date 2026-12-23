import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { CallService } from '../src/calls.js';
import { callScript } from '../src/conversation.js';
import { BrowserDelivery } from '../src/delivery/browser.js';
import { ringingOrder } from '../src/delivery/index.js';
import { PingramDelivery } from '../src/delivery/pingram.js';
import { OwnerPhone } from '../src/owner-phone.js';
import { fromPcm16, Speech } from '../src/speech.js';
import { openDb } from '../src/store.js';
import { API_KEY, startPingram } from './mock-pingram.js';

const NUMBER = '+13125550123';
const models = process.env.MODELS || 'models';
const speech = existsSync(models) ? await Speech.load(models) : null;
if (process.env.REQUIRE_SIP && !speech) throw new Error('the speech models are missing');

async function proveNumber(phone) {
  let spoken;
  const done = await phone.verify(async (number, text) => { spoken = text; },
    async () => spoken.match(/(\d, ){5}\d/)[0]);
  assert.equal(done, true);
}

async function setup(t, { live = false, refuse, maxCallSeconds = 30, ...options } = {}) {
  const logged = [];
  for (const level of ['error', 'log']) t.mock.method(console, level, (...args) => logged.push(args.map(String).join(' ')));
  const pingram = await startPingram(t, { refuse });
  const db = openDb(':memory:');
  const ownerPhone = new OwnerPhone(db, NUMBER);
  await proveNumber(ownerPhone);
  const phone = new PingramDelivery({ api: pingram.api, apiKey: API_KEY, ownerPhone, maxCallSeconds,
    speech: live ? speech : null, pollMs: 50 });
  const calls = new CallService({ db, order: [phone], ringSeconds: 20, maxOpenSeconds: 60, perBotPerHour: 100,
    perDay: 100, quietHours: null, timeZone: 'UTC', ...options });
  t.after(() => calls.close());
  const ring = async (request = {}) => {
    const { call_id } = calls.place('Grok', { message: 'The build failed.', ...request });
    const result = await calls.get('Grok', call_id, 45_000);
    const seen = JSON.stringify(result) + logged.join('\n');
    assert.ok(!seen.includes(NUMBER.slice(2)) && !seen.includes(API_KEY), 'the number or key leaked');
    return result;
  };
  return { pingram, calls, phone, ring, logged, db };
}

/** Speech as it sounds after going through a phone line. */
async function overThePhone(text) {
  const { samples, sampleRate } = await speech.say(text);
  return speech.resampler(8000, 16_000).flush(speech.resampler(sampleRate, 8000).flush(samples));
}

test('a call that only reads the message out tells the bot so', async (t) => {
  const { pingram, ring } = await setup(t);
  pingram.person = { answersAfter: 100 };
  const result = await ring({ message: 'Use {{secret}}?', choices: ['Yes', 'No'] });
  assert.equal(result.status, 'delivered');
  assert.match(result.summary, /answer in chat/);
  const [call] = pingram.calls.values();
  assert.equal(call.to, NUMBER);
  assert.deepEqual(call.config, { type: 'script', voicemailAction: 'hangup',
    steps: [{ verb: 'Say', text: 'This is Grok. Use secret? Your choices are Yes, or No. Please answer in chat.' }] });
});

test('voicemail, no answer and hanging up early are told apart', async (t) => {
  const { pingram, ring } = await setup(t, { ringSeconds: 0.5 });
  pingram.person = { answersAfter: 50, outcome: 'voicemail' };
  assert.equal((await ring()).status, 'missed');
  pingram.person = { answersAfter: 50, hangsUpAfter: 100 };
  assert.equal((await ring()).status, 'ended');
  pingram.person = {};
  assert.equal((await ring()).status, 'missed');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok([...pingram.calls.values()].every((call) => call.status === 'ended'), 'the phone was left ringing');
});

test('refusals fail the call without showing the number or key', async (t) => {
  const { pingram, ring, logged } = await setup(t);
  for (const [status, code, shown] of [[402, 'LIMIT', /allowance is used up/], [400, 'BAD_NUMBER', /BAD_NUMBER/],
    [502, `call ${NUMBER} failed`, /no reason given/]]) {
    pingram.refuse = () => ({ status, code });
    assert.equal((await ring()).status, 'failed');
    assert.match(logged.at(-1), shown);
  }
  assert.equal(pingram.requests.length, 3, 'a refused call was tried again');
});

test('a number must be proven before it is called', async (t) => {
  const { pingram, phone, ring, db } = await setup(t);
  const other = '+14165550199';
  phone.ownerPhone = new OwnerPhone(db, other);
  t.mock.method(console, 'error', () => {});
  assert.equal((await ring()).status, 'failed');
  assert.equal(pingram.calls.size, 0);

  const say = (number, text) => phone.say(number, text);
  assert.equal(await phone.ownerPhone.verify(say, async () => '12345'), false);
  assert.equal(phone.ownerPhone.isVerified(), false);
  const heardCode = async () => [...pingram.calls.values()].at(-1).config.steps[0].text.match(/(\d, ){5}\d/)[0];
  assert.equal(await phone.ownerPhone.verify(say, heardCode), true);
  assert.equal([...pingram.calls.values()].at(-1).to, other);
  assert.equal(phone.ownerPhone.verifiedNumber(), other);
  assert.equal(new OwnerPhone(db, NUMBER).isVerified(), false, 'going back to the old number needs a new check');
  await assert.rejects(phone.ownerPhone.verify(say, heardCode), /code calls an hour/);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM owner_phone').all()).includes(other.slice(2)));
});

test('phone numbers can be typed in the usual ways', () => {
  const db = openDb(':memory:');
  for (const number of ['(312) 555-0123', '+1 312.555.0123', '3125550123']) new OwnerPhone(db, number);
  for (const number of ['555-0123', '911', 'me@example.org', '+0123456789']) {
    assert.throws(() => new OwnerPhone(db, number), /OWNER_PHONE/);
  }
});

test('the owner chooses what rings, and in which order', () => {
  const browser = new BrowserDelivery();
  const ownerPhone = new OwnerPhone(openDb(':memory:'), NUMBER);
  const order = (env) => ringingOrder(env, browser, { speech: null, ownerPhone, maxCallSeconds: 30 }).map((m) => m.name);
  const env = { PINGRAM_API_KEY: API_KEY, OWNER_PHONE: NUMBER };
  assert.deepEqual(order({}), ['browser']);
  assert.deepEqual(order(env), ['pingram']);
  assert.deepEqual(order({ ...env, RING: 'browser' }), ['browser']);
  assert.deepEqual(order({ ...env, RING: ' Browser, pingram ' }), ['browser', 'pingram']);
  assert.throws(() => order({ ...env, RING: 'pager' }), /does not know "pager"/);
  assert.throws(() => order({ ...env, RING: 'pingram,pingram' }), /twice/);
  assert.throws(() => order({ RING: 'pingram', OWNER_PHONE: NUMBER }), /also set PINGRAM_API_KEY/);
  assert.throws(() => order({ PINGRAM_API_KEY: API_KEY }), /also set OWNER_PHONE/);
});

test('the script only asks for what the call can take', () => {
  const call = { bot: 'Grok', message: 'Deploy now?', choices: ['Deploy', 'Wait'], urgent: false };
  assert.equal(callScript(call, 'voice'), 'This is Grok. Deploy now? After the beep, say Deploy, or Wait.');
  assert.equal(callScript({ ...call, choices: [] }, 'voice'), 'This is Grok. Deploy now? Reply after the beep.');
});

test('live phone calls', { skip: speech ? false : 'needs the speech models' }, async (t) => {
  await t.test('a spoken reply reaches the bot as text', async (t) => {
    const { pingram, ring, calls } = await setup(t, { live: true });
    pingram.person = { answersAfter: 200, says: [await overThePhone('Hello?')],
      replies: await overThePhone('Please wait until Monday morning.') };
    const result = await ring();
    assert.equal(result.status, 'replied');
    assert.match(result.reply, /wait until monday morning/i);
    const [call] = pingram.calls.values();
    assert.deepEqual(call.config, { type: 'stream', stream: { audio: true } });
    const heard = await speech.transcribe(fromPcm16(Buffer.concat(call.sent)));
    assert.match(heard, /build failed.*after the beep/i);
    while (call.status === 'active') await new Promise((resolve) => setTimeout(resolve, 100));
    assert.match(await speech.transcribe(fromPcm16(Buffer.concat(call.sent).subarray(-64_000))), /goodbye/i);
    calls.close();
  });

  await t.test('a spoken choice comes back as that choice', async (t) => {
    const { pingram, ring } = await setup(t, { live: true });
    pingram.person = { answersAfter: 0, replies: await overThePhone('Leave it alone.') };
    const result = await ring({ message: 'Deploy now?', choices: ['Right now', 'Leave it alone'] });
    assert.equal(result.reply, 'Leave it alone');
    assert.equal(result.summary, 'The owner answered and replied: Leave it alone');
  });

  await t.test('a voicemail greeting is not taken for the owner', async (t) => {
    const { pingram, ring } = await setup(t, { live: true });
    pingram.person = { answersAfter: 0, says: [await overThePhone('You have reached the voicemail of someone who cannot '
      + 'come to the phone right now, so please leave your name and your number and a short message after the tone')] };
    const result = await ring();
    assert.equal(result.status, 'missed');
    assert.equal(result.reply, null);
    assert.equal([...pingram.calls.values()][0].sent.length, 0, 'the message was read to voicemail');
  });

  await t.test('no reply ends the call within its time limit', async (t) => {
    const { pingram, ring } = await setup(t, { live: true, maxCallSeconds: 20 });
    pingram.person = { answersAfter: 0 };
    const result = await ring();
    assert.equal(result.status, 'ended');
    const [call] = pingram.calls.values();
    while (call.status === 'active') await new Promise((resolve) => setTimeout(resolve, 50));
    const seconds = (Date.now() - Date.parse(call.answeredAt)) / 1000;
    assert.ok(seconds > 15 && seconds < 20.5, `${seconds}`);
  });

  await t.test('an account without live audio still gets the message read out', async (t) => {
    const refuse = (at, body) => (body?.config?.type === 'stream' ? { status: 403, code: 'NOT_ALLOWED' } : null);
    const { pingram, ring } = await setup(t, { live: true, refuse });
    pingram.person = { answersAfter: 0 };
    assert.equal((await ring()).status, 'delivered');
  });
});
