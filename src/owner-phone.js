import { randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';

const HOUR = 3_600_000;
const CODE_MINUTES = 10;
const CHECKS_PER_HOUR = 3;

/**
 * The owner's phone number, from the OWNER_PHONE setting. Ringing methods can only get it from
 * verifiedNumber(), so no bot's call can go to a number whose owner has not proven it is theirs.
 */
export class OwnerPhone {
  #number;

  constructor(db, number) {
    this.db = db;
    const digits = number.replace(/[\s().-]/g, '');
    this.#number = /^[2-9]\d{9}$/.test(digits) ? `+1${digits}` : digits;
    if (!/^\+[1-9]\d{7,14}$/.test(this.#number)) {
      throw new Error('OWNER_PHONE must be a full phone number, such as +13125550123');
    }
  }

  isVerified() {
    const row = this.db.prepare('SELECT salt, proof FROM owner_phone').get();
    return !!row && timingSafeEqual(this.#proof(row.salt), Buffer.from(row.proof, 'hex'));
  }

  verifiedNumber() {
    if (!this.isVerified()) {
      throw new Error('OWNER_PHONE has not been proven to be yours yet. Run: npm run verify-phone');
    }
    return this.#number;
  }

  /**
   * Calls the number, speaks a code, and asks the person at the keyboard to type it.
   * @param say (number, text) => Promise. Places the call.
   * @param ask () => Promise<string>. Reads what was typed.
   */
  async verify(say, ask) {
    const now = Date.now();
    this.db.prepare('DELETE FROM phone_checks WHERE at < ?').run(now - HOUR);
    if (this.db.prepare('SELECT count(*) AS n FROM phone_checks').get().n >= CHECKS_PER_HOUR) {
      throw new Error(`Only ${CHECKS_PER_HOUR} code calls an hour are allowed. Try again later.`);
    }
    this.db.prepare('INSERT INTO phone_checks VALUES (?)').run(now);

    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const spoken = [...code].join(', ');
    await say(this.#number, `Hello. Your TeleBots code is: ${spoken}. Again, your code is: ${spoken}. `
      + 'If you did not ask for this, you can hang up.');
    for (let tries = 0; tries < 3; tries++) {
      const typed = (await ask()).replace(/\D/g, '');
      if (Date.now() - now > CODE_MINUTES * 60_000) break;
      if (typed !== code) continue;
      const salt = randomBytes(16).toString('hex');
      this.db.prepare('INSERT OR REPLACE INTO owner_phone VALUES (1, ?, ?)')
        .run(salt, this.#proof(salt).toString('hex'));
      return true;
    }
    return false;
  }

  /** Lets a changed number be noticed without storing the number. */
  #proof(salt) {
    return scryptSync(this.#number, salt, 32);
  }
}
