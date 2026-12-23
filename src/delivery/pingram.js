import { setTimeout as sleep } from 'node:timers/promises';
import { callScript, Ears, GOODBYE_SECONDS, GOODBYES, matchChoice, prompt } from '../conversation.js';
import { fromPcm16, toPcm16 } from '../speech.js';

/** Sample rate of phone audio on Pingram's call socket. */
const PHONE_RATE = 16_000;
const CHUNK = PHONE_RATE / 10;
/** How far ahead of what is being heard audio is sent. */
const LEAD_MS = 500;
/** People say hello and wait. Voicemail and call screening keep talking for longer than this. */
const MACHINE_TALKS_MS = 6000;
const HOSTS = { us: 'https://api.pingram.io', ca: 'https://api.ca.pingram.io', eu: 'https://api.eu.pingram.io' };

/** How src/delivery/index.js sets this method up. */
export const pingram = {
  name: 'pingram',
  settings: ['PINGRAM_API_KEY', 'OWNER_PHONE'],
  create(env, { speech, ownerPhone, maxCallSeconds }) {
    const api = env.PINGRAM_URL || HOSTS[env.PINGRAM_REGION || 'us'];
    if (!api) throw new Error('PINGRAM_REGION must be us, ca or eu');
    const replies = env.PHONE_REPLIES || 'yes';
    if (!['yes', 'no'].includes(replies)) throw new Error('PHONE_REPLIES must be yes or no');
    return new PingramDelivery({ api, apiKey: env.PINGRAM_API_KEY, ownerPhone, maxCallSeconds,
      speech: replies === 'yes' ? speech : null });
  },
};

/**
 * Rings the owner's normal phone number through Pingram (https://www.pingram.io/docs/voice/overview).
 *
 * With speech models, the server speaks and listens over the call's audio, so the owner can reply
 * out loud. Without them, Pingram reads the message out and the call ends.
 */
export class PingramDelivery {
  name = 'pingram';
  #session = null;

  /** @param options { api, apiKey, ownerPhone, speech, maxCallSeconds, pollMs } */
  constructor(options) {
    Object.assign(this, { pollMs: 1000 }, options);
  }

  async check() {
    this.ownerPhone.verifiedNumber();
    await this.#request('GET', '/voice/calls?limit=1');
    return this.speech ? 'ready, and takes spoken replies' : 'ready. It reads messages out but cannot take replies';
  }

  async say(number, text) {
    await this.#request('POST', '/voice/call', { to: number, config: readOut(text) });
  }

  async ring(call, on) {
    const session = { id: call.id, stopped: false, leaving: false, over: new AbortController() };
    this.#session = session;
    const to = this.ownerPhone.verifiedNumber();
    let placed;
    if (this.speech) {
      this.#prepare(session, call);
      placed = await this.#request('POST', '/voice/call', { to, config: { type: 'stream', stream: { audio: true } } })
        .catch((err) => {
          // This account may not be allowed live audio. Nothing was dialed, so reading it out is safe.
          if (![400, 403].includes(err.status)) throw err;
          console.error(`${err.message}. Trying a call that only reads the message out.`);
        });
      session.live = !!placed;
    }
    if (session.stopped && !placed) return;
    placed ??= await this.#request('POST', '/voice/call', { to, config: readOut(callScript(call, 'none')) });
    session.trackingId = placed.trackingId;
    if (session.stopped) return this.#hangUp(session);

    if (session.live) this.#connect(session, placed);
    this.#follow(session, call, on).catch((err) => {
      console.error('pingram call broke off:', err);
      if (!on.hungUp()) on.unanswered();
    }).finally(() => this.#hangUp(session));
  }

  async stop({ id }) {
    const session = this.#session;
    // Once the outcome is known, the call says goodbye and hangs up by itself.
    if (session?.id !== id || session.leaving) return;
    session.stopped = true;
    if (session.trackingId) await this.#hangUp(session);
  }

  async close() {
    if (this.#session?.trackingId) await this.#hangUp(this.#session);
  }

  /** Makes the speech while the phone rings, so nobody waits for it after answering. */
  #prepare(session, call) {
    const say = async (text, options) => {
      const { samples, sampleRate } = await this.speech.say(text);
      return prompt(this.speech.resampler(sampleRate, PHONE_RATE).flush(samples), PHONE_RATE, options);
    };
    this.goodbyes ??= Promise.all(Object.entries(GOODBYES).map(async ([name, text]) => [name, await say(text)]))
      .then(Object.fromEntries);
    session.script = say(callScript(call, 'voice'), { beep: true });
    for (const promise of [this.goodbyes, session.script]) promise.catch(() => {});
  }

  /** Waits for an answer, holds the conversation, and reports how it ended. */
  async #follow(session, call, on) {
    const { signal } = session.over;
    let details;
    let answered = false;
    while (!signal.aborted && !details?.ended) {
      // A failed look is not the end of the call. The caller's time limits still apply.
      details = await this.#look(session) ?? details;
      if (!answered && (details?.answeredAt || session.active)) {
        if (!on.answered()) return;
        answered = true;
        session.answeredAt = Date.now();
        if (session.live) return this.#converse(session, call, on);
      }
      const tooLong = answered && Date.now() - session.answeredAt > (this.maxCallSeconds + 5) * 1000;
      if (tooLong) break;
      if (!details?.ended) await sleep(this.pollMs, null, { signal }).catch(() => {});
    }
    if (session.stopped) return;
    if (details?.outcome === 'completed' && !answered) answered = on.answered();
    if (!answered || (details?.outcome && details.outcome !== 'completed')) on.unanswered();
    else if (details?.ended && details.endReason !== 'user_hangup') on.delivered();
    else on.hungUp();
  }

  /** Speaks, listens and says goodbye, all within maxCallSeconds of the call being answered. */
  async #converse(session, call, on) {
    const { signal } = session.over;
    const ears = new Ears(this.speech, PHONE_RATE);
    session.onAudio = (samples) => ears.hear(samples);
    const msLeft = () => session.answeredAt + (this.maxCallSeconds - GOODBYE_SECONDS) * 1000 - Date.now();
    const tick = () => sleep(100, null, { signal }).catch(() => {});

    if (await this.#isMachine(ears, tick, signal)) return void on.unanswered();
    await this.#play(session, await session.script);
    ears.reset();

    let reply;
    while (!reply) {
      const isLast = signal.aborted || msLeft() <= 0;
      if (isLast) ears.finish();
      const said = ears.take();
      if (said) reply = await this.speech.transcribe(said);
      if (isLast) break;
      if (!reply) await tick();
    }
    if (session.stopped) return;
    if ((await this.#look(session))?.outcome === 'voicemail') return void on.unanswered();
    session.leaving = true;
    const isWanted = reply ? on.replied(matchChoice(reply, call.choices)) : on.hungUp();
    if (isWanted) await this.#play(session, (await this.goodbyes)[reply ? 'sent' : 'nothing']);
  }

  /** Lets the person say hello first. Returns true if whoever answered does not stop talking. */
  async #isMachine(ears, tick, signal) {
    const start = Date.now();
    let since = null;
    while (!signal.aborted) {
      await tick();
      if (ears.isHearingSpeech()) since ??= Date.now();
      else if (since || Date.now() - start > 1500) return false;
      if (since && Date.now() - since > MACHINE_TALKS_MS) return true;
    }
    return false;
  }

  async #play(session, samples) {
    const { signal } = session.over;
    const start = Date.now();
    for (let at = 0; at < samples.length && !signal.aborted; at += CHUNK) {
      const payload = toPcm16(samples.subarray(at, at + CHUNK)).toString('base64');
      session.socket.send(JSON.stringify({ type: 'audio', payload, sampleRate: PHONE_RATE }));
      const ahead = (at / PHONE_RATE) * 1000 - (Date.now() - start);
      if (ahead > LEAD_MS) await sleep(ahead - LEAD_MS, null, { signal }).catch(() => {});
    }
    const rest = (samples.length / PHONE_RATE) * 1000 - (Date.now() - start);
    if (rest > 0) await sleep(rest, null, { signal }).catch(() => {});
  }

  #connect(session, { websocket, token }) {
    const url = new URL(websocket);
    if (url.protocol !== 'wss:' && !this.api.startsWith('http:')) throw new Error('Pingram gave an unencrypted call address');
    url.searchParams.set('token', token);
    session.socket = new WebSocket(url);
    session.socket.onclose = () => session.over.abort();
    session.socket.onerror = () => session.over.abort();
    session.socket.onmessage = ({ data }) => {
      const event = JSON.parse(data);
      if (event.type === 'connected' && event.state === 'active') session.active = true;
      // We are the caller, and the owner is the callee.
      if (event.type === 'audio' && event.track === 'callee') session.onAudio?.(fromPcm16(Buffer.from(event.payload, 'base64')));
    };
  }

  /** What Pingram knows about the call, or null if it cannot say right now. */
  async #look({ trackingId }) {
    try {
      const { call } = await this.#request('GET', `/voice/calls/${encodeURIComponent(trackingId)}`);
      const { status, answeredAt, outcome, endReason } = call;
      return { ended: status !== 'active', answeredAt, outcome, endReason };
    } catch {
      return null;
    }
  }

  async #hangUp(session) {
    if (session.hungUp) return;
    session.hungUp = true;
    session.over.abort();
    // The call may already be over, which Pingram reports as an error.
    await this.#request('POST', `/voice/calls/${encodeURIComponent(session.trackingId)}/hangup`).catch(() => {});
    session.socket?.close();
  }

  /** Errors carry only Pingram's own error code, because its messages can contain the number. */
  async #request(method, path, body) {
    let res;
    try {
      res = await fetch(this.api + path, {
        method,
        headers: { Authorization: `Bearer ${this.apiKey}`, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new Error(`Pingram could not be reached (${err.cause?.code ?? err.name})`);
    }
    if (res.ok) return res.json();
    const code = (await res.json().catch(() => null))?.error?.code;
    const reason = {
      401: 'PINGRAM_API_KEY is wrong', 402: "this month's Pingram allowance is used up",
    }[res.status] ?? (/^[a-z_]{1,60}$/i.test(code) ? code : 'no reason given');
    throw Object.assign(new Error(`Pingram refused the request: ${reason} (${res.status})`), { status: res.status });
  }
}

/** A call where Pingram reads the text out. Its {{name}} placeholders are not for bots to use. */
const readOut = (text) => ({
  type: 'script',
  steps: [{ verb: 'Say', text: text.replace(/[{}]/g, '') }],
  voicemailAction: 'hangup',
});
