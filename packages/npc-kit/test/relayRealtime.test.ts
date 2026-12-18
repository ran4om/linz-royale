/**
 * Drives the example relay in REALTIME mode against a fake OpenAI Realtime upstream, to check
 * the wiring Alex relies on: auth header, session.update, user text, tool calls with the
 * 5-minute gate, function_call_output + response.create ordering, audio and transcript relay.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { RemoteNpcBridgeClient, createDemoSnapshot, type NpcAction, type NpcAudioChunk } from '../src/index.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await sleep(15);
  }
}

interface UpstreamEvent {
  type: string;
  session?: { instructions?: string; tools?: Array<{ name: string }>; audio?: { output?: { voice?: string } } };
  item?: { type: string; call_id?: string; output?: string; content?: Array<{ text?: string }> };
}

test('relay (realtime mode) handles tool calls, audio and transcripts with a fake OpenAI upstream', async () => {
  const upstream = new WebSocketServer({ port: 0 });
  await once(upstream, 'listening');
  const upPort = (upstream.address() as { port: number }).port;
  const received: UpstreamEvent[] = [];
  let authHeader = '';
  let requestUrl = '';
  let callSeq = 0;

  upstream.on('connection', (ws, req) => {
    authHeader = String(req.headers.authorization ?? '');
    requestUrl = req.url ?? '';
    const emit = (ev: object) => ws.send(JSON.stringify(ev));
    ws.on('message', (raw) => {
      const ev = JSON.parse(String(raw)) as UpstreamEvent;
      received.push(ev);
      const text = ev.item?.content?.[0]?.text ?? '';
      if (ev.type === 'conversation.item.create' && /tip/i.test(text)) {
        const rid = `resp_${++callSeq}`;
        emit({ type: 'response.function_call_arguments.done', name: 'teach_programming_tip', arguments: '{}', call_id: `call_${callSeq}`, response_id: rid });
        emit({ type: 'response.done', response: { id: rid } });
      }
      if (ev.type === 'response.create' && received.some((r) => r.item?.type === 'function_call_output')) {
        const rid = `resp_say_${callSeq}`;
        emit({ type: 'response.output_audio.delta', delta: 'AAAA', response_id: rid });
        emit({ type: 'response.output_audio.done', response_id: rid });
        emit({ type: 'response.output_audio_transcript.done', transcript: 'Lecture one, dear student.', response_id: rid });
        emit({ type: 'response.done', response: { id: rid } });
      }
    });
  });

  const port = 20000 + Math.floor(Math.random() * 20000);
  const relayPath = fileURLToPath(new URL('../../examples/realtime-relay-server.mjs', import.meta.url));
  const relay = spawn(process.execPath, [relayPath, '--port', String(port)], {
    env: {
      ...process.env,
      OPENAI_API_KEY: 'sk-test-not-real',
      OPENAI_REALTIME_URL: `ws://127.0.0.1:${upPort}/v1/realtime`,
      OPENAI_REALTIME_MODEL: 'gpt-realtime-test',
      ALLOWED_ORIGINS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  relay.stdout.on('data', (d) => (out += String(d)));
  relay.stderr.on('data', (d) => (out += String(d)));

  try {
    await until(() => out.includes('listening'), 5000);
    assert.match(out, /REALTIME gpt-realtime-test/);

    const client = new RemoteNpcBridgeClient({ url: `ws://127.0.0.1:${port}/npc`, logger: null });
    const actions: NpcAction[] = [];
    const audio: NpcAudioChunk[] = [];
    client.onAction((a) => actions.push(a));
    client.onAudioChunk((c) => audio.push(c));
    await client.connect({ clientId: 'rt' });
    await until(() => client.mode === 'remote-realtime');
    assert.equal(client.supportsVoiceInput, true);

    const snap = createDemoSnapshot({ player: { id: `rt_${port}` } });
    await client.sendPlayerMessage('prof_compiler', 'Professor, a tip please', snap);

    await until(() => actions.some((a) => a.type === 'speak'));
    assert.equal(authHeader, 'Bearer sk-test-not-real');
    assert.match(requestUrl, /model=gpt-realtime-test/);

    const types = received.map((e) => e.type);
    assert.equal(types[0], 'session.update');
    const session = received[0]?.session;
    assert.equal(session?.audio?.output?.voice, 'sage');
    assert.ok(session?.tools?.some((t) => t.name === 'teach_programming_tip'));
    assert.match(session?.instructions ?? '', /IN-GAME weather/);

    const outIdx = received.findIndex((e) => e.item?.type === 'function_call_output');
    assert.ok(outIdx > 0, 'function_call_output sent upstream');
    assert.equal(received[outIdx]?.item?.call_id, 'call_1');
    assert.equal(JSON.parse(received[outIdx]?.item?.output ?? '{}').ok, true);
    assert.equal(types[outIdx + 1], 'response.create', 'follow-up response requested after response.done');

    const tip = actions.find((a) => a.type === 'unlock_patch_tip');
    assert.ok(tip && tip.type === 'unlock_patch_tip' && tip.targetPlayerId === snap.player.id);
    assert.ok(actions.some((a) => a.type === 'speak' && a.text === 'Lecture one, dear student.'));
    assert.ok(audio.some((c) => c.pcm16Base64 === 'AAAA' && c.npcId === 'prof_compiler'));
    assert.ok(audio.some((c) => c.final === true));

    // Second tip right away: tool refuses, no new unlock reaches the game.
    await sleep(900);
    const before = actions.filter((a) => a.type === 'unlock_patch_tip').length;
    await client.sendPlayerMessage('prof_compiler', 'another tip!', snap);
    await until(() => received.filter((e) => e.item?.type === 'function_call_output').length === 2);
    const second = received.filter((e) => e.item?.type === 'function_call_output')[1];
    const secondOut = JSON.parse(second?.item?.output ?? '{}') as { ok: boolean; error: string; sayInCharacter: string };
    assert.equal(secondOut.ok, false);
    assert.equal(secondOut.error, 'cooldown');
    assert.ok(secondOut.sayInCharacter.length > 10);
    await sleep(100);
    assert.equal(actions.filter((a) => a.type === 'unlock_patch_tip').length, before);

    await client.disconnect();
  } finally {
    relay.kill('SIGTERM');
    upstream.close();
  }
});
