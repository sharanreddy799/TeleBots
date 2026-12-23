import { BrowserDelivery } from '../src/delivery/browser.js';
import { CallService } from '../src/calls.js';
import { createApp } from '../src/http.js';
import { Credentials, openDb } from '../src/store.js';

export async function startServer(t, { speech, ...options } = {}) {
  const db = openDb(':memory:');
  const credentials = new Credentials(db);
  const browser = new BrowserDelivery();
  const calls = new CallService({
    db, methods: [browser], ringSeconds: 30, maxOpenSeconds: 60, perBotPerHour: 100, perDay: 100,
    quietHours: null, timeZone: 'UTC', ...options,
  });
  const server = createApp({ calls, browser, credentials, speech, secureCookies: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    calls.close();
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = credentials.addBot('Grok');
  const ownerCode = credentials.resetOwnerCode();

  const request = async (method, path, { body, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body !== undefined && { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const bot = (method, path, body, as = token) =>
    request(method, path, { body, headers: { Authorization: `Bearer ${as}` } });

  const signIn = await request('POST', '/api/owner/sign-in', { body: { code: ownerCode } });
  const cookie = signIn.headers.get('set-cookie').split(';')[0];
  const owner = (method, path, body) => request(method, path, { body, headers: { Cookie: cookie } });
  const act = (id, action, body = {}) => owner('POST', `/api/owner/calls/${id}/${action}`, body);

  return { base, token, ownerCode, credentials, request, bot, owner, act, signIn };
}
