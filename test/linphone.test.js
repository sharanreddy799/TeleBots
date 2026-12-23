import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CallService } from '../src/calls.js';
import { Baresip, CALL_RATE } from '../src/delivery/baresip.js';
import { callScript, matchChoice } from '../src/conversation.js';
import { LinphoneDelivery, wav } from '../src/delivery/linphone.js';
import { fromPcm16, Speech, splitForSpeech } from '../src/speech.js';
import { openDb } from '../src/store.js';

test('the script names the bot and explains the keys', () => {
  assert.equal(callScript({ bot: 'Grok', message: 'The build failed', choices: [], urgent: false }),
    'This is Grok. The build failed. Press 1 for got it, or reply after the beep.');
  assert.equal(callScript({ bot: 'Grok', message: 'Deploy now?', choices: ['Deploy', 'Wait'], urgent: true }),
    'This is Grok, with an urgent message. Deploy now? Press 1 for Deploy. Press 2 for Wait. Or answer after the beep.');
});

test('a spoken choice is matched, and anything else is passed on unchanged', () => {
  assert.equal(matchChoice('Wait, please.', ['Deploy', 'Wait']), 'Wait');
  assert.equal(matchChoice('Wait please, and...', ['Deploy', 'Wait']), 'Wait');
  assert.equal(matchChoice('OK.', ['OK', 'Wait']), 'OK');
  assert.equal(matchChoice('Deploy.', ['Deploy it', 'Wait']), 'Deploy it');
  for (const said of ['Wait until Monday.', "Don't deploy.", 'Deploy, no, wait.', 'Thank you.']) {
    assert.equal(matchChoice(said, ['Deploy', 'Wait']), said);
  }
  assert.equal(matchChoice('Run.', ['Run it', 'Run the']), 'Run.');
});

test('long text is split without losing words', () => {
  const text = `Version 1.5 is out. ${'word '.repeat(110).trim()}`;
  const parts = splitForSpeech(text);
  assert.ok(parts.every((p) => p.length <= 251));
  assert.equal(parts[0], 'Version 1.5 is out.');
  assert.equal(parts.join(' '), text);
});

test('the softphone refuses unusable settings', () => {
  const ok = { account: 'bot@example.org', password: 'x', ownerAddress: 'me@example.org' };
  assert.throws(() => new LinphoneDelivery({ ...ok, ownerAddress: 'bot@example.org' }), /two different/);
  assert.throws(() => new LinphoneDelivery({ ...ok, ownerAddress: 'a@b;c=d' }), /OWNER_SIP/);
  assert.throws(() => new LinphoneDelivery({ ...ok, password: 'a;b' }), /SIP_PASSWORD/);
});

const root = new URL('..', import.meta.url).pathname;
const bin = process.env.BARESIP || join(root, '.baresip/bin/baresip');
const models = process.env.MODELS || join(root, 'models');
const ready = existsSync(bin) && existsSync(join(models, 'tts')) && !spawnSync('kamailio', ['-v']).error;
if (process.env.REQUIRE_SIP && !ready) throw new Error('baresip, kamailio or the speech models are missing');

test('real SIP calls', { skip: ready ? false : 'needs baresip, kamailio and the speech models' }, async (t) => {
  // baresip does not use the loopback address.
  const ip = Object.values(networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal).address;
  const port = await new Promise((resolve) => {
    const probe = createServer().listen(0, ip, () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
  });
  const server = `${ip}:${port}`;
  const certs = mkdtempSync(join(tmpdir(), 'telebots-sip-'));
  let kamailio;
  let speech;
  let delivery;

  before(async () => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=telebots-test',
      '-addext', `subjectAltName=DNS:${ip},IP:${ip}`, '-keyout', join(certs, 'key.pem'), '-out', join(certs, 'cert.pem')],
    { stdio: 'ignore' });
    const config = readFileSync(new URL('kamailio.cfg', import.meta.url), 'utf8').replaceAll('CERT_DIR', certs);
    writeFileSync(join(certs, 'kamailio.cfg'), config);
    kamailio = spawn('kamailio', ['-DD', '-E', '-f', join(certs, 'kamailio.cfg'), '-Y', certs, '-P', join(certs, 'pid')],
      { env: { ...process.env, SIP_SERVER: server }, stdio: 'inherit' });
    await sleep(1500);
    speech = await Speech.load(models);
    delivery = new LinphoneDelivery(phoneOptions('bot'));
  });
  after(() => {
    kamailio?.kill();
    rmSync(certs, { recursive: true, force: true });
  });

  const phoneOptions = (user, password = `secret-${user}`) => ({
    bin, account: `${user}@${server}`, password, ownerAddress: `owner@${server}`,
    caFile: join(certs, 'cert.pem'), nat: 'none', speech, maxCallSeconds: 30,
  });

  /** The owner's phone: a second softphone that does what the test tells it to. */
  async function ownerPhone(t) {
    const phone = await Baresip.start(phoneOptions('owner'));
    t.after(() => phone.close());
    await phone.write('prompt.wav', wav(new Float32Array(CALL_RATE * 60)));
    const signedIn = phone.next(['REGISTER_OK'], 10_000);
    phone.signIn();
    await signedIn;
    return phone;
  }

  function service(t) {
    const calls = new CallService({
      db: openDb(':memory:'), order: [delivery], ringSeconds: 40, maxOpenSeconds: 90,
      perBotPerHour: 100, perDay: 100, quietHours: null, timeZone: 'UTC',
    });
    t.after(() => calls.close());
    return calls;
  }

  await t.test('signing in checks the password', async () => {
    await delivery.check();
    await assert.rejects(new LinphoneDelivery(phoneOptions('bot', 'wrong')).check(), /could not sign in/);
  });

  await t.test('pressing 1 acknowledges', async (t) => {
    const phone = await ownerPhone(t);
    const calls = service(t);
    const ringing = phone.next(['CALL_INCOMING'], 20_000);
    const { call_id } = calls.place('Grok', { message: 'The build failed.' });
    await ringing;
    phone.command('accept');
    await phone.next(['CALL_ESTABLISHED'], 5000);
    await sleep(2000);
    phone.command('sndcode', '1');
    const result = await calls.get('Grok', call_id, 10_000);
    assert.equal(result.status, 'acknowledged');
    assert.equal(result.device_reached, true);
    await phone.next(['CALL_CLOSED'], 10_000);
  });

  await t.test('a spoken reply reaches the bot as text', async (t) => {
    const phone = await ownerPhone(t);
    const calls = service(t);
    const ringing = phone.next(['CALL_INCOMING'], 20_000);
    const { call_id } = calls.place('Grok', { message: 'The build failed.' });
    await ringing;
    await phone.write('answer.wav', wav(speech.resampler(24_000, CALL_RATE)
      .flush((await speech.say('Please wait until Monday morning.')).samples)));
    phone.command('accept');
    await phone.next(['CALL_ESTABLISHED'], 5000);
    await sleep(7500);
    phone.command('ausrc', `aufile,${phone.path('answer.wav')}`);
    const result = await calls.get('Grok', call_id, 20_000);
    assert.equal(result.status, 'replied');
    assert.match(result.reply, /wait until monday morning/i);
    await phone.next(['CALL_CLOSED'], 15_000);
    const recording = fromPcm16(readFileSync(phone.path('heard.wav')).subarray(44));
    const said = await speech.transcribe(speech.resampler(CALL_RATE, 16_000).flush(recording));
    assert.match(said, /build failed/i);
  });

  await t.test('the longest possible message still leaves the call under 30 seconds', async (t) => {
    const phone = await ownerPhone(t);
    const calls = service(t);
    const ringing = phone.next(['CALL_INCOMING'], 30_000);
    const { call_id } = calls.place('Grok', {
      message: 'The website update from Thursday at 3 in the afternoon failed at the last step, and the site has been slow for 24 hours. The new version also needs a larger database. Which one of these should I do first?'.slice(0, 200),
      choices: ['Roll back the update', 'Grow the database', 'Wait until morning'],
    });
    await ringing;
    phone.command('accept');
    const closed = phone.next(['CALL_CLOSED'], 40_000);
    const answeredAt = Date.now();
    assert.equal((await calls.get('Grok', call_id, 40_000)).status, 'ended');
    await closed;
    const seconds = (Date.now() - answeredAt) / 1000;
    t.diagnostic(`the call lasted ${seconds} seconds`);
    assert.ok(seconds < 30.5, `${seconds}`);
    const recording = fromPcm16(readFileSync(phone.path('heard.wav')).subarray(44));
    const said = await speech.transcribe(speech.resampler(CALL_RATE, 16_000).flush(recording));
    t.diagnostic(said);
    assert.match(said, /after the beep/i);
  });

  await t.test('declining, not being signed in and running out of time are told apart', async (t) => {
    const calls = service(t);
    const offline = calls.place('Grok', { message: 'Hello.' });
    assert.equal((await calls.get('Grok', offline.call_id, 20_000)).status, 'failed');

    const phone = await ownerPhone(t);
    const ringing = phone.next(['CALL_INCOMING'], 20_000);
    const declined = calls.place('Grok', { message: 'Hello.' });
    await ringing;
    phone.command('hangup');
    assert.equal((await calls.get('Grok', declined.call_id, 10_000)).status, 'declined');

    calls.ringSeconds = 12;
    const unanswered = calls.place('Grok', { message: 'Hello.' });
    const missed = await calls.get('Grok', unanswered.call_id, 20_000);
    assert.equal(missed.status, 'missed');
    assert.equal(missed.device_reached, true);
    await phone.next(['CALL_CLOSED'], 5000);
  });
});
