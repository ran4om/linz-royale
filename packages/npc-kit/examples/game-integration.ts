/**
 * How the main game wires the kit. Typechecked with the package, not executed.
 * Copy into the game's `src/npc/` and replace the `GameHooks` stubs with real calls.
 */

import {
  RemoteNpcBridgeClient,
  TeacherCooldownGate,
  IN_GAME_WEATHER_PRESETS,
  npcActionToDialogueEvent,
  snapshotFromGameWorld,
  type GameWorldLike,
  type NpcAction,
  type NpcId,
  type WorldContextSnapshot,
} from '../src/index.js';

/** What the game provides. All stubs here. */
export interface GameHooks {
  getWorld(): GameWorldLike;
  showSubtitle(npcName: string, text: string): void;
  playNpcAnimation(npcId: NpcId, anim: string): void;
  addMapPing(x: number, z: number, label: string, durationSec: number): void;
  giveItem(playerId: string, item: string): boolean;
  addTipCard(tip: { id: string; title: string; code: string; explanation: string }): void;
  campusEffect(effect: string, landmark: string, message?: string): void;
  queueNpcAudio(npcId: NpcId, pcm16Base64: string, final: boolean): void;
}

export function createNpcSystem(game: GameHooks) {
  // ?npcUrl=wss://alex-relay.example/npc  -> remote; otherwise local fallback.
  const npc = RemoteNpcBridgeClient.fromLocation();

  // The game keeps its own copy of the Teacher gate for the HUD timer and as the final authority.
  const teacherGate = new TeacherCooldownGate({ now: () => performance.now() / 1000 });

  const snapshot = (): WorldContextSnapshot => {
    const world = game.getWorld();
    return snapshotFromGameWorld(world, {
      weather: IN_GAME_WEATHER_PRESETS.danube_fog,
      teacherCooldown: teacherGate.status(world.localPlayerId),
    });
  };

  // Supplies: the game is authoritative. Here: max one item per 60 s, whatever the server says.
  let lastSupplyAt = -Infinity;

  npc.onAction((a: NpcAction) => {
    const s = snapshot();
    const dlg = npcActionToDialogueEvent(a, { npcId: 'prof_compiler', playerId: s.player.id });
    switch (a.type) {
      case 'speak':
        game.showSubtitle(dlg?.npcName ?? a.npcId, a.text);
        if (a.audioBase64Pcm16) game.queueNpcAudio(a.npcId, a.audioBase64Pcm16, true);
        break;
      case 'emote':
        game.playNpcAnimation(a.npcId, a.emote);
        break;
      case 'ping_map':
        game.addMapPing(a.x, a.z, a.label, a.durationSec);
        break;
      case 'grant_supply': {
        const t = performance.now() / 1000;
        if (a.targetPlayerId === s.player.id && t - lastSupplyAt >= 60 && game.giveItem(a.targetPlayerId, a.item)) {
          lastSupplyAt = t;
        }
        break;
      }
      case 'unlock_patch_tip': {
        // Double-check the 5-minute contract locally; ignore anything the gate refuses.
        const r = teacherGate.tryUnlock(a.targetPlayerId);
        if (r.ok) game.addTipCard({ id: a.tipId, title: a.title, code: a.codeSnippet, explanation: a.explanation });
        break;
      }
      case 'trigger_campus_flavor':
        game.campusEffect(a.effect, a.landmark, a.message);
        break;
    }
  });

  npc.onAudioChunk((c) => game.queueNpcAudio(c.npcId, c.pcm16Base64, c.final === true));

  return {
    start: () => npc.connect({ clientId: game.getWorld().localPlayerId, gameVersion: 'linz-royale' }),
    /** Call ~1 Hz from the game loop. */
    tick: () => npc.pushWorldSnapshot(snapshot()),
    talk: (npcId: NpcId) => npc.startConversation(npcId, game.getWorld().localPlayerId, snapshot()),
    say: (npcId: NpcId, text: string) => npc.sendPlayerMessage(npcId, text, snapshot()),
    leave: (npcId: NpcId) => npc.endConversation(npcId, game.getWorld().localPlayerId),
    teacherStatus: () => teacherGate.status(game.getWorld().localPlayerId),
    client: npc,
  };
}
