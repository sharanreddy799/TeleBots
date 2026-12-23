import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { CALL_RATE } from '../src/delivery/baresip.js';
import { wav } from '../src/delivery/linphone.js';
import { Speech } from '../src/speech.js';
import { startServer } from './helpers.js';

const speech = await Speech.load(process.env.MODELS || new URL('../models', import.meta.url).pathname);
const executablePath = [process.env.CHROME, chromium.executablePath(), '/usr/bin/google-chrome'].find((p) => p && existsSync(p));

async function openPage(t, server, args = []) {
  const browser = await chromium.launch({ executablePath,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', ...args] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(server.base);
  await page.getByLabel('Sign-in code').fill(server.ownerCode);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Turn on calls' }).click();
  await page.getByText('Waiting for calls').waitFor();
  return page;
}
const skip = executablePath ? false : 'needs Chrome';

test('page: ring, answer, type a reply', { skip }, async (t) => {
  const server = await startServer(t);
  const page = await openPage(t, server);
  const placed = await server.bot('POST', '/api/calls', { message: 'The build failed.' });
  await page.getByText('Incoming call').waitFor();
  assert.equal(await page.getByText('The build failed.').count(), 0, 'hidden until answered');
  await page.getByRole('button', { name: 'Answer' }).click();
  await page.getByText('The build failed.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Speak your reply' }).count(), 0);
  await page.getByLabel('Or reply in your own words').fill('Try once more');
  await page.getByRole('button', { name: 'Send' }).click();
  await page.getByText('Waiting for calls').waitFor();
  const { body } = await server.bot('GET', `/api/calls/${placed.body.call_id}`);
  assert.deepEqual([body.status, body.reply, body.device_reached], ['replied', 'Try once more', true]);
});

test('page: a spoken reply is written down to check before sending',
  { skip: skip || (speech ? false : 'needs the speech models') }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'telebots-mic-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { samples, sampleRate } = await speech.say('Please wait until Monday morning.');
    writeFileSync(join(dir, 'mic.wav'), wav(speech.resampler(sampleRate, CALL_RATE).flush(samples)));

    const server = await startServer(t, { speech });
    const page = await openPage(t, server, [`--use-file-for-fake-audio-capture=${join(dir, 'mic.wav')}%noloop`]);
    const placed = await server.bot('POST', '/api/calls', { message: 'Deploy now?', choices: ['Deploy', 'Wait'] });
    await page.getByRole('button', { name: 'Answer' }).click();
    await page.getByRole('button', { name: 'Speak your reply' }).click();
    await page.waitForTimeout(4000);
    await page.getByRole('button', { name: 'Stop recording' }).click();
    await page.getByRole('button', { name: 'Speak your reply' }).waitFor();
    assert.match(await page.getByLabel('Or reply in your own words').inputValue(), /wait until monday morning/i);
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByText('Waiting for calls').waitFor();
    const { body } = await server.bot('GET', `/api/calls/${placed.body.call_id}`);
    assert.match(body.reply, /wait until monday morning/i);
  });

test('recordings are for the owner only and have a size limit', { skip: speech ? false : 'needs the speech models' }, async (t) => {
  const { base, token, signIn } = await startServer(t, { speech });
  const send = (headers, size) => fetch(`${base}/api/owner/transcribe`, { method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...headers }, body: Buffer.alloc(size) });
  assert.equal((await send({ Authorization: `Bearer ${token}` }, 100)).status, 401);
  const Cookie = signIn.headers.get('set-cookie').split(';')[0];
  assert.equal((await send({ Cookie }, 1_000_000)).status, 413);
  assert.deepEqual(await (await send({ Cookie }, 32_000)).json(), { text: '' });
});
