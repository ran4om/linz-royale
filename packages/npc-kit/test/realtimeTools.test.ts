import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SupplyRateLimiter,
  TeacherCooldownGate,
  buildFunctionCallOutputEvents,
  buildRealtimeSessionConfig,
  createDemoSnapshot,
  handleRealtimeToolCall,
  parseServerMessage,
  sanitizeNpcAction,
  snapshotFromGameWorld,
  toolsForNpc,
  type ToolCallContext,
} from '../src/index.js';

function ctx(npcId: string, nowSec = 0): ToolCallContext {
  return {
    npcId,
    playerId: 'p1',
    snapshot: createDemoSnapshot(),
    teacherGate: new TeacherCooldownGate(),
    supplyLimiter: new SupplyRateLimiter(),
    nowSec,
  };
}

test('session.update has persona, in-game weather rule, voice and per-NPC tools', () => {
  const ev = buildRealtimeSessionConfig('prof_compiler', createDemoSnapshot());
  assert.equal(ev.type, 'session.update');
  assert.equal(ev.session.type, 'realtime');
  assert.equal(ev.session.audio.output.voice, 'sage');
  assert.deepEqual(ev.session.audio.input.format, { type: 'audio/pcm', rate: 24000 });
  assert.match(ev.session.instructions, /IN-GAME weather/);
  assert.match(ev.session.instructions, /Danube fog/);
  const names = ev.session.tools.map((t) => t.name);
  assert.ok(names.includes('teach_programming_tip'));
  assert.ok(!names.includes('grant_player_supply'));

  const dj = toolsForNpc('pond_dj').map((t) => t.name);
  assert.ok(!dj.includes('teach_programming_tip') && !dj.includes('grant_player_supply'));
  const sepp = toolsForNpc('mensa_sepp').find((t) => t.name === 'grant_player_supply');
  assert.deepEqual((sepp?.parameters.properties.item as { enum: string[] }).enum, ['espresso_heal', 'ammo_pack']);
  assert.throws(() => buildRealtimeSessionConfig('nobody', createDemoSnapshot()));
});

test('teach_programming_tip enforces the 5-minute cooldown', () => {
  const c = ctx('prof_compiler', 0);
  const call = { name: 'teach_programming_tip', arguments: '{}', call_id: 'c1' };
  const a = handleRealtimeToolCall(call, c);
  assert.equal(a.ok, true);
  assert.equal(a.actions[0]?.type, 'unlock_patch_tip');

  const b = handleRealtimeToolCall(call, { ...c, nowSec: 120 });
  assert.equal(b.ok, false);
  assert.equal(b.actions.length, 0);
  assert.equal(b.output.remainingSec, 180);
  assert.equal(typeof b.output.sayInCharacter, 'string');

  assert.equal(handleRealtimeToolCall(call, { ...c, nowSec: 300 }).ok, true);
});

test('tools respect NPC permissions and validate arguments', () => {
  const tipFromDj = handleRealtimeToolCall({ name: 'teach_programming_tip', arguments: '', call_id: 'x' }, ctx('pond_dj'));
  assert.equal(tipFromDj.ok, false);
  assert.equal(tipFromDj.output.error, 'not_allowed_for_this_npc');

  const wrongItem = handleRealtimeToolCall(
    { name: 'grant_player_supply', arguments: '{"item":"ram_module","reason":"x"}', call_id: 'x' },
    ctx('mensa_sepp'),
  );
  assert.equal(wrongItem.output.error, 'item_not_offered');

  const badJson = handleRealtimeToolCall({ name: 'ping_campus_landmark', arguments: '{not json', call_id: 'x' }, ctx('pond_dj'));
  assert.equal(badJson.ok, false);

  const ping = handleRealtimeToolCall(
    { name: 'ping_campus_landmark', arguments: '{"landmark":"Teich","label":"Ducks","duration_sec":999}', call_id: 'x' },
    ctx('pond_dj'),
  );
  assert.equal(ping.ok, true);
  const act = ping.actions[0];
  assert.ok(act && act.type === 'ping_map');
  assert.equal(act.landmark, 'pond');
  assert.equal(act.durationSec, 30);

  const unknown = handleRealtimeToolCall({ name: 'launch_nukes', arguments: '{}', call_id: 'x' }, ctx('pond_dj'));
  assert.equal(unknown.output.error, 'unknown_tool');

  const world = handleRealtimeToolCall({ name: 'get_world_context', arguments: '{}', call_id: 'x' }, ctx('mensa_sepp'));
  assert.equal(world.ok, true);
  assert.ok(JSON.stringify(world.output).includes('danube_fog'));
});

test('function_call_output events match the Realtime API shape', () => {
  const [item, resp] = buildFunctionCallOutputEvents('call_9', { ok: true });
  assert.deepEqual(item, {
    type: 'conversation.item.create',
    item: { type: 'function_call_output', call_id: 'call_9', output: '{"ok":true}' },
  });
  assert.deepEqual(resp, { type: 'response.create' });
});

test('sanitizeNpcAction rejects junk and clamps long fields', () => {
  assert.equal(sanitizeNpcAction({ type: 'grant_supply', targetPlayerId: 'p', item: 'rocket_launcher', reason: 'x' }), null);
  assert.equal(sanitizeNpcAction({ type: 'speak', npcId: 'x' }), null);
  assert.equal(sanitizeNpcAction('nope'), null);
  const long = sanitizeNpcAction({ type: 'speak', npcId: 'pond_dj', text: 'a'.repeat(5000) });
  assert.ok(long && long.type === 'speak' && long.text.length === 600);
  assert.equal(parseServerMessage('{"v":1,"kind":"action","action":{"type":"emote","npcId":"x","emote":"moonwalk"}}'), null);
  assert.equal(parseServerMessage('not json'), null);
});

test('snapshotFromGameWorld maps the game digest', () => {
  const snap = snapshotFromGameWorld({
    t: 200_000,
    localPlayerId: 'me',
    players: [
      {
        id: 'me',
        callsign: 'rubber_duck',
        health: 80,
        shield: 50,
        position: [-70, 0, 5],
        ability: 'swarm',
        weapons: [{ weaponId: 'race_smg' }, null, null],
        activeSlot: 0,
        cpuLoad: 30,
        activePatches: ['a'],
        hacks: 2,
        kills: 1,
      },
      { id: 'b', callsign: 'heisenbug', health: 100, shield: 0, position: [0, 0, 0], ability: 'swarm', weapons: [null, null, null], activeSlot: 0, cpuLoad: 0, activePatches: [], hacks: 0, kills: 0 },
    ],
    aliveCount: 7,
    storm: { phaseIndex: 1, stage: 'hold', center: [0, 0], radius: 300, targetCenter: [40, 30], targetRadius: 180, stageEndsAt: 230_000 },
    hackNodes: [{ id: 'turret_kepler', type: 'turret', name: 'Kepler Plaza Defense', position: [-90, 0, 70], ownerId: 'b' }],
    killFeed: [{ t: 190_000, killerName: 'heisenbug', victimName: 'null_ptr' }],
    elapsed: 200,
    remaining: 280,
  });
  assert.equal(snap.maxMatchSec, 480);
  assert.equal(snap.player.activeWeapon, 'race_smg');
  assert.equal(snap.storm.nextShrinkSec, 30);
  assert.deepEqual(snap.storm.safeCenter, [40, 30]);
  assert.equal(snap.storm.playerInStorm, false);
  assert.equal(snap.campusNodes[0]?.hackedBy, 'heisenbug');
  assert.equal(snap.nearbyEvents[0]?.timeSec, 190);
});

test('resolveLandmark: ids, names, aliases, accents, no substring false positives', async () => {
  const { resolveLandmark } = await import('../src/index.js');
  assert.equal(resolveLandmark('Kepler Gebäude')?.id, 'kepler');
  assert.equal(resolveLandmark('keplergebaude')?.id ?? null, null);
  assert.equal(resolveLandmark('the tnf tower')?.id, 'tnf');
  assert.equal(resolveLandmark('Schloss')?.id, 'castle');
  assert.equal(resolveLandmark('teichwerk')?.id, 'teichwerk');
  assert.equal(resolveLandmark('Teich')?.id, 'pond');
  assert.equal(resolveLandmark('split'), null);
  assert.equal(resolveLandmark(''), null);
});
