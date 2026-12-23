import { open } from 'node:fs/promises';
import { fromPcm16, HEARD_RATE } from '../speech.js';
import { Baresip, CALL_RATE } from './baresip.js';

/** Time kept free at the end of a call to write down the reply and say goodbye. */
const GOODBYE_SECONDS = 3;
const GOODBYES = { sent: 'Sent. Goodbye.', acknowledged: 'Got it. Goodbye.', nothing: 'No reply heard. Goodbye.' };
const WAV_HEADER = 44;

/**
 * Rings the owner's Linphone app with a real SIP call, speaks the message, and takes a key press
 * or a spoken reply. It can only dial the one address it was configured with.
 */
export class LinphoneDelivery {
  name = 'linphone';
  #session = null;

  /** @param options { bin, account, password, ownerAddress, caFile, nat, speech, maxCallSeconds } */
  constructor(options) {
    Object.assign(this, options);
    this.account = sipAddress('SIP_ACCOUNT', this.account);
    this.ownerAddress = sipAddress('OWNER_SIP', this.ownerAddress);
    if (this.account === this.ownerAddress) {
      throw new Error('SIP_ACCOUNT and OWNER_SIP must be two different accounts');
    }
    if (!this.password || /[\s;"<>,]/.test(this.password)) {
      throw new Error('SIP_PASSWORD is empty or has a space or one of ; " < > , in it, which baresip cannot use');
    }
  }

  /** Signs in once, so a wrong password shows up at startup instead of at the first call. */
  async check() {
    this.#prepareGoodbyes().catch(() => {});
    const phone = await this.#signIn();
    await phone.close();
  }

  #prepareGoodbyes() {
    this.goodbyes ??= Promise.all(Object.entries(GOODBYES)
      .map(async ([name, text]) => [`${name}.wav`, wav(await this.#say(text))]));
    return this.goodbyes;
  }

  async ring(call, on) {
    const previous = this.#session;
    const session = { id: call.id, stopped: false, leaving: false };
    this.#session = session;
    const over = Promise.withResolvers();
    session.over = over.promise;
    // The last call may still be saying goodbye.
    await previous?.over;
    try {
      const script = this.#say(callScript(call));
      script.catch(() => {});
      if (!session.stopped) session.phone = await this.#signIn(call.bot);
      const { phone } = session;
      if (phone) {
        await phone.write('silence.wav', wav(new Float32Array(CALL_RATE * this.maxCallSeconds)));
        await phone.write('prompt.wav', wav(await script, { beep: true }));
        for (const [file, data] of await this.#prepareGoodbyes()) await phone.write(file, data);
      }
      if (session.stopped) return;
      await this.#dial(session, on);
      this.#converse(session, call, on)
        .catch((err) => {
          console.error('linphone call broke off:', err);
          on.hungUp();
        })
        .finally(() => phone.close()).finally(over.resolve);
    } catch (err) {
      if (session.stopped) return;
      throw err;
    } finally {
      if (!session.talking) {
        await session.phone?.close();
        over.resolve();
      }
    }
  }

  async stop({ id }) {
    const session = this.#session;
    // Once the outcome is known, the call says goodbye and hangs up by itself.
    if (session?.id !== id || session.leaving) return;
    session.stopped = true;
    await session.phone?.close();
  }

  /** Hangs up whatever call is going on. */
  async close() {
    if (this.#session) this.#session.stopped = true;
    await this.#session?.phone?.close();
  }

  async #say(text) {
    const { samples, sampleRate } = await this.speech.say(text);
    return this.speech.resampler(sampleRate, CALL_RATE).flush(samples);
  }

  async #signIn(callerName) {
    const phone = await Baresip.start(this, callerName);
    try {
      const outcome = phone.next(['REGISTER_OK', 'REGISTER_FAIL'], 15_000);
      phone.signIn();
      const [type, text] = await outcome;
      if (type === 'REGISTER_FAIL') throw new Error(`could not sign in as ${this.account}: ${text}`);
      return phone;
    } catch (err) {
      await phone.close();
      throw err;
    }
  }

  /** Resolves with session.talking set once the owner answers. */
  async #dial(session, on) {
    const { phone } = session;
    phone.once('CALL_RINGING', () => on.reached());
    const outcome = phone.next(['CALL_ESTABLISHED', 'CALL_CLOSED', 'COMMAND_FAILED'], 10 * 60_000);
    phone.command('dial', `sip:${this.ownerAddress}`);
    const [type, reason] = await outcome;
    if (session.stopped) return;
    if (type === 'CALL_ESTABLISHED') session.talking = on.answered();
    else if (/^(486|600|603)\b/.test(reason)) on.declined();
    else throw new Error(`${this.ownerAddress} could not be reached: ${reason}`);
  }

  /** Speaks, listens and hangs up, all within maxCallSeconds of the owner answering. */
  async #converse(session, call, on) {
    if (!session.talking) return;
    const { phone } = session;
    const { choices } = call;
    const { promise: over, resolve: end, reject } = Promise.withResolvers();
    const ears = new Ears(phone.path('heard.wav'), this.speech);
    let listening = false;
    let lastWords = false;

    // Everything that happens on the call is handled one at a time, in order.
    let queue = Promise.resolve();
    const inTurn = (work) => (arg) => {
      queue = queue.then(() => (session.leaving && !lastWords ? null : work(arg))).catch(reject);
    };
    const play = (name) => phone.command('ausrc', `aufile,${phone.path(`${name}.wav`)}`);
    const leave = (report, goodbye) => {
      session.leaving = true;
      if (!report()) return end();
      play(goodbye);
      lastWords = true;
      return true;
    };
    const passOnReply = async () => {
      const said = ears.take();
      const heard = said && await this.speech.transcribe(said);
      return !!heard && leave(() => on.replied(matchChoice(heard, choices)), 'sent');
    };
    const wrapUp = async () => {
      if (lastWords) return;
      if (listening) {
        await ears.hear();
        ears.finish();
        if (await passOnReply()) return;
      }
      leave(() => on.hungUp(), 'nothing');
    };

    phone.on('END_OF_FILE', inTurn(async () => {
      if (lastWords) return end();
      if (listening) return;
      await ears.skip();
      play('silence');
      listening = true;
    }));
    phone.on('CALL_DTMF_START', inTurn((key) => {
      if (lastWords) return;
      const choice = choices[Number(key) - 1];
      if (choice) leave(() => on.replied(choice), 'sent');
      else if (key === '1' && !choices.length) leave(() => on.acknowledged(), 'acknowledged');
    }));
    phone.on('CALL_CLOSED', () => {
      inTurn(wrapUp)();
      queue.then(end);
    });
    phone.on('exit', end);
    const listen = setInterval(inTurn(async () => {
      if (!listening || lastWords) return;
      await ears.hear();
      await passOnReply();
    }), 200);
    const lastChance = setTimeout(inTurn(wrapUp), (this.maxCallSeconds - GOODBYE_SECONDS) * 1000);
    const limit = setTimeout(() => phone.command('hangup'), (this.maxCallSeconds - 0.5) * 1000);
    try {
      await over;
    } finally {
      clearInterval(listen);
      clearTimeout(lastChance);
      clearTimeout(limit);
    }
  }
}

/** Follows the growing recording of the owner's side of the call. */
class Ears {
  #position = WAV_HEADER;
  #rest = new Float32Array(0);

  constructor(path, speech) {
    this.path = path;
    this.vad = speech.listener();
    this.resampler = speech.resampler(CALL_RATE, HEARD_RATE);
  }

  /** Ignores everything up to now, such as talking over the message. */
  async skip() {
    await this.#read();
    this.#rest = new Float32Array(0);
    this.vad.reset();
    this.vad.clear();
  }

  async hear() {
    const samples = this.resampler.resample(await this.#read());
    const all = new Float32Array(this.#rest.length + samples.length);
    all.set(this.#rest);
    all.set(samples, this.#rest.length);
    let at = 0;
    for (; at + 512 <= all.length; at += 512) this.vad.acceptWaveform(all.slice(at, at + 512));
    this.#rest = all.slice(at);
  }

  finish() {
    this.vad.flush();
  }

  /** Returns what was said, or null if there is no finished speech yet. */
  take() {
    const parts = [];
    while (!this.vad.isEmpty()) {
      parts.push(this.vad.front(false).samples);
      this.vad.pop();
    }
    if (!parts.length) return null;
    const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((n, p) => { all.set(p, n); return n + p.length; }, 0);
    return all;
  }

  async #read() {
    const file = await open(this.path);
    try {
      const { size } = await file.stat();
      const length = Math.max(0, size - this.#position) & ~1;
      const { buffer } = await file.read(Buffer.alloc(length), 0, length, this.#position);
      this.#position += length;
      return fromPcm16(buffer);
    } finally {
      await file.close();
    }
  }
}

export function callScript({ bot, message, choices, urgent }) {
  const end = /[.!?]$/.test(message) ? '' : '.';
  const keys = choices.length
    ? `${choices.map((choice, i) => `Press ${i + 1} for ${choice}.`).join(' ')} Or answer after the beep.`
    : 'Press 1 for got it, or reply after the beep.';
  return `This is ${bot}${urgent ? ', with an urgent message' : ''}. ${message}${end} ${keys}`;
}

/** "Wait." or "wait please" picks the choice "Wait". Anything longer is passed on as it was said. */
export function matchChoice(heard, choices) {
  const words = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const said = words(heard).replace(/^(um|uh|okay|ok) | (please|thanks|thank you)$/g, '');
  return choices.find((choice) => words(choice) === said) ?? heard;
}

function sipAddress(name, value = '') {
  const address = value.trim().replace(/^sips?:/, '');
  if (!/^[\w.+-]+@[\w.-]+(:\d+)?$/.test(address)) {
    throw new Error(`${name} must look like name@sip.linphone.org`);
  }
  return address;
}

/** A 16-bit mono WAV file. The short silence first keeps the start from being cut off. */
export function wav(samples, { beep = false } = {}) {
  const lead = CALL_RATE * 0.5;
  const tail = CALL_RATE * (beep ? 0.6 : 0.3);
  const data = Buffer.alloc((lead + samples.length + tail) * 2);
  samples.forEach((s, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), (lead + i) * 2));
  if (beep) {
    const from = lead + samples.length + CALL_RATE * 0.3;
    for (let i = 0; i < CALL_RATE * 0.25; i++) {
      data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 880 * i) / CALL_RATE) * 9000), (from + i) * 2);
    }
  }
  const header = Buffer.alloc(WAV_HEADER);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(CALL_RATE, 24);
  header.writeUInt32LE(CALL_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
