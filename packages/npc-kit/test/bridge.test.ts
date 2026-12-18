import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  LocalFallbackProvider,
  RemoteNpcBridgeClient,
  createDemoSnapshot,
  normaliseNpcUrl,
  resolveNpcUrl,
  type NpcAction,
} from '../src/index.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await sleep(15);
  }
}

test('npcUrl parsing', () => {
  assert.equal(resolveNpcUrl('?npcUrl=wss://alex.example/npc'), 'wss://alex.example/npc');
  assert.equal(resolveNpcUrl('?npcUrl=https%3A%2F%2Falex.example%2Fnpc'), 'wss://alex.example/npc');
  assert.equal(resolveNpcUrl('?foo=1'), null);
  assert.equal(normaliseNpcUrl('javascript:alert(1)'), null);
  assert.equal(normaliseNpcUrl('not a url'), null);
});

test('no url: local fallback answers', async () => {
  const client = new RemoteNpcBridgeClient({
    fallback: new LocalFallbackProvider({ latencyMs: 0 }),
    logger: null,
  });
  const got: NpcAction[] = [];
  client.onAction((a) => got.push(a));
  await client.connect({ clientId: 't' });
  assert.equal(client.status, 'fallback');
  assert.equal(client.mode, 'local-fallback');
  const snap = createDemoSnapshot();
  await client.sendPlayerMessage('pond_dj', 'weather?', snap);
  assert.ok(got.some((a) => a.type === 'speak' && /Danube fog/.test(a.text)));
  await client.disconnect();
});

test('remote server: actions arrive, junk is dropped, heartbeat works, falls back and reconnects', async () => {
  const wss = new WebSocketServer({ port: 0 });
  await once(wss, 'listening');
  const port = (wss.address() as { port: number }).port;
  const sockets: WsSocket[] = [];
  let pings = 0;
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as { kind: string; npcId?: string; text?: string; t?: number };
      if (msg.kind === 'hello') ws.send(JSON.stringify({ v: 1, kind: 'welcome', server: 'test', mode: 'mock', npcs: ['pond_dj'] }));
      if (msg.kind === 'ping') {
        pings++;
        ws.send(JSON.stringify({ v: 1, kind: 'pong', t: msg.t }));
      }
      if (msg.kind === 'player_message') {
        ws.send(JSON.stringify({ v: 1, kind: 'action', action: { type: 'grant_supply', targetPlayerId: 'x', item: 'nuke', reason: 'lol' } }));
        ws.send('garbage');
        ws.send(JSON.stringify({ v: 1, kind: 'action', action: { type: 'speak', npcId: msg.npcId, text: `REMOTE: ${msg.text}` } }));
      }
    });
  });

  const client = new RemoteNpcBridgeClient({
    url: `ws://127.0.0.1:${port}`,
    fallback: new LocalFallbackProvider({ latencyMs: 0 }),
    heartbeatMs: 40,
    reconnect: { initialMs: 30, maxMs: 60 },
    logger: null,
  });
  const got: NpcAction[] = [];
  client.onAction((a) => got.push(a));
  await client.connect({ clientId: 'test' });
  assert.equal(client.status, 'open');
  await until(() => client.mode === 'remote-mock');

  const snap = createDemoSnapshot();
  await client.sendPlayerMessage('pond_dj', 'hello remote', snap);
  await until(() => got.some((a) => a.type === 'speak' && a.text === 'REMOTE: hello remote'));
  assert.equal(got.some((a) => a.type === 'grant_supply'), false, 'invalid item must be dropped');
  assert.ok(client.debugState().recentErrors.some((e) => e.code === 'bad_message'));

  await until(() => pings >= 2);

  // Server drops the connection: client falls back immediately, then reconnects.
  for (const s of sockets) s.terminate();
  await until(() => client.status === 'reconnecting' || client.status === 'connecting');
  got.length = 0;
  await client.sendPlayerMessage('pond_dj', 'weather?', snap);
  assert.ok(got.some((a) => a.type === 'speak' && /Danube fog/.test(a.text)), 'fallback answered while offline');
  await until(() => client.status === 'open');
  assert.equal(sockets.length, 2);

  await client.disconnect();
  assert.equal(client.status, 'closed');
  wss.close();
});

test('end-to-end: example relay in --mock mode enforces the teacher cooldown', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const relayPath = fileURLToPath(new URL('../../examples/realtime-relay-server.mjs', import.meta.url));
  const relay = spawn(process.execPath, [relayPath, '--mock', '--port', String(port)], {
    env: { ...process.env, OPENAI_API_KEY: '', ALLOWED_ORIGINS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let out = '';
    relay.stdout.on('data', (d) => (out += String(d)));
    relay.stderr.on('data', (d) => (out += String(d)));
    await until(() => out.includes('listening'), 5000);

    const client = new RemoteNpcBridgeClient({ url: `ws://127.0.0.1:${port}/npc`, logger: null });
    const got: NpcAction[] = [];
    client.onAction((a) => got.push(a));
    await client.connect({ clientId: 'e2e' });
    await until(() => client.mode === 'remote-mock');

    const snap = createDemoSnapshot({ player: { id: `e2e_${port}` } });
    await client.sendPlayerMessage('prof_compiler', 'give me a tip', snap);
    await until(() => got.some((a) => a.type === 'unlock_patch_tip'));
    await sleep(900); // relay rate-limits chat to one message per 800 ms
    got.length = 0;
    await client.sendPlayerMessage('prof_compiler', 'one more tip please', snap);
    await until(() => got.some((a) => a.type === 'speak'));
    assert.equal(got.some((a) => a.type === 'unlock_patch_tip'), false);
    assert.ok(got.some((a) => a.type === 'speak' && /[45]:\d\d/.test(a.text)), 'refusal mentions remaining time');
    await client.disconnect();
  } finally {
    relay.kill('SIGTERM');
  }
});
