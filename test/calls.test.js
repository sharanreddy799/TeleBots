import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CallError, CallService } from '../src/calls.js';
import { inQuietHours, parseQuietHours } from '../src/quiet-hours.js';
import { openDb } from '../src/store.js';

function fakeMethod(name = 'fake') {
  return { name, rung: [], stopped: [], ring(call, on) { this.rung.push(call); this.on = on; },
    stop({ id }) { this.stopped.push(id); } };
}

function setup(t, options = {}) {
  const method = fakeMethod();
  const clock = { now: Date.parse('2026-12-23T18:00:00Z') };
  const calls = new CallService({
    db: openDb(':memory:'), order: [method], ringSeconds: 30, maxOpenSeconds: 60, perBotPerHour: 3,
    perDay: 5, quietHours: null, timeZone: 'UTC', now: () => clock.now, ...options,
  });
  t.after(() => calls.close());
  return { calls, method, clock };
}
const refused = (code) => (err) => err instanceof CallError && err.code === code;

test('an answered call is acknowledged, and later events are ignored', async (t) => {
  const { calls, method } = setup(t);
  const { call_id, status } = calls.place('a', { message: 'Build failed' });
  assert.equal(status, 'ringing');
  assert.equal(method.on.acknowledged(), false, 'cannot acknowledge before answering');
  assert.equal(method.on.answered(), true);
  assert.equal(method.on.declined(), false);
  assert.equal(method.on.acknowledged(), true);
  assert.equal(method.on.replied('late'), false);
  const result = await calls.get('a', call_id);
  assert.equal(result.status, 'acknowledged');
  assert.equal(result.reply, null);
  assert.deepEqual(method.stopped, [call_id]);
});

test('waiting returns as soon as the owner replies', async (t) => {
  const { calls, method } = setup(t);
  const { call_id } = calls.place('a', { message: 'Deploy?', choices: ['Yes', 'No'] });
  const waiting = calls.get('a', call_id, 10_000);
  method.on.answered();
  method.on.replied('Yes');
  const result = await waiting;
  assert.equal(result.status, 'replied');
  assert.equal(result.reply, 'Yes');
  assert.equal(result.summary, 'The owner answered and replied: Yes');
});

test('a reply outside the choices tells the bot to confirm if unclear', async (t) => {
  const { calls, method } = setup(t);
  const { call_id } = calls.place('a', { message: 'Deploy?', choices: ['Yes', 'No'] });
  method.on.answered();
  method.on.replied('Yet');
  assert.match((await calls.get('a', call_id)).summary, /replied: Yet\nThis is not one of the choices/);
});

test('declining and hanging up are reported differently', async (t) => {
  const { calls, method } = setup(t);
  const first = calls.place('a', { message: 'one' });
  method.on.declined();
  assert.equal((await calls.get('a', first.call_id)).status, 'declined');
  const second = calls.place('a', { message: 'two' });
  method.on.answered();
  method.on.hungUp();
  assert.equal((await calls.get('a', second.call_id)).status, 'ended');
});

test('no answer is missed, and says whether anything rang', async (t) => {
  const { calls, method } = setup(t, { ringSeconds: 0.03 });
  const silent = calls.place('a', { message: 'one' });
  const missed = await calls.get('a', silent.call_id, 5000);
  assert.equal(missed.status, 'missed');
  assert.equal(missed.device_reached, false);
  assert.match(missed.summary, /No device reported/);
  const rang = calls.place('a', { message: 'two' });
  method.on.reached();
  assert.match((await calls.get('a', rang.call_id, 5000)).summary, /rang but nobody answered/);
});

test('an answered call cannot stay open forever', async (t) => {
  const { calls, method } = setup(t, { maxOpenSeconds: 0.03 });
  const { call_id } = calls.place('a', { message: 'one' });
  method.on.answered();
  assert.equal((await calls.get('a', call_id, 5000)).status, 'ended');
});

test('the first method to answer stops the others, and one broken method is not fatal', async (t) => {
  const broken = { name: 'broken', ring() { throw new Error('offline'); }, stop() {} };
  const [first, second] = [fakeMethod('first'), fakeMethod('second')];
  t.mock.method(console, 'error', () => {});
  const { calls } = setup(t, { order: [broken, first], alongside: [second] });
  const { call_id } = calls.place('a', { message: 'one' });
  await new Promise(setImmediate);
  assert.equal((await calls.get('a', call_id)).status, 'ringing');
  first.on.answered();
  assert.deepEqual([first.stopped, second.stopped], [[], [call_id]]);
});

test('methods ring in turn, and all of them together count as one call', async (t) => {
  const [first, second] = [fakeMethod('first'), fakeMethod('second')];
  const page = fakeMethod('page');
  const { calls } = setup(t, { order: [first, second], alongside: [page], ringSeconds: 0.1, perDay: 1 });
  const { call_id } = calls.place('a', { message: 'one' });
  assert.deepEqual([first, second, page].map((m) => m.rung.length), [1, 0, 1]);
  await sleep(150);
  assert.deepEqual([first, second, page].map((m) => m.rung.length), [1, 1, 1]);
  assert.deepEqual(first.stopped, [call_id], 'only one of them rings at a time');
  assert.equal(first.on.answered(), false, 'too late');
  assert.equal(second.on.answered(), true);
  assert.equal(page.on.replied('not on this device'), false);
  assert.equal(second.on.replied('yes'), true);
  assert.equal((await calls.get('a', call_id)).reply, 'yes');
  assert.throws(() => calls.place('a', { message: 'two' }), refused('rate_limited'));
});

test('voicemail moves on to the next method, and declining does not', async (t) => {
  const [first, second] = [fakeMethod('first'), fakeMethod('second')];
  const { calls } = setup(t, { order: [first, second] });
  const one = calls.place('a', { message: 'one' });
  first.on.answered();
  assert.equal(first.on.unanswered(), true);
  assert.equal((await calls.get('a', one.call_id)).answered_at, null);
  assert.equal(second.rung.length, 1);
  second.on.unanswered();
  assert.equal((await calls.get('a', one.call_id)).status, 'missed');
  const two = calls.place('a', { message: 'two' });
  first.on.declined();
  assert.equal((await calls.get('a', two.call_id)).status, 'declined');
  assert.equal(second.rung.length, 1);
});

test('a method that cannot ring gives the next one its turn at once', async (t) => {
  t.mock.method(console, 'error', () => {});
  const broken = { name: 'broken', async ring() { throw new Error('offline'); }, stop() {} };
  const phone = fakeMethod('phone');
  const { calls } = setup(t, { order: [broken, phone] });
  calls.place('a', { message: 'one' });
  await sleep(10);
  assert.equal(phone.rung.length, 1);
});

test('a call fails when no method can ring', async (t) => {
  t.mock.method(console, 'error', () => {});
  const broken = { name: 'broken', async ring() { throw new Error('offline'); }, stop() {} };
  const { calls } = setup(t, { order: [broken] });
  const { call_id } = calls.place('a', { message: 'one' });
  assert.equal((await calls.get('a', call_id, 5000)).status, 'failed');
});

test('a call that could not be put through does not use up the day', async (t) => {
  t.mock.method(console, 'error', () => {});
  const broken = { name: 'broken', async ring() { throw new Error('offline'); }, stop() {} };
  const { calls } = setup(t, { order: [broken], perBotPerHour: 3, perDay: 1 });
  for (let i = 0; i < 3; i++) await calls.get('a', calls.place('a', { message: 'one' }).call_id, 5000);
  assert.throws(() => calls.place('a', { message: 'one' }), refused('rate_limited'));
  calls.place('b', { message: 'one' });
});

test('only one call at a time', (t) => {
  const { calls } = setup(t);
  calls.place('a', { message: 'one' });
  assert.throws(() => calls.place('b', { message: 'two', urgent: true }), refused('busy'));
});

test('limits apply per bot and to all bots together, even when urgent', (t) => {
  const { calls, method, clock } = setup(t);
  const ringOnce = (bot) => {
    calls.place(bot, { message: 'hi', urgent: true });
    method.on.declined();
    clock.now += 60_000;
  };
  for (let i = 0; i < 3; i++) ringOnce('a');
  assert.throws(() => ringOnce('a'), refused('rate_limited'));
  ringOnce('b');
  ringOnce('b');
  assert.throws(() => ringOnce('c'), refused('rate_limited'));
  clock.now = Date.parse('2026-12-23T23:59:00Z');
  assert.throws(() => ringOnce('c'), (err) => refused('rate_limited')(err)
    && new Date(err.retryAt).toISOString() === '2026-12-24T00:00:00.000Z');
  clock.now += 60_000;
  ringOnce('c');
});

test('quiet hours block calls, and urgent ones too unless the owner allows them', (t) => {
  const { calls, method, clock } = setup(t, {
    quietHours: parseQuietHours('22:00-07:00'), timeZone: 'America/Chicago',
  });
  clock.now = Date.parse('2026-12-24T05:30:00Z');
  assert.throws(() => calls.place('a', { message: 'hi' }), (err) => refused('quiet_hours')(err)
    && new Date(err.retryAt).toISOString() === '2026-12-24T13:00:00.000Z');
  assert.equal(method.rung.length, 0);
  assert.throws(() => calls.place('a', { message: 'fire', urgent: true }), refused('quiet_hours'));
  calls.urgentInQuietHours = true;
  calls.place('a', { message: 'fire', urgent: true });
  assert.equal(method.rung.length, 1);
});

test('quiet hours edges, daytime ranges and bad input', () => {
  const at = (range, time) => !!inQuietHours(parseQuietHours(range), 'UTC', Date.parse(`2026-12-23T${time}:00Z`));
  assert.deepEqual(['21:59', '22:00', '06:59', '07:00'].map((x) => at('22:00-07:00', x)), [false, true, true, false]);
  assert.deepEqual(['12:59', '13:00', '14:00'].map((x) => at('13:00-14:00', x)), [false, true, false]);
  assert.equal(parseQuietHours(''), null);
  assert.throws(() => parseQuietHours('10pm-7am'), /QUIET_HOURS/);
});

test('a call cut off by a restart is reported as failed', async (t) => {
  const db = openDb(':memory:');
  const { calls } = setup(t, { db });
  const { call_id } = calls.place('a', { message: 'one' });
  const { calls: restarted } = setup(t, { db });
  assert.equal((await restarted.get('a', call_id)).status, 'failed');
});
