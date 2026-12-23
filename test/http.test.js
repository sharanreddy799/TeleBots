import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startServer } from './helpers.js';

test('REST: ring, answer, hear, reply, read the outcome', async (t) => {
  const { bot, owner, act } = await startServer(t);
  const placed = await bot('POST', '/api/calls', { message: 'Deploy now?', choices: ['Yes', 'No'] });
  assert.equal(placed.status, 201);
  const id = placed.body.call_id;

  const ringing = (await owner('GET', '/api/owner/state?version=0')).body;
  assert.equal(ringing.call.bot, 'Grok');
  assert.equal(ringing.call.message, undefined, 'the message is hidden until the call is answered');
  await act(id, 'ringing');
  await act(id, 'answer');
  const talking = (await owner('GET', `/api/owner/state?version=${ringing.version}`)).body;
  assert.equal(talking.call.message, 'Deploy now?');

  const waiting = bot('GET', `/api/calls/${id}?wait_seconds=20`);
  assert.equal((await act(id, 'reply', { text: 'Yes' })).status, 200);
  const outcome = (await waiting).body;
  assert.equal(outcome.status, 'replied');
  assert.equal(outcome.reply, 'Yes');
  assert.equal(outcome.device_reached, true);
  assert.equal((await act(id, 'acknowledge')).status, 409);
});

test('a bot cannot choose who is called', async (t) => {
  const { bot } = await startServer(t);
  for (const field of ['to', 'phone', 'recipient']) {
    const res = await bot('POST', '/api/calls', { message: 'hi', [field]: '+15551234567' });
    assert.equal(res.status, 400);
    assert.match(res.body.message, new RegExp(field));
  }
});

test('bots and the owner cannot use each other\'s access', async (t) => {
  const { bot, owner, request, credentials, signIn } = await startServer(t);
  assert.equal((await request('POST', '/api/calls', { body: { message: 'hi' } })).status, 401);
  assert.equal((await bot('POST', '/api/calls', { message: 'hi' }, 'tb_wrong')).status, 401);
  assert.equal((await owner('POST', '/api/calls', { message: 'hi' })).status, 401);
  assert.equal((await bot('GET', '/api/owner/state?version=0')).status, 401);
  assert.equal((await request('POST', '/api/owner/sign-in', { body: { code: 'guess' } })).status, 401);
  assert.match(signIn.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);

  const { body } = await bot('POST', '/api/calls', { message: 'hi' });
  assert.equal((await bot('POST', `/api/owner/calls/${body.call_id}/answer`, {})).status, 401);
  const other = credentials.addBot('Other');
  assert.equal((await bot('GET', `/api/calls/${body.call_id}`, undefined, other)).status, 404);
  credentials.removeBot('Grok');
  assert.equal((await bot('GET', `/api/calls/${body.call_id}`)).status, 401);
});

test('refusals tell the bot when to retry', async (t) => {
  const { bot, act } = await startServer(t, { perBotPerHour: 1 });
  const { body } = await bot('POST', '/api/calls', { message: 'hi' });
  await act(body.call_id, 'decline');
  const res = await bot('POST', '/api/calls', { message: 'again' });
  assert.equal(res.status, 429);
  assert.equal(res.body.error, 'rate_limited');
  assert.ok(Number(res.headers.get('retry-after')) > 3500);
  assert.ok(Date.parse(res.body.retry_at) > Date.now());
});

test('bad requests are refused', async (t) => {
  const { base, token, bot } = await startServer(t);
  assert.equal((await bot('POST', '/api/calls', { message: '  ' })).status, 400);
  assert.equal((await bot('POST', '/api/calls', { message: 'x'.repeat(20_000) })).status, 413);
  assert.equal((await bot('GET', '/api/calls/x?wait_seconds=9999')).status, 400);
  const form = await fetch(`${base}/api/calls`, {
    method: 'POST', body: 'message=hi', headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(form.status, 415);
});

async function mcpClient(t, base, token) {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  t.after(() => client.close());
  return client;
}

test('MCP: a bot rings the owner and reads the outcome', async (t) => {
  const { base, token, owner, act } = await startServer(t);
  const client = await mcpClient(t, base, token);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ['call_owner', 'get_call']);
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties).sort(),
    ['choices', 'message', 'urgent', 'wait_seconds']);
  assert.equal(tools[1].annotations.readOnlyHint, true);

  const placed = await client.callTool({ name: 'call_owner', arguments: { message: 'Tests pass', wait_seconds: 0 } });
  assert.equal(placed.structuredContent.status, 'ringing');
  const id = placed.structuredContent.call_id;
  const outcome = client.callTool({ name: 'get_call', arguments: { call_id: id } });
  assert.equal((await owner('GET', '/api/owner/state?version=0')).body.call.id, id);
  await act(id, 'answer');
  await act(id, 'acknowledge');
  assert.equal((await outcome).structuredContent.status, 'acknowledged');
});

test('MCP: refusals are readable, and extra arguments are rejected', async (t) => {
  const { base, token } = await startServer(t, { quietHours: { start: 0, end: 1439 } });
  const client = await mcpClient(t, base, token);
  const quiet = await client.callTool({ name: 'call_owner', arguments: { message: 'hi' } });
  assert.equal(quiet.isError, true);
  assert.match(quiet.content[0].text, /^quiet_hours: .*Try again after/);
  const redirected = await client.callTool({
    name: 'call_owner', arguments: { message: 'hi', urgent: true, to: '+15551234567' },
  });
  assert.equal(redirected.isError, true);
  assert.match(redirected.content[0].text, /to/);
});

test('MCP: needs a bot token, answers in plain JSON, and only takes POST', async (t) => {
  const { base, token } = await startServer(t);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const denied = await fetch(`${base}/mcp`, { method: 'POST', body, headers });
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('www-authenticate'), 'Bearer');
  headers.Authorization = `Bearer ${token}`;
  const ok = await fetch(`${base}/mcp`, { method: 'POST', body, headers });
  assert.match(ok.headers.get('content-type'), /^application\/json/);
  assert.equal((await fetch(`${base}/mcp`, { headers })).status, 405);
});
