import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IN_GAME_WEATHER_PRESETS,
  LocalFallbackProvider,
  createDemoSnapshot,
  detectIntent,
  sanitizeNpcAction,
  type NpcAction,
} from '../src/index.js';

function setup(clockStart = 0) {
  let clock = clockStart;
  const provider = new LocalFallbackProvider({ latencyMs: 0, now: () => clock, random: () => 0 });
  const actions: NpcAction[] = [];
  provider.onAction((a) => actions.push(a));
  return {
    provider,
    actions,
    advance: (s: number) => (clock += s),
    take: () => actions.splice(0, actions.length),
  };
}

const speech = (as: NpcAction[]) => as.filter((a) => a.type === 'speak').map((a) => (a.type === 'speak' ? a.text : ''));

test('intent detection: weather, real weather, storm, tips, word boundaries', () => {
  assert.equal(detectIntent("what's the weather like?"), 'weather');
  assert.equal(detectIntent('Wie ist das Wetter?'), 'weather');
  assert.equal(detectIntent('what is the real weather in Linz right now?'), 'real_weather');
  assert.equal(detectIntent('when is the storm closing'), 'storm');
  assert.equal(detectIntent('teach me something'), 'tip');
  assert.equal(detectIntent('when is your next tip?'), 'tip_timer');
  assert.equal(detectIntent('where is the tram stop'), 'directions', '"tram" must not match "ram"');
  assert.equal(detectIntent('I need RAM'), 'supply');
  assert.equal(detectIntent('which turret should I hack'), 'hack');
});

test('weather answers use IN-GAME weather', async () => {
  const { provider, take } = setup();
  const snap = createDemoSnapshot({ weather: IN_GAME_WEATHER_PRESETS.syntax_storm_amber });
  await provider.sendPlayerMessage('mensa_sepp', 'how is the weather?', snap);
  const [line] = speech(take());
  assert.ok(line);
  assert.match(line, /syntax-storm/);
  assert.match(line, /55 km\/h/);
});

test('real-world weather questions are deflected to the campus forecast', async () => {
  const { provider, take } = setup();
  await provider.sendPlayerMessage('pond_dj', 'what is the actual weather outside in Linz?', createDemoSnapshot());
  const [line] = speech(take());
  assert.ok(line);
  assert.match(line, /campus forecast/i);
  assert.match(line, /Danube fog/);
});

test('Prof. Compiler: tip, then 5-minute refusal, then next tip', async () => {
  const { provider, take, advance } = setup(100);
  const snap = createDemoSnapshot();

  await provider.startConversation('prof_compiler', snap.player.id, snap);
  assert.match(speech(take()).join(' '), /lecture is available/i);

  await provider.sendPlayerMessage('prof_compiler', 'Professor, give me a tip!', snap);
  const first = take();
  const unlock = first.find((a) => a.type === 'unlock_patch_tip');
  assert.ok(unlock && unlock.type === 'unlock_patch_tip');
  assert.equal(unlock.tipId, 'tip_on_hit');
  assert.equal(unlock.targetPlayerId, snap.player.id);
  assert.match(unlock.codeSnippet, /ON hit/);

  advance(30);
  await provider.sendPlayerMessage('prof_compiler', 'another tip please', snap);
  const refused = take();
  assert.equal(refused.some((a) => a.type === 'unlock_patch_tip'), false);
  assert.match(speech(refused).join(' '), /4:30/);
  assert.ok(refused.some((a) => a.type === 'emote' && a.emote === 'facepalm'));

  // Banter still works during the cooldown.
  await provider.sendPlayerMessage('prof_compiler', 'what is the weather?', snap);
  assert.match(speech(take()).join(' '), /Danube fog/);

  advance(270);
  await provider.sendPlayerMessage('prof_compiler', 'teach me the next lesson', snap);
  const second = take().find((a) => a.type === 'unlock_patch_tip');
  assert.ok(second && second.type === 'unlock_patch_tip');
  assert.equal(second.tipId, 'tip_if_dist');
});

test('other NPCs redirect tip requests to Prof. Compiler with a map ping', async () => {
  const { provider, take } = setup();
  await provider.sendPlayerMessage('pond_dj', 'can you teach me patchlang?', createDemoSnapshot());
  const out = take();
  assert.match(speech(out).join(' '), /Prof\. Compiler/);
  const ping = out.find((a) => a.type === 'ping_map');
  assert.ok(ping && ping.type === 'ping_map' && ping.landmark === 'kepler');
});

test('storm question pings the safe zone and warns when the player is in the storm', async () => {
  const { provider, take } = setup();
  const snap = createDemoSnapshot({
    player: { position: [-200, 0, -10] },
    storm: { playerInStorm: true, safeCenter: [40, 30], safeRadiusM: 100 },
  });
  await provider.sendPlayerMessage('sysadmin_heli', 'where is the storm going?', snap);
  const out = take();
  const say = out.find((a) => a.type === 'speak');
  assert.ok(say && say.type === 'speak');
  assert.equal(say.emotion, 'urgent');
  assert.match(say.text, /IN the storm/);
  assert.match(say.text, /east/);
  const ping = out.find((a) => a.type === 'ping_map');
  assert.ok(ping && ping.type === 'ping_map');
  assert.deepEqual([ping.x, ping.z], [40, 30]);
});

test('Mensa-Sepp grants an espresso once, then is rate-limited', async () => {
  const { provider, take } = setup();
  const snap = createDemoSnapshot({ player: { hp: 30 } });
  await provider.sendPlayerMessage('mensa_sepp', "I'm hurt, espresso please", snap);
  const grant = take().find((a) => a.type === 'grant_supply');
  assert.ok(grant && grant.type === 'grant_supply');
  assert.equal(grant.item, 'espresso_heal');

  await provider.sendPlayerMessage('mensa_sepp', 'another espresso?', snap);
  const again = take();
  assert.equal(again.some((a) => a.type === 'grant_supply'), false);
  assert.match(speech(again).join(' '), /one per customer/);
});

test('Heli gives RAM; directions ping the right landmark; DJ fires confetti', async () => {
  const { provider, take } = setup();
  const snap = createDemoSnapshot();
  await provider.sendPlayerMessage('sysadmin_heli', 'got any RAM for my patches?', snap);
  const ram = take().find((a) => a.type === 'grant_supply');
  assert.ok(ram && ram.type === 'grant_supply' && ram.item === 'ram_module');

  await provider.sendPlayerMessage('mensa_sepp', 'where is the TNF tower?', snap);
  const ping = take().find((a) => a.type === 'ping_map');
  assert.ok(ping && ping.type === 'ping_map' && ping.landmark === 'tnf');

  await provider.sendPlayerMessage('pond_dj', 'play some music!', snap);
  const fx = take().find((a) => a.type === 'trigger_campus_flavor');
  assert.ok(fx && fx.type === 'trigger_campus_flavor' && fx.effect === 'confetti_burst');
});

test('every action the fallback emits passes the contract validator', async () => {
  const { provider, take } = setup();
  const snap = createDemoSnapshot();
  const prompts = ['hi', 'weather?', 'storm', 'tip', 'heal me', 'hack', 'my weapon?', 'where is the mensa', 'party', 'thanks', 'bye'];
  for (const npc of ['prof_compiler', 'mensa_sepp', 'sysadmin_heli', 'pond_dj']) {
    await provider.startConversation(npc, snap.player.id, snap);
    for (const p of prompts) await provider.sendPlayerMessage(npc, p, snap);
  }
  const all = take();
  assert.ok(all.length > 40);
  for (const a of all) assert.deepEqual(sanitizeNpcAction(a), a, `invalid action ${JSON.stringify(a)}`);
});
