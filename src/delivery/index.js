import { linphone } from './linphone.js';
import { pingram } from './pingram.js';

/**
 * Every way to ring the owner besides the browser page. To add one, write a module here and list it.
 * A module exports:
 *
 *   name      what the owner writes in the RING setting
 *   settings  names of the settings it needs. It is on once they are all filled in
 *   create(env, { speech, ownerPhone, maxCallSeconds })
 *             returns the ringing method described in src/calls.js. Throws if a setting is wrong.
 *             `speech` is null if the speech models are not installed. `ownerPhone` is null if
 *             OWNER_PHONE is empty.
 *
 * The method can also have:
 *
 *   check()   run at startup. Resolves with a line to print, or rejects with what is wrong
 *   close()   run at shutdown
 *   say(number, text)
 *             calls a phone number once and reads the text out. Needed by methods that ring phone
 *             numbers, because `npm run verify-phone` uses it. Every other call must take its
 *             number from ownerPhone.verifiedNumber().
 *
 * Never put the owner's address, a key or a token in an error or a log line.
 */
const METHODS = [linphone, pingram];

/** Sets up the methods the owner chose, in the order to try them. */
export function ringingOrder(env, browser, tools) {
  const isOn = (method) => method.settings.every((name) => env[name]);
  const create = (method) => method.create(env, tools);
  const chosen = (env.RING ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean);
  if (!chosen.length) {
    const partly = METHODS.find((m) => !isOn(m) && m.settings.some((name) => env[name]));
    if (partly) throw new Error(missing(partly, env));
    const on = METHODS.filter(isOn).map(create);
    return on.length ? on : [browser];
  }
  if (new Set(chosen).size < chosen.length) throw new Error('RING lists the same method twice');
  return chosen.map((name) => {
    if (name === browser.name) return browser;
    const method = METHODS.find((m) => m.name === name);
    if (!method) {
      throw new Error(`RING does not know "${name}". Use ${[browser, ...METHODS].map((m) => m.name).join(', ')}`);
    }
    if (!isOn(method)) throw new Error(missing(method, env));
    return create(method);
  });
}

const missing = (method, env) =>
  `To ring with ${method.name}, also set ${method.settings.filter((name) => !env[name]).join(', ')}`;
