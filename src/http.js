import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { z, ZodError } from 'zod';
import { callRequest, CallError } from './calls.js';
import { handleMcp, waitSeconds } from './mcp.js';
import { fromPcm16, HEARD_RATE } from './speech.js';

const MAX_BODY = 16 * 1024;
const MAX_RECORDING = 30 * HEARD_RATE * 2;
const COOKIE = 'telebots_session';
const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const ACTIONS = ['ringing', 'answer', 'decline', 'acknowledge', 'reply', 'hangup'];
const replyBody = z.strictObject({ text: z.string().trim().min(1).max(1000) });
const signInBody = z.strictObject({ code: z.string().max(200) });
const restCall = callRequest.extend({ wait_seconds: waitSeconds.default(0) });

const fail = (code, status, message) => { throw new CallError(code, status, message); };

async function readBody(req, type, max) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type) {
    fail('bad_request', 415, `Send Content-Type: ${type}.`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) fail('bad_request', 413, 'The request is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const body = await readBody(req, 'application/json', MAX_BODY);
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return fail('bad_request', 400, 'The body is not valid JSON.');
  }
}

export function createApp({ calls, browser, credentials, secureCookies, speech = null }) {
  const files = Object.fromEntries(Object.entries(PAGES).map(([path, [name, type]]) =>
    [path, { type, body: readFileSync(new URL(`../public/${name}`, import.meta.url)) }]));

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }

  function requireBot(req, res) {
    const bot = credentials.botFor(/^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]);
    if (!bot) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      fail('unauthorized', 401, 'Missing or unknown bot token.');
    }
    return bot;
  }

  function requireOwner(req) {
    const session = new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? '')?.[1];
    if (!credentials.isOwner(session)) fail('unauthorized', 401, 'Sign in first.');
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const at = `${req.method} ${url.pathname}`;
    const gone = new AbortController();
    res.on('close', () => gone.abort());

    if (req.method === 'GET' && files[url.pathname]) {
      const { type, body } = files[url.pathname];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(body);
    }
    if (at === 'GET /healthz') return send(res, 200, { ok: true });

    if (url.pathname === '/mcp') {
      const bot = requireBot(req, res);
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        fail('method_not_allowed', 405, 'This MCP server only accepts POST.');
      }
      return handleMcp(req, res, await readJson(req), calls, bot, gone.signal);
    }

    if (at === 'POST /api/calls') {
      const bot = requireBot(req, res);
      const { wait_seconds, ...request } = restCall.parse(await readJson(req));
      const { call_id } = calls.place(bot, request);
      return send(res, 201, await calls.get(bot, call_id, wait_seconds * 1000, gone.signal));
    }
    const read = /^GET \/api\/calls\/([\w-]+)$/.exec(at);
    if (read) {
      const bot = requireBot(req, res);
      const wait = waitSeconds.parse(Number(url.searchParams.get('wait_seconds') ?? 0));
      return send(res, 200, await calls.get(bot, read[1], wait * 1000, gone.signal));
    }

    if (at === 'POST /api/owner/sign-in') {
      const signedIn = credentials.signIn(signInBody.parse(await readJson(req)).code.trim());
      if (!signedIn) fail('unauthorized', 401, 'That code is not right.');
      return send(res, 200, { ok: true }, {
        'Set-Cookie': `${COOKIE}=${signedIn.session}; Path=/; HttpOnly; SameSite=Strict; `
          + `Max-Age=${signedIn.maxAge}${secureCookies ? '; Secure' : ''}`,
      });
    }
    if (at === 'GET /api/owner/state') {
      requireOwner(req);
      const state = await browser.poll(Number(url.searchParams.get('version')), gone.signal);
      return send(res, 200, { ...state, can_transcribe: !!speech });
    }
    if (at === 'POST /api/owner/transcribe' && speech) {
      requireOwner(req);
      const recording = await readBody(req, 'application/octet-stream', MAX_RECORDING);
      return send(res, 200, { text: await speech.transcribe(fromPcm16(recording)) });
    }
    const act = /^POST \/api\/owner\/calls\/([\w-]+)\/(\w+)$/.exec(at);
    if (act && ACTIONS.includes(act[2])) {
      requireOwner(req);
      const body = await readJson(req);
      const text = act[2] === 'reply' ? replyBody.parse(body).text : undefined;
      if (!browser.act(act[1], act[2], text)) fail('call_over', 409, 'This call is already over.');
      return send(res, 200, { ok: true });
    }
    return fail('not_found', 404, 'Nothing here.');
  }

  return createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      await route(req, res);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof ZodError) {
        return send(res, 400, { error: 'bad_request', message: z.prettifyError(err) });
      }
      if (err instanceof CallError) {
        const retryAt = err.retryAt && new Date(err.retryAt).toISOString();
        const headers = err.retryAt
          ? { 'Retry-After': Math.max(1, Math.ceil((err.retryAt - Date.now()) / 1000)) } : {};
        return send(res, err.httpStatus, { error: err.code, message: err.message, retry_at: retryAt }, headers);
      }
      console.error(err);
      return send(res, 500, { error: 'internal', message: 'Something went wrong on the server.' });
    }
  });
}
