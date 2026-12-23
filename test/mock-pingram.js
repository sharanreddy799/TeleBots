import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

export const API_KEY = 'pingram_sk_test-key-that-must-stay-secret';

/**
 * A stand-in for Pingram's voice API, written from its public docs and OpenAPI file.
 * `person` is what happens at the other end of the phone line:
 *   answersAfter  ms until someone picks up. Leave it out for no answer
 *   says          pieces of 16 kHz speech to play as soon as they pick up
 *   replies       16 kHz speech to play once the server has beeped
 *   outcome       how Pingram says the call ended, such as 'voicemail'
 *   hangsUpAfter  ms after answering
 */
export async function startPingram(t, { refuse } = {}) {
  const calls = new Map();
  const requests = [];
  const pingram = { person: {}, calls, requests, refuse };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    const send = (status, json) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
    const at = `${req.method} ${req.url.split('?')[0]}`;
    requests.push({ at, body });
    if (req.headers.authorization !== `Bearer ${API_KEY}`) return send(401, {});
    const refused = pingram.refuse?.(at, body);
    if (refused) {
      return send(refused.status, { trackingId: 'x',
        error: { code: refused.code, message: `Cannot call ${body?.to} with ${API_KEY}` } });
    }
    if (at === 'POST /voice/call') return send(200, place(body));
    if (at === 'GET /voice/calls') return send(200, { calls: [] });
    const [, id, hangup] = /^\w+ \/voice\/calls\/([\w-]+)(\/hangup)?$/.exec(at) ?? [];
    const call = calls.get(id);
    if (!call) return send(404, { trackingId: id, error: { code: 'NOT_FOUND', message: 'No such call' } });
    if (hangup) {
      call.end('completed', 'agent_end_call');
      return send(200, { message: 'ok' });
    }
    const { status, answeredAt, outcome, endReason } = call;
    return send(200, { call: { trackingId: id, status, answeredAt, outcome, endReason, timeline: [], direction: 'outbound' } });
  });

  function place({ to, config }) {
    const { person } = pingram;
    const id = `call-${calls.size + 1}`;
    const call = { id, to, config, person, status: 'active', token: `token-${id}`, sent: [], sockets: new Set(), timers: [] };
    call.end = (outcome, endReason) => {
      if (call.status !== 'active') return;
      Object.assign(call, { status: 'ended', outcome: call.answeredAt ? outcome : 'no_answer', endReason });
      call.timers.forEach(clearTimeout);
      for (const socket of call.sockets) socket.close();
    };
    const later = (ms, work) => call.timers.push(setTimeout(work, ms));
    if (person.answersAfter !== undefined) {
      later(person.answersAfter, () => {
        call.answeredAt = new Date().toISOString();
        call.broadcast({ type: 'connected', trackingId: id, state: 'active' });
        if (person.hangsUpAfter) later(person.hangsUpAfter, () => call.end('completed', 'user_hangup'));
        else if (config.type === 'script') later(300, () => call.end(person.outcome ?? 'completed', person.outcome ?? 'agent_end_call'));
      });
    }
    call.broadcast = (event) => { for (const socket of call.sockets) socket.send(JSON.stringify(event)); };
    calls.set(id, call);
    return { trackingId: id, websocket: `ws://127.0.0.1:${server.address().port}/ws/call/${id}`, token: call.token };
  }

  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, req) => {
    const url = new URL(req.url, 'http://localhost');
    const call = calls.get(url.pathname.split('/').at(-1));
    if (!call || url.searchParams.get('token') !== call.token) return socket.close();
    call.sockets.add(socket);
    socket.send(JSON.stringify({ type: 'connected', trackingId: call.id, state: call.answeredAt ? 'active' : 'pending' }));
    socket.on('message', (data) => {
      const event = JSON.parse(data);
      if (event.type === 'audio') call.sent.push(Buffer.from(event.payload, 'base64'));
    });
    // The phone line sends sound all the time, in real time.
    const line = [...call.person.says ?? []].map((s) => [...s]).flat();
    let replied = false;
    const mouth = setInterval(() => {
      if (!call.answeredAt) return;
      if (!replied && call.person.replies && hasBeeped(call.sent)) {
        replied = true;
        line.push(...new Array(24_000).fill(0), ...call.person.replies);
      }
      const chunk = line.splice(0, 1600);
      const payload = Buffer.alloc(3200);
      chunk.forEach((s, i) => payload.writeInt16LE(Math.round(s * 32767), i * 2));
      socket.send(JSON.stringify({ type: 'audio', track: 'callee', sampleRate: 16_000, payload: payload.toString('base64') }));
    }, 100);
    socket.on('close', () => clearInterval(mouth));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const call of calls.values()) call.end('failed', 'server_shutdown');
    sockets.close();
    server.close();
    server.closeAllConnections();
  });
  pingram.api = `http://127.0.0.1:${server.address().port}`;
  return pingram;
}

/** True once a chunk is mostly the 880 Hz beep. */
function hasBeeped(chunks) {
  return chunks.slice(-20).some((chunk) => {
    let [sin, cos, power] = [0, 0, 0];
    const n = chunk.length >> 1;
    for (let i = 0; i < n; i++) {
      const s = chunk.readInt16LE(i * 2) / 32768;
      const angle = (2 * Math.PI * 880 * i) / 16_000;
      sin += s * Math.sin(angle);
      cos += s * Math.cos(angle);
      power += s * s;
    }
    return power > 1 && (sin * sin + cos * cos) / (n * power) > 0.4;
  });
}
