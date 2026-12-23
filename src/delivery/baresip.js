import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** Opus runs at this rate. Files at any other rate go through baresip's resampler, which muffles speech. */
export const CALL_RATE = 48_000;
const MODULES = ['account', 'aufile', 'auresamp', 'ctrl_tcp', 'g711', 'ice', 'menu', 'opus', 'srtp', 'stun'];

/**
 * One run of the baresip softphone for the bot's SIP account. Emits baresip's event
 * names, such as CALL_RINGING, with the event's text, and COMMAND_FAILED. The password only exists in a private
 * temporary directory, which close() deletes.
 */
export class Baresip extends EventEmitter {
  static async start({ bin, account, password, caFile, nat }, callerName = 'TeleBots') {
    const phone = new Baresip();
    phone.dir = await mkdtemp(join(tmpdir(), 'telebots-'));
    try {
      const port = await freePort();
      const wan = nat === 'linphone';
      // baresip cannot read stun.linphone.org's answers, so this uses Google's public STUN server.
      const viaNat = wan ? ';medianat=ice;stunserver=stun:stun.l.google.com:19302;rtcp_mux=yes' : '';
      await phone.write('accounts',
        `"${callerName.replace(/[^\p{L}\p{N} ._-]/gu, '')}" <sip:${account};transport=tls>;auth_pass=${password};regint=0;mediaenc=srtp-mand;ptime=20${viaNat}\n`);
      await phone.write('contacts', '');
      await phone.write('config', [
        `module_path ${join(bin, '../../lib/baresip/modules')}`,
        ...MODULES.map((m) => `${['account', 'ctrl_tcp', 'menu'].includes(m) ? 'module_app' : 'module'} ${m}.so`),
        `ctrl_tcp_listen 127.0.0.1:${port}`,
        `sip_cafile ${caFile}`,
        'sip_verify_server yes',
        'call_max_calls 1',
        'ringback_disabled yes',
        'statmode_default off',
        `audio_source aufile,${phone.path('prompt.wav')}`,
        `audio_player aufile,${phone.path('heard.wav')}`,
        `audio_alert aufile,${phone.path('alert.wav')}`,
        `ausrc_srate ${CALL_RATE}`,
        `auplay_srate ${CALL_RATE}`,
        'auplay_channels 1',
        'ausrc_channels 1',
        'opus_stereo no',
        'opus_sprop_stereo no',
        'opus_inbandfec yes',
        'opus_packet_loss 15',
        'opus_application voip',
        'opus_bitrate 32000',
        `ice_remote_relay_only ${wan ? 'yes' : 'no'}`,
        '',
      ].join('\n'));
      await phone.#launch(bin, port);
      return phone;
    } catch (err) {
      await phone.close();
      throw err;
    }
  }

  path(name) {
    return join(this.dir, name);
  }

  write(name, data) {
    return writeFile(this.path(name), data, { mode: 0o600 });
  }

  command(command, params) {
    const json = JSON.stringify({ command, params });
    this.socket?.write(`${Buffer.byteLength(json)}:${json},`);
  }

  signIn() {
    this.command('uareg', '600 0');
  }

  /** Waits for the first of these events and returns [type, text]. */
  async next(types, ms) {
    const done = new AbortController();
    try {
      return await Promise.race([
        ...types.map(async (type) => [type, (await once(this, type, { signal: done.signal }))[0]]),
        once(this, 'exit', { signal: done.signal }).then(() => { throw new Error('baresip stopped'); }),
        sleep(ms, null, { signal: done.signal }).then(() => {
          throw new Error(`no ${types.join(' or ')} within ${ms / 1000} s`);
        }),
      ]);
    } finally {
      done.abort();
    }
  }

  close() {
    this.closed ??= this.#shutDown();
    return this.closed;
  }

  async #shutDown() {
    if (this.running) {
      // quit cancels or hangs up the call and signs out before baresip exits.
      this.command('quit');
      const kill = setTimeout(() => this.process.kill('SIGKILL'), 5000);
      if (!this.socket) this.process.kill('SIGKILL');
      if (this.running) await once(this, 'exit');
      clearTimeout(kill);
    }
    this.socket?.destroy();
    await rm(this.dir, { recursive: true, force: true });
  }

  async #launch(bin, port) {
    this.process = spawn(bin, ['-4', '-f', this.dir], {
      // It needs nothing from our environment, which can hold other services' keys.
      env: { PATH: process.env.PATH, HOME: this.dir }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.running = true;
    this.log = '';
    for (const stream of [this.process.stdout, this.process.stderr]) {
      stream.on('data', (data) => { this.log = (this.log + data).slice(-20_000); });
    }
    const exited = (err) => {
      this.running = false;
      this.emit('exit', err);
    };
    this.process.on('error', exited).on('exit', exited);
    for (let i = 0; !this.socket; i++) {
      if (!this.running || i > 100) throw new Error(`baresip did not start:\n${this.log}`);
      await sleep(50);
      const socket = connect(port, '127.0.0.1');
      await once(socket, 'connect').then(() => { this.socket = socket; }, () => {});
    }
    this.socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    this.socket.on('data', (data) => {
      buffer = Buffer.concat([buffer, data]);
      for (;;) {
        const colon = buffer.indexOf(':');
        const end = colon + 1 + Number(buffer.subarray(0, colon));
        if (colon < 0 || buffer.length <= end) return;
        const message = JSON.parse(buffer.subarray(colon + 1, end));
        buffer = buffer.subarray(end + 1);
        if (message.event) this.emit(message.type, message.param);
        else if (message.response && !message.ok) this.emit('COMMAND_FAILED', message.data);
      }
    });
  }
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  return port;
}
