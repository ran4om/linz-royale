#!/usr/bin/env node
/**
 * Talk to an NPC from the terminal, through the same client the game uses.
 *
 *   npm run chat                                         # local fallback, no server
 *   npm run chat -- --url ws://localhost:8787/npc        # through your relay
 *   npm run chat -- --npc mensa_sepp
 *
 * Commands: /npc <id>  /storm  /hurt  /fog  /time <sec>  /quit
 */

import readline from 'node:readline';
import { stdin, stdout } from 'node:process';
import { CORE_NPC_IDS, IN_GAME_WEATHER_PRESETS, RemoteNpcBridgeClient, createDemoSnapshot } from '../dist/index.js';

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

let npc = opt('npc', 'prof_compiler');
let snapshot = createDemoSnapshot();
const client = new RemoteNpcBridgeClient({ url: opt('url', null), logger: null, exposeDebug: false });

client.onStatus((s) => console.log(`  [bridge: ${s}]`));
client.onAction((a) => {
  switch (a.type) {
    case 'speak':
      console.log(`\n  ${a.npcId}${a.emotion ? ` (${a.emotion})` : ''}: ${a.text}`);
      break;
    case 'unlock_patch_tip':
      console.log(`\n  📘 TIP UNLOCKED: ${a.title}\n${a.codeSnippet.replace(/^/gm, '     ')}\n     ${a.explanation}`);
      break;
    default:
      console.log(`  ⚙ ${JSON.stringify(a)}`);
  }
});
client.onAudioChunk((c) => {
  if (c.final) console.log(`  🔊 audio reply finished (${c.responseId})`);
});

await client.connect({ clientId: 'chat-cli', gameVersion: 'chat-cli' });
console.log(`Mode: ${client.mode}. Talking to ${npc}. NPCs: ${CORE_NPC_IDS.join(', ')}. /quit to exit.`);
client.pushWorldSnapshot(snapshot);
await client.startConversation(npc, snapshot.player.id, snapshot);

const rl = readline.createInterface({ input: stdin, output: stdout, prompt: '\nyou> ' });
const interactive = Boolean(stdin.isTTY);
const prompt = () => {
  if (interactive) rl.prompt();
};
prompt();
for await (const raw of rl) {
  const line = raw.trim();
  if (!interactive && line) console.log(`\nyou> ${line}`);
  if (line === '/quit') break;
  if (!line) {
    prompt();
    continue;
  }
  if (line.startsWith('/npc ')) {
    npc = line.slice(5).trim();
    await client.startConversation(npc, snapshot.player.id, snapshot);
  } else if (line === '/storm' || line === '/hurt' || line === '/fog' || line.startsWith('/time ')) {
    if (line === '/storm') snapshot = createDemoSnapshot({ ...snapshot, storm: { ...snapshot.storm, playerInStorm: true, shrinking: true } });
    if (line === '/hurt') snapshot = createDemoSnapshot({ ...snapshot, player: { ...snapshot.player, hp: 18, shield: 0 } });
    if (line === '/fog') snapshot = createDemoSnapshot({ ...snapshot, weather: IN_GAME_WEATHER_PRESETS.syntax_storm_amber });
    if (line.startsWith('/time ')) snapshot = createDemoSnapshot({ ...snapshot, matchTimeSec: Number(line.slice(6)) || 0 });
    client.pushWorldSnapshot(snapshot);
    console.log('  [world updated]');
  } else {
    await client.sendPlayerMessage(npc, line, snapshot);
  }
  await new Promise((r) => setTimeout(r, 600));
  prompt();
}
rl.close();
await client.endConversation(npc, snapshot.player.id);
await new Promise((r) => setTimeout(r, 400));
await client.disconnect();
process.exit(0);
