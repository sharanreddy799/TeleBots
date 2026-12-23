import { HEARD_RATE } from './speech.js';

/** Time kept free at the end of a call to write down the reply and say goodbye. */
export const GOODBYE_SECONDS = 3;
export const GOODBYES = { sent: 'Sent. Goodbye.', acknowledged: 'Got it. Goodbye.', nothing: 'No reply heard. Goodbye.' };

/**
 * What the owner hears. `answer` is how this kind of call takes a reply:
 * 'keys' (keypad or voice), 'voice', or 'none'.
 */
export function callScript({ bot, message, choices, urgent }, answer = 'keys') {
  const end = /[.!?]$/.test(message) ? '' : '.';
  const how = choices.length ? {
    keys: `${choices.map((choice, i) => `Press ${i + 1} for ${choice}.`).join(' ')} Or answer after the beep.`,
    voice: `After the beep, say ${either(choices)}.`,
    none: `Your choices are ${either(choices)}. Please answer in chat.`,
  } : {
    keys: 'Press 1 for got it, or reply after the beep.',
    voice: 'Reply after the beep.',
    none: 'If it needs an answer, please reply in chat.',
  };
  return `This is ${bot}${urgent ? ', with an urgent message' : ''}. ${message}${end} ${how[answer]}`;
}

const either = (choices) => `${choices.slice(0, -1).join(', ')}, or ${choices.at(-1)}`;

/** Words that change nothing at either end of a reply. Speech recognition adds some of them to short answers. */
const FILLER = new Set('um uh okay ok please thanks thank you and it he they a the'.split(' '));

/** "Wait." or "wait please" picks the choice "Wait". Anything that says more is passed on as it was said. */
export function matchChoice(heard, choices) {
  const words = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ');
  const exact = (text) => words(text).join(' ');
  const core = (text) => {
    const all = words(text);
    const isWord = (word) => !FILLER.has(word);
    return all.slice(Math.max(0, all.findIndex(isWord)), all.findLastIndex(isWord) + 1).join(' ');
  };
  const pick = (form) => {
    const matches = choices.filter((choice) => form(heard) && form(choice) === form(heard));
    return matches.length === 1 ? matches[0] : undefined;
  };
  return pick(exact) ?? pick(core) ?? heard;
}

/** The message with a short silence around it, so its start is not cut off, and a beep if asked for. */
export function prompt(samples, rate, { beep = false } = {}) {
  const lead = rate * 0.5;
  const all = new Float32Array(lead + samples.length + rate * (beep ? 0.6 : 0.3));
  all.set(samples, lead);
  if (beep) {
    const from = lead + samples.length + rate * 0.3;
    for (let i = 0; i < rate * 0.25; i++) all[from + i] = Math.sin((2 * Math.PI * 880 * i) / rate) * 0.27;
  }
  return all;
}

/** Finds finished pieces of speech in the owner's side of a call. */
export class Ears {
  #rest = new Float32Array(0);

  constructor(speech, rate) {
    this.vad = speech.listener();
    this.resampler = speech.resampler(rate, HEARD_RATE);
  }

  /** Forgets everything up to now, such as talking over the message. */
  reset() {
    this.#rest = new Float32Array(0);
    this.vad.reset();
    this.vad.clear();
  }

  hear(samples) {
    const heard = this.resampler.resample(samples);
    const all = new Float32Array(this.#rest.length + heard.length);
    all.set(this.#rest);
    all.set(heard, this.#rest.length);
    let at = 0;
    for (; at + 512 <= all.length; at += 512) this.vad.acceptWaveform(all.slice(at, at + 512));
    this.#rest = all.slice(at);
  }

  /** True from the start of speech until it has been quiet for a moment. */
  isHearingSpeech() {
    return this.vad.isDetected();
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
}
