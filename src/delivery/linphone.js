import { existsSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { callScript, Ears, GOODBYE_SECONDS, GOODBYES, matchChoice, prompt } from '../conversation.js';
import { fromPcm16, toPcm16 } from '../speech.js';
import { Baresip, CALL_RATE } from './baresip.js';

const WAV_HEADER = 44;

/** How src/delivery/index.js sets this method up. */
export const linphone = {
  name: 'linphone',
  settings: ['SIP_ACCOUNT', 'SIP_PASSWORD', 'OWNER_SIP'],
  create(env, { speech, maxCallSeconds }) {
    if (!speech) throw new Error('Linphone calls need the speech models. Run scripts/get-models.sh');
    const bin = resolve(env.BARESIP || '.baresip/bin/baresip');
    if (!existsSync(bin)) throw new Error(`${bin} is missing. Run scripts/build-baresip.sh`);
    const nat = env.SIP_NAT || 'linphone';
    if (!['linphone', 'none'].includes(nat)) throw new Error('SIP_NAT must be linphone or none');
    return new LinphoneDelivery({ maxCallSeconds, bin, nat, speech, account: env.SIP_ACCOUNT, password: env.SIP_PASSWORD,
      ownerAddress: env.OWNER_SIP, caFile: env.SIP_CA_FILE || '/etc/ssl/certs/ca-certificates.crt' });
  },
};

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
    return 'signed in and ready';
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
    else throw new Error(`the owner's Linphone could not be reached: ${reason}`);
  }

  /** Speaks, listens and hangs up, all within maxCallSeconds of the owner answering. */
  async #converse(session, call, on) {
    if (!session.talking) return;
    const { phone } = session;
    const { choices } = call;
    const { promise: over, resolve: end, reject } = Promise.withResolvers();
    const recording = new Recording(phone.path('heard.wav'));
    const ears = new Ears(this.speech, CALL_RATE);
    const hear = async () => ears.hear(await recording.read());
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
        await hear();
        ears.finish();
        if (await passOnReply()) return;
      }
      leave(() => on.hungUp(), 'nothing');
    };

    phone.on('END_OF_FILE', inTurn(async () => {
      if (lastWords) return end();
      if (listening) return;
      await recording.read();
      ears.reset();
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
      await hear();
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

/** Reads the owner's side of the call from the file it is being recorded to. */
class Recording {
  #position = WAV_HEADER;

  constructor(path) {
    this.path = path;
  }

  /** Returns what was added since the last read. */
  async read() {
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

function sipAddress(name, value = '') {
  const address = value.trim().replace(/^sips?:/, '');
  if (!/^[\w.+-]+@[\w.-]+(:\d+)?$/.test(address)) {
    throw new Error(`${name} must look like name@sip.linphone.org`);
  }
  return address;
}

/** A 16-bit mono WAV file. */
export function wav(samples, options) {
  const data = toPcm16(prompt(samples, CALL_RATE, options));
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
