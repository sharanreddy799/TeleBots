import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { inQuietHours, localDay } from './quiet-hours.js';

const HOUR = 3_600_000;
const KEEP_CALLS_MS = 30 * 24 * HOUR;

export const callRequest = z.strictObject({
  message: z.string().trim().min(1).max(200)
    .describe('What to say: what happened and what you need, in one or two plain sentences. No links or code.'),
  urgent: z.boolean().default(false)
    .describe('Marks the call as urgent. It rings during quiet hours only if the owner has allowed that.'),
  choices: z.array(z.string().trim().min(1).max(20)).min(2).max(3).optional()
    .describe('Optional answers the owner can pick from, for example ["Roll it back", "Leave it alone"]. '
      + 'Phrases of two or more words are heard more reliably than single words.'),
});

export class CallError extends Error {
  constructor(code, httpStatus, message, retryAt) {
    super(message);
    Object.assign(this, { code, httpStatus, retryAt });
  }
}

/**
 * Decides whether a bot may ring the owner, and tracks the call to its outcome.
 *
 * How the phone actually rings is up to the ringing methods. A method is:
 *
 *   name           string, used in settings and logs
 *   ring(call, on) start ringing the owner. Throws or rejects if it cannot. Reports what happens
 *                  through the functions in `on`. Each returns false if it no longer applies.
 *   stop(call)     stop ringing or hang up
 *
 *   on.reached()      a device really rings
 *   on.answered()     someone picked up
 *   on.acknowledged() they heard the message and pressed or tapped "got it"
 *   on.replied(text)  they replied
 *   on.delivered()    the whole message was read out, and this kind of call cannot take a reply
 *   on.hungUp()       the call ended without any of these
 *   on.declined()     the owner refused the call
 *   on.unanswered()   nobody picked up, or voicemail did. Allowed after on.answered() too
 *
 * `order` lists the methods to try one after another, each for ringSeconds. Methods in `alongside`
 * ring the whole time. However many methods ring, it is one call and counts once.
 *
 * A method knows the owner's address from its own configuration. It never comes from a bot.
 */
export class CallService {
  #changes = new EventEmitter().setMaxListeners(0);
  #timer;
  #current = null;

  constructor({ db, order, alongside = [], ringSeconds, maxOpenSeconds, perBotPerHour, perDay, quietHours,
    urgentInQuietHours = false, timeZone, now = Date.now }) {
    Object.assign(this, { db, order, alongside, ringSeconds, maxOpenSeconds, perBotPerHour, perDay,
      quietHours, urgentInQuietHours, timeZone, now });
    db.prepare(`UPDATE calls SET status = 'failed', ended_at = ?
      WHERE status IN ('ringing', 'answered')`).run(now());
  }

  place(bot, input) {
    const { message, urgent, choices } = callRequest.parse(input);
    const now = this.now();

    const quiet = inQuietHours(this.quietHours, this.timeZone, now);
    if (quiet && !(urgent && this.urgentInQuietHours)) {
      throw new CallError('quiet_hours', 409,
        'The owner has quiet hours now, so the phone did not ring. Message them in chat instead.',
        quiet.endsAt);
    }
    this.#checkRateLimits(bot, now);
    if (this.db.prepare(`SELECT 1 FROM calls WHERE status IN ('ringing', 'answered')`).get()) {
      throw new CallError('busy', 409, 'The owner is on another call. Try again in a minute.',
        now + 60_000);
    }

    this.db.prepare('DELETE FROM calls WHERE created_at < ?').run(now - KEEP_CALLS_MS);
    const id = randomUUID();
    this.db.prepare(`INSERT INTO calls (id, bot, message, urgent, choices, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'ringing', ?)`)
      .run(id, bot, message, urgent ? 1 : 0, choices ? JSON.stringify(choices) : null, now);
    this.#current = { id, call: { id, bot, message, urgent, choices: choices ?? [] },
      step: -1, startedAt: Date.now(), rung: new Set(), failed: new Set(), answeredBy: null };
    for (const method of this.alongside) this.#ring(method);
    this.#ringNext();
    return this.#view(this.#row(id));
  }

  /** A bot can only see its own calls. Waits up to waitMs for the call to finish. */
  async get(bot, id, waitMs = 0, signal) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const row = this.#row(id);
      if (!row || row.bot !== bot) throw new CallError('not_found', 404, 'No such call.');
      const left = deadline - Date.now();
      if (row.ended_at || left <= 0 || signal?.aborted) return this.#view(row);
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.#changes.off(id, done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.#changes.on(id, done);
        signal?.addEventListener('abort', done);
      });
    }
  }

  close() {
    clearTimeout(this.#timer);
  }

  #checkRateLimits(bot, now) {
    const hour = this.db.prepare(`SELECT count(*) AS n, min(created_at) AS oldest FROM calls
      WHERE created_at > ? AND bot = ?`).get(now - HOUR, bot);
    if (hour.n >= this.perBotPerHour) {
      throw new CallError('rate_limited', 429,
        `This bot already called ${hour.n} times in the last hour.`, hour.oldest + HOUR);
    }
    // A call that could not be put through never bothered the owner, so it does not use up the day.
    const day = localDay(this.timeZone, now);
    const { n } = this.db.prepare(`SELECT count(*) AS n FROM calls
      WHERE created_at >= ? AND status != 'failed'`).get(day.startsAt);
    if (n >= this.perDay) {
      throw new CallError('rate_limited', 429,
        `All bots together already used today's ${this.perDay} calls. Message the owner in chat instead.`, day.endsAt);
    }
  }

  /** Rings the next method in the owner's order. After the last one, the call is over. */
  #ringNext() {
    const { id, step, startedAt, failed } = this.#current;
    clearTimeout(this.#timer);
    const previous = this.order[step];
    if (previous && !this.alongside.includes(previous)) this.#stop(id, [previous]);

    this.#current.step++;
    const method = this.order[step + 1];
    if (method) {
      this.#timer = setTimeout(() => this.#ringNext(), this.ringSeconds * 1000);
      if (!this.alongside.includes(method)) this.#ring(method);
      return;
    }
    // Methods that ring alongside still get their full time when the others gave up early.
    const left = this.alongside.length ? startedAt + this.ringSeconds * 1000 - Date.now() : 0;
    const giveUp = () => {
      const nothingRang = !this.#row(id).device_reached && this.order.every((m) => failed.has(m));
      this.#finish(id, 'ringing', nothingRang ? 'failed' : 'missed');
    };
    if (left > 0) this.#timer = setTimeout(giveUp, left);
    else giveUp();
  }

  #ring(method) {
    const current = this.#current;
    const { id } = current;
    const isItsTurn = () => this.order[current.step] === method;
    const during = (act) => (arg) => {
      if (this.#current !== current) return false;
      const applies = current.answeredBy ? current.answeredBy === method
        : isItsTurn() || this.alongside.includes(method);
      return applies && act(arg);
    };
    current.rung.add(method);
    (async () => method.ring(current.call, {
      reached: during(() => this.#reached(id)),
      answered: during(() => this.#answered(id, method)),
      acknowledged: during(() => this.#finish(id, 'answered', 'acknowledged')),
      replied: during((text) => this.#finish(id, 'answered', 'replied', text)),
      delivered: during(() => this.#finish(id, 'answered', 'delivered')),
      hungUp: during(() => this.#finish(id, 'answered', 'ended')),
      declined: during(() => this.#finish(id, 'ringing', 'declined')),
      unanswered: during(() => this.#unanswered(method)),
    }))().catch((err) => {
      console.error(`${method.name} could not ring:`, err);
      if (this.#current !== current || current.answeredBy) return;
      current.failed.add(method);
      if (isItsTurn()) this.#ringNext();
    });
  }

  #reached(id) {
    return this.db.prepare(`UPDATE calls SET device_reached = 1 WHERE id = ? AND status = 'ringing'`)
      .run(id).changes > 0;
  }

  #answered(id, by) {
    const { changes } = this.db.prepare(`UPDATE calls
      SET status = 'answered', answered_at = ?, device_reached = 1
      WHERE id = ? AND status = 'ringing'`).run(this.now(), id);
    if (!changes) return false;
    this.#current.answeredBy = by;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#finish(id, 'answered', 'ended'), this.maxOpenSeconds * 1000);
    this.#stop(id, [...this.#current.rung].filter((m) => m !== by));
    return true;
  }

  /** Nobody is there after all, so the call goes on as if this method had not been answered. */
  #unanswered(method) {
    const current = this.#current;
    this.db.prepare(`UPDATE calls SET status = 'ringing', answered_at = NULL WHERE id = ?`).run(current.id);
    const wasAnswered = !!current.answeredBy;
    current.answeredBy = null;
    if (this.order[current.step] !== method) return true;
    if (wasAnswered && this.order[current.step + 1]) {
      for (const other of this.alongside) this.#ring(other);
    }
    this.#ringNext();
    return true;
  }

  #finish(id, from, status, reply = null) {
    const { changes } = this.db.prepare(`UPDATE calls SET status = ?, reply = ?, ended_at = ?
      WHERE id = ? AND status = ?`).run(status, reply, this.now(), id, from);
    if (!changes) return false;
    clearTimeout(this.#timer);
    this.#stop(id, this.#current.rung);
    this.#current = null;
    this.#changes.emit(id);
    return true;
  }

  #stop(id, methods) {
    for (const method of methods) {
      (async () => method.stop({ id }))()
        .catch((err) => console.error(`${method.name} could not stop:`, err));
    }
  }

  #row(id) {
    return this.db.prepare('SELECT * FROM calls WHERE id = ?').get(id);
  }

  #view(row) {
    const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
    return {
      call_id: row.id,
      status: row.status,
      reply: row.reply,
      summary: this.#summary(row),
      urgent: !!row.urgent,
      device_reached: !!row.device_reached,
      created_at: iso(row.created_at),
      answered_at: iso(row.answered_at),
      ended_at: iso(row.ended_at),
    };
  }

  #summary(row) {
    switch (row.status) {
      case 'ringing': return 'Still ringing. Check again with the call_id.';
      case 'answered': return 'The owner answered and has not responded yet. Check again with the call_id.';
      case 'acknowledged': return 'The owner answered and acknowledged the message.';
      case 'replied': return `The owner answered and replied: ${row.reply}${
        row.choices && !JSON.parse(row.choices).includes(row.reply)
          ? '\nThis is not one of the choices, so if it is unclear, confirm in chat before acting.' : ''}`;
      case 'declined': return 'The owner declined the call and did not hear the message. Message them in chat instead.';
      case 'delivered': return 'The call was answered and the whole message was read out. '
        + 'This kind of call cannot take a reply, so the owner will answer in chat if one is needed.';
      case 'ended': return 'The call was answered but nobody replied. If you still need an answer, message the owner in chat.';
      case 'missed': return row.device_reached
        ? 'Missed. The phone rang but nobody answered. Message the owner in chat instead.'
        : 'Missed. No device reported that it rang, so message the owner in chat instead.';
      default: return 'The call could not be put through. Message the owner in chat instead.';
    }
  }
}
