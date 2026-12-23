import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { callRequest, CallError } from './calls.js';

export const waitSeconds = z.number().int().min(0).max(50);

const callResult = z.object({
  call_id: z.string(),
  status: z.enum(['ringing', 'answered', 'acknowledged', 'replied', 'delivered', 'declined', 'ended', 'missed', 'failed']),
  reply: z.string().nullable(),
  summary: z.string(),
  urgent: z.boolean(),
  device_reached: z.boolean(),
  created_at: z.string(),
  answered_at: z.string().nullable(),
  ended_at: z.string().nullable(),
});

/** Runs a tool and turns a refused call into a result the bot can read and act on. */
async function toolResult(run) {
  try {
    const call = await run();
    return { content: [{ type: 'text', text: JSON.stringify(call) }], structuredContent: call };
  } catch (err) {
    if (!(err instanceof CallError)) throw err;
    const retry = err.retryAt ? ` Try again after ${new Date(err.retryAt).toISOString()}.` : '';
    return { isError: true, content: [{ type: 'text', text: `${err.code}: ${err.message}${retry}` }] };
  }
}

function buildServer(calls, bot, signal) {
  const server = new McpServer({ name: 'telebots', version: '0.1.0' });

  server.registerTool('call_owner', {
    title: 'Call the owner',
    description: 'Ring your owner and speak a short message to them, then return what they answered. '
      + 'Use it only for important events, because only a few calls a day are allowed. It always calls '
      + 'the owner; you cannot choose who is called. If the status is still ringing or answered, '
      + 'use get_call to read the outcome. If they were not reached, message them in chat instead.',
    inputSchema: callRequest.extend({
      wait_seconds: waitSeconds.default(25)
        .describe('How long to wait for the outcome before returning.'),
    }),
    outputSchema: callResult,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, ({ wait_seconds, ...request }) => toolResult(() => {
    const { call_id } = calls.place(bot, request);
    return calls.get(bot, call_id, wait_seconds * 1000, signal);
  }));

  server.registerTool('get_call', {
    title: 'Read a call outcome',
    description: 'Read the status and reply of a call you placed with call_owner.',
    inputSchema: z.strictObject({
      call_id: z.string(),
      wait_seconds: waitSeconds.default(25)
        .describe('How long to wait for the call to finish before returning.'),
    }),
    outputSchema: callResult,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ call_id, wait_seconds }) => toolResult(() => calls.get(bot, call_id, wait_seconds * 1000, signal)));

  return server;
}

/**
 * Stateless Streamable HTTP that answers with plain JSON, so it works behind tunnels
 * that do not pass server-sent events.
 */
export async function handleMcp(req, res, body, calls, bot, signal) {
  const server = buildServer(calls, bot, signal);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on('close', () => server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
