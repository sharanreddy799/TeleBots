import { EventEmitter } from 'node:events';

const POLL_MS = 25_000;

/**
 * Rings the owner's open browser page. The page long-polls for the current call, which
 * also works through tunnels that block server-sent events.
 */
export class BrowserDelivery {
  name = 'browser';
  #changed = new EventEmitter().setMaxListeners(0);
  #version = Date.now();
  #active = null;

  ring(call, on) {
    this.#set({ call, on, answered: false });
  }

  stop({ id }) {
    if (this.#active?.call.id === id) this.#set(null);
  }

  /** Resolves when the state differs from the version the page already has. */
  async poll(version, signal) {
    if (version === this.#version) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.#changed.off('change', done);
          resolve();
        };
        const timer = setTimeout(done, POLL_MS);
        this.#changed.on('change', done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    return { version: this.#version, call: this.#view() };
  }

  /** What the page or the owner on it did. Returns false if the call is already over. */
  act(id, action, text) {
    if (this.#active?.call.id !== id) return false;
    const { on } = this.#active;
    switch (action) {
      case 'ringing': return on.reached();
      case 'answer':
        if (!on.answered()) return false;
        this.#set({ ...this.#active, answered: true });
        return true;
      case 'decline': return on.declined();
      case 'acknowledge': return on.acknowledged();
      case 'reply': return on.replied(text);
      case 'hangup': return on.hungUp();
      default: return false;
    }
  }

  #set(active) {
    this.#active = active;
    this.#version++;
    this.#changed.emit('change');
  }

  /** The message stays hidden until the owner answers. */
  #view() {
    if (!this.#active) return null;
    const { call: { id, bot, urgent, message, choices }, answered } = this.#active;
    return { id, bot, urgent, answered, ...(answered && { message, choices }) };
  }
}
