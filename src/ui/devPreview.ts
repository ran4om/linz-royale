/**
 * UI-only preview harness: `?ui=hud`, `?ui=end`, `?ui=win`, `?ui=lobby-room`.
 * Feeds the screens synthetic data so the UI can be reviewed without the game loop.
 */
import type { HudFrame, NavData, StormState } from '../shared/types';
import { NAV_DATA_URL } from '../shared/constants';
import type { UIManager } from './UIManager';

export async function runUiPreview(ui: UIManager, mode: string): Promise<void> {
  if (mode === 'lobby') return; // the plain start screen, no synthetic data
  if (mode === 'lobby-room') {
    ui.lobby.setRoom(
      {
        code: 'KEPL',
        hostId: 'me',
        players: [
          { id: 'me', callsign: 'kia', ability: 'swarm', ready: true, isHost: true, isBot: false, colorIndex: 0 },
          { id: 'p2', callsign: 'alex', ability: 'kernel_shield', ready: true, isHost: false, isBot: false, colorIndex: 1, ping: 38 },
          { id: 'p3', callsign: 'heisenbug', ability: 'fork_bomb', ready: true, isHost: false, isBot: false, colorIndex: 2, ping: 61 },
        ],
        settings: { duration: 'demo', botFill: 3, seed: 1 },
        status: 'host',
        transport: 'peerjs',
        joinUrl: `${location.origin}/?room=KEPL`,
        createdAt: Date.now(),
      },
      'me',
    );
    return;
  }

  if (mode === 'end' || mode === 'win') {
    ui.setPhase('playing');
    ui.showEnd({
      victory: mode === 'win',
      aliveRemaining: mode === 'win' ? 1 : 3,
      stats: {
        placement: mode === 'win' ? 1 : 4,
        totalPlayers: 8,
        kills: mode === 'win' ? 5 : 2,
        damageDealt: mode === 'win' ? 812 : 344,
        hacks: 2,
        patchesCompiled: mode === 'win' ? 3 : 0,
        survivalTime: mode === 'win' ? 452 : 271,
        eliminatedBy: mode === 'win' ? undefined : 'segfault',
        eliminatedWith: mode === 'win' ? undefined : 'StackTrace DMR · 84 m',
        winnerName: mode === 'win' ? undefined : 'alex',
      },
    });
    return;
  }

  // HUD
  let nav: NavData | null = null;
  try {
    nav = (await (await fetch(NAV_DATA_URL)).json()) as NavData;
    ui.hud.setNavData(nav);
  } catch {
    /* map not built yet */
  }
  ui.setPhase('playing');
  ui.hud.setRoomCode('KEPL');
  if (nav) {
    ui.hud.setHackNodes(
      nav.hackNodes.map((n, i) => ({
        id: n.id,
        type: n.type,
        name: n.name,
        position: [n.x, n.y, n.z],
        radius: 2.5,
        hackTime: 4,
        state: i === 0 ? 'hacking' : i === 2 ? 'owned' : 'idle',
        progress: 0.6,
        effectRadius: 90,
        ownerId: i === 2 ? 'me' : undefined,
      })),
    );
    ui.hud.localOwnerHint = 'me';
  }
  const t0 = performance.now();
  const storm = (t: number): StormState => ({
    phaseIndex: 1,
    stage: 'hold',
    center: [40, 20],
    radius: 260,
    targetCenter: [80, 10],
    targetRadius: 150,
    stageEndsAt: t0 + 42_000,
    dps: 4,
    matchEndsAt: t + 300_000,
  });
  ui.hud.setPings([
    { id: 'e1', position: [150, -10], kind: 'enemy', until: t0 + 60_000 },
    { id: 'e2', position: [60, 60], kind: 'enemy', until: t0 + 60_000 },
    { id: 'n1', position: [-75, 4], kind: 'npc', until: t0 + 600_000 },
  ]);
  const names = ['segfault', 'null_ptr', 'deadlock', 'rubber_duck'];
  let feedI = 0;
  const feedTimer = window.setInterval(() => {
    const k = names[feedI % names.length];
    const v = names[(feedI + 1) % names.length];
    ui.hud.pushKill({
      id: String(feedI),
      t: performance.now(),
      killerName: feedI % 3 === 0 ? 'kia' : k,
      victimId: v,
      victimName: v,
      involvesLocal: feedI % 3 === 0,
      cause: feedI % 4 === 3 ? { kind: 'storm' } : { kind: 'weapon', weaponId: feedI % 2 ? 'stacktrace_dmr' : 'compiler_ar', headshot: feedI % 2 === 1, distance: 40 + feedI * 7 },
    });
    if (feedI % 3 === 0) ui.hud.killConfirm(v, { headshot: true, distance: 84 });
    else ui.hud.hitmarker(feedI % 2 ? 'head' : 'body');
    ui.hud.damageNumber({ x: innerWidth / 2 + 30, y: innerHeight / 2 - 20 }, 18 + feedI * 3, { headshot: feedI % 2 === 1 });
    if (feedI % 2 === 0) ui.hud.damageDirection(((feedI * 70) % 360) * (Math.PI / 180));
    if (feedI === 1) ui.toast({ tone: 'hack', title: 'Wi-Fi tower captured', body: 'Science Park 1 · 3 devices revealed' });
    if (feedI === 2) ui.hud.showSubtitle({ id: 's', npcId: 'prof_compiler', npcKey: 'prof_compiler', npcName: 'Prof. Dr. Compiler', playerId: 'me', kind: 'npc_speech', text: 'Your patch leaks memory. Two of your rivals are hiding in Science Park 3 — go and garbage-collect them.', final: true, t: 0 });
    feedI++;
    if (feedI > 12) window.clearInterval(feedTimer);
  }, 1500);

  const loop = () => {
    const now = performance.now();
    const s = (now - t0) / 1000;
    const health = 55 + 45 * Math.cos(s / 3);
    const frame: HudFrame = {
      t: now,
      health,
      maxHealth: 100,
      shield: Math.max(0, 50 + 25 * Math.sin(s / 2)),
      shieldMax: 75,
      stamina: 0.5 + 0.5 * Math.sin(s),
      sliding: Math.sin(s) > 0.9,
      cpuLoad: 42 + 40 * Math.max(0, Math.sin(s / 4)),
      activePatchCount: 2,
      weapon: { id: 'compiler_ar', ammoInMag: Math.max(0, 30 - (Math.floor(s * 4) % 34)), ammoReserve: 120, fireMode: 'auto', reloading: Math.floor(s * 4) % 34 >= 30, reloadProgress: ((s * 4) % 34 - 30) / 4 },
      slots: ['compiler_ar', 'stacktrace_dmr', 'hotfix_pistol'],
      activeSlot: 0,
      ability: 'swarm',
      abilityCooldownLeft: Math.max(0, 25 - (s % 30)),
      abilityCharges: s % 30 > 25 ? 1 : 0,
      abilityActive: false,
      spread: 1.2 + Math.abs(Math.sin(s * 2)) * 3,
      ads: false,
      cameraMode: 'first',
      position: [20 + 60 * Math.sin(s / 10), 10 + 40 * Math.cos(s / 10)],
      yaw: -s / 4,
      aliveCount: 6,
      kills: 2,
      storm: storm(now),
      stormEdgeDistance: Math.sin(s / 5) > 0.8 ? 12 : -10,
      prompt: Math.sin(s / 2) > 0 ? { kind: 'hack', key: 'E', verb: 'Hack', subject: 'JKU Wi-Fi Tower', progress: (s % 3) / 3 } : { kind: 'pickup', key: 'E', verb: 'Pick up', subject: 'StackTrace DMR', rarity: 'epic' },
      fps: 120,
      pingMs: 34,
    };
    ui.hud.update(frame);
    requestAnimationFrame(loop);
  };
  loop();
}
