import * as THREE from 'three';
import { AudioEngine } from './assets/AudioEngine';
import { createWeaponInventory } from './game/CombatSystem';
import { GameEngine } from './game/GameEngine';
import { NetworkManager, type SnapshotEvent } from './net/NetworkManager';
import { readRoomFromUrl } from './ui/LobbyUI';
import { UIManager, type EndScreenResult } from './ui/UIManager';
import { LIGHTING, NAV_DATA_URL, NET, PLAYER } from './shared/constants';
import type { ContextPrompt, HackNode, HitEvent, MatchPhase, MatchSettings, MinimapPing, PlayerInputFrame, PlayerState, RemotePlayerSnapshot, Vec3, WeaponSlot } from './shared/types';
import { MapLoader } from './world/MapLoader';
import { PatchEngine, type PatchRuntimeContext } from './scripting/PatchEngine';
import { PatchDeckUI } from './scripting/PatchDeckUI';
import { CityHackSystem, type HackPlayerView } from './hacking/CityHackSystem';
import { HackMiniGameUI } from './hacking/HackMiniGameUI';
import { NpcBridge } from './npc/NpcBridge';
import { NpcDialogueUI } from './npc/NpcDialogueUI';

/** Runtime composition root. UI is a view, while this module owns the world, loop, input and transport. */
const sceneRoot = document.getElementById('scene-root');
const uiRoot = document.getElementById('ui-root');
if (!sceneRoot || !uiRoot) throw new Error('LINZ://ROYALE requires #scene-root and #ui-root');

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(78, 1, 0.1, 1800);
camera.position.set(105, 92, 130);
camera.lookAt(0, 0, 0);
let renderer: THREE.WebGLRenderer | null = null;
try {
  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = LIGHTING.exposure;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = true;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, window.innerWidth < 768 ? 1.0 : 1.25));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.domElement.className = 'scene-canvas';
  sceneRoot.appendChild(renderer.domElement);
} catch (error) {
  console.warn('WebGL renderer unavailable; running UI-only mode.', error);
}

const audio = new AudioEngine();
const mapLoader = new MapLoader(scene, NAV_DATA_URL, renderer ?? undefined);
let mapReady = false;
let mapError: string | null = null;
let net: NetworkManager | null = null;
let game: GameEngine | null = null;
let phase: MatchPhase = 'lobby';
let activeSettings: MatchSettings | null = null;
let countdownEndsAt = 0;
let lastFrame = performance.now();
let lastInputSentAt = 0;
let inputSeq = 0;
let snapshotAccumulator = 0;
let previousAlive = true;
let spectateIndex = 0;
let muted = false;
let lastStormPhase = -1;
let matchEndBroadcast = false;
let patchEngine: PatchEngine | null = null;
let patchDeckUI: PatchDeckUI | null = null;
let cityHackSystem: CityHackSystem | null = null;
let hackMiniGameUI: HackMiniGameUI | null = null;
let npcBridge: NpcBridge | null = null;
let npcDialogueUI: NpcDialogueUI | null = null;
let revealedPings = new Map<string, number>();
const keys = new Set<string>();
let mouseDown = false;
let adsDown = false;
let pendingJump = false;
let pendingReload = false;
let pendingInteract = false;
let pendingAbility = false;

const ui = new UIManager(uiRoot, {
  onPlaySolo: (profile, settings) => { void startSolo(profile.callsign, profile.ability, settings); },
  onCreateRoom: (profile, settings) => { void createRoom(profile.callsign, profile.ability, settings); },
  onJoinRoom: (code, profile) => { void joinRoom(code, profile.callsign, profile.ability); },
  onProfileChange: (profile) => { if (net?.mode === 'client') net.sendMessage({ type: 'lobby_update', callsign: profile.callsign, ability: profile.ability }); },
  onSettingsChange: (settings) => { activeSettings = settings; if (net?.mode === 'host') net.updateSettings(settings); },
  onStartMatch: (settings) => { if (net?.mode === 'host') void startHostedMatch(settings); },
  onLeaveRoom: () => { closeNetwork(); ui.lobby.setRoom(null); ui.hud.setRoomCode(null); },
  onResume: () => { void audio.unlock(); },
  onQuitToLobby: () => returnToLobby(),
  onPlayAgain: () => { const p = ui.lobby.getProfile(); void startSolo(p.callsign, p.ability, ui.lobby.getSettings()); },
  onReturnToLobby: () => returnToLobby(),
  onSpectate: () => spectateCurrent(),
  onStopSpectating: () => game?.setSpectateTarget(undefined),
  onSpectateNext: () => spectateNext(),
});

ui.bindPointerLock(renderer?.domElement ?? sceneRoot);
ui.hud.setProjector((world: Vec3) => {
  const point = new THREE.Vector3(...world).project(camera);
  return { x: (point.x * 0.5 + 0.5) * window.innerWidth, y: (-point.y * 0.5 + 0.5) * window.innerHeight, visible: point.z >= -1 && point.z <= 1 };
});

function closeNetwork(): void { net?.close(); net = null; }

function modalOpen(): boolean {
  return !!patchDeckUI?.isOpen() || !!hackMiniGameUI?.isOpen() || !!npcDialogueUI?.isOpen();
}

function resumePointerLock(): void {
  if (phase === 'playing' && !modalOpen() && game?.getLocalPlayer()?.alive && renderer?.domElement.requestPointerLock) {
    renderer.domElement.requestPointerLock().catch(() => undefined);
  }
}

function clearMatchSubsystems(): void {
  patchDeckUI?.destroy();
  hackMiniGameUI?.destroy();
  npcDialogueUI?.destroy();
  cityHackSystem?.dispose();
  patchDeckUI = null;
  hackMiniGameUI = null;
  npcDialogueUI = null;
  cityHackSystem = null;
  npcBridge?.reset();
  npcBridge = null;
  patchEngine = null;
  revealedPings.clear();
}

function patchContext(): PatchRuntimeContext | undefined {
  const local = game?.getLocalPlayer();
  if (!local || !game) return undefined;
  const enemy = game.getPlayers()
    .filter((p) => p.alive && p.id !== local.id)
    .map((p) => ({ p, d: distanceTo(local.position, p.position) }))
    .sort((a, b) => a.d - b.d)[0];
  const weapon = local.weapons[local.activeSlot];
  return {
    hp: local.health,
    maxHp: local.maxHealth,
    shield: local.shield,
    shieldMax: local.shieldMax,
    ads: local.ads,
    moving: Math.hypot(local.velocity[0], local.velocity[2]) > 0.1,
    sprinting: local.sprinting,
    crouching: local.crouching,
    sliding: local.sliding,
    airborne: !local.grounded,
    reloading: local.reloading,
    dist: enemy?.d ?? Infinity,
    enemiesNear: game.getPlayers().filter((p) => p.alive && p.id !== local.id && distanceTo(local.position, p.position) <= 40).length,
    ammo: weapon ? weapon.ammoInMag / Math.max(1, weapon.ammoInMag + weapon.ammoReserve) : 0,
    mag: weapon?.ammoInMag,
    kills: local.kills,
    weapon: weapon?.weaponId,
    abilityReady: local.abilityCooldownLeft <= 0,
    time: (Date.now() - local.spawnedAt) / 1000,
  };
}

function applyDamage(target: PlayerState, amount: number): void {
  const absorbed = Math.min(target.shield, Math.max(0, amount));
  target.shield -= absorbed;
  target.health = Math.max(0, target.health - Math.max(0, amount) + absorbed);
  if (target.health <= 0) {
    target.alive = false;
    target.eliminatedAt = Date.now();
  }
}

function addPing(id: string, position: Vec3, kind: MinimapPing['kind'], until: number, label?: string): void {
  ui.hud.addPing({ id, position: [position[0], position[2]], kind, until, label });
}

function wireNetwork(manager: NetworkManager): void {
  manager.onLobbyChange((lobby) => { ui.lobby.setRoom(lobby, manager.localPlayerId); ui.hud.setRoomCode(lobby.code); activeSettings = lobby.settings; });
  manager.onMatchStart((message) => {
    // NetworkManager emits the host's own match_start synchronously. The host
    // already has the authoritative simulation, so avoid rebuilding it twice.
    if (manager.mode === 'host' && (phase === 'countdown' || phase === 'playing')) return;
    activeSettings = message.settings;
    void startMapIfNeeded().then(() => startSimulation(message.settings, manager.localPlayerId, message.players, message.startsAt));
  });
  manager.onMatchEnd((message) => {
    const local = game?.getLocalPlayer();
    if (!local) return;
    const placement = message.placements.find((p) => p.id === manager.localPlayerId)?.placement ?? 1;
    finishMatch(message.winnerId === manager.localPlayerId, placement, message.placements.length || game?.players.size || 1);
  });
  manager.onSnapshot((snapshot) => applySnapshot(snapshot));
  manager.onClientMessage((peerId, message) => {
    if (manager.mode !== 'host' || !game) return;
    if (message.type === 'hack_update' && cityHackSystem) {
      if (message.node.progress >= 1) {
        const method = (message.node as HackNode & { method?: 'exploit' | 'bruteforce' }).method ?? 'bruteforce';
        cityHackSystem.completeHack(message.node.id, peerId, method);
        return;
      }
      cityHackSystem.applyRemoteNode(message.node);
      return;
    }
    const remote = game.players.get(peerId);
    if (!remote) return;
    if (message.type === 'input') {
      remote.yaw = message.frame.yaw;
      remote.pitch = message.frame.pitch;
      remote.crouching = (message.frame.buttons & 2) !== 0;
      remote.sprinting = (message.frame.buttons & 4) !== 0;
      remote.ads = (message.frame.buttons & 16) !== 0;
      // The host owns remote simulation. Apply the client's input to the
      // authoritative state immediately so snapshots carry real movement.
      const moveX = THREE.MathUtils.clamp(message.frame.move[0], -1, 1);
      const moveZ = THREE.MathUtils.clamp(message.frame.move[1], -1, 1);
      const length = Math.hypot(moveX, moveZ);
      if (length > 0.01 && remote.alive) {
        const speed = remote.sprinting ? PLAYER.sprintSpeed : remote.crouching ? PLAYER.crouchSpeed : PLAYER.walkSpeed;
        const local = new THREE.Vector3(moveX / length, 0, -moveZ / length).applyAxisAngle(new THREE.Vector3(0, 1, 0), remote.yaw);
        const step = 1 / NET.inputHz;
        remote.velocity[0] = local.x * speed;
        remote.velocity[2] = local.z * speed;
        remote.position[0] += remote.velocity[0] * step;
        remote.position[2] += remote.velocity[2] * step;
      } else {
        remote.velocity[0] = 0;
        remote.velocity[2] = 0;
      }
      if (message.frame.buttons & 128) game.abilities.cast(remote, game.getPlayers());
    } else if (message.type === 'fire') {
      const hits = game.combat.fire(remote, message.origin, message.dir, game.getPlayers().map((state) => ({ state })));
      for (const hit of hits) manager.broadcastMessage({ type: 'hit', hit });
    } else if (message.type === 'ability_cast') {
      game.abilities.cast(remote, game.getPlayers(), message.target ? new THREE.Vector3(...message.target) : undefined);
    } else if (message.type === 'hack_start') {
      cityHackSystem?.startHack(message.nodeId, peerId);
    } else if (message.type === 'hack_cancel') {
      cityHackSystem?.cancelHack(message.nodeId, peerId, 'remote cancel');
    }
  });
  manager.onHit((hit) => handleHit(hit, false));
  manager.onKillFeed((entry) => ui.hud.pushKill(entry));
  manager.onLootUpdate((loot) => { if (game && loot.length && game.getWorldSnapshot().loot.length === 0) ui.toast({ tone: 'info', title: 'Loot manifest synced', body: `${loot.length} drops on campus` }); });
  manager.onHackUpdate((node) => { cityHackSystem?.applyRemoteNode(node); ui.hud.setHackNodes(cityHackSystem?.getNodes() ?? [node]); });
  manager.onNpcDialogue((event) => ui.hud.showSubtitle(event));
  manager.onToast((toast) => ui.toast(toast));
}

function makeNetwork(mode: 'solo' | 'host' | 'client', callsign: string, ability: PlayerState['ability'], settings: MatchSettings): NetworkManager {
  closeNetwork();
  const manager = new NetworkManager({ mode, callsign, ability, settings });
  net = manager;
  wireNetwork(manager);
  return manager;
}

/** Build deterministic remote player state before the host starts its
 * authoritative simulation. Previously the host only started itself and bots,
 * so a joined client had no state to control and was omitted from snapshots. */
function makeRemotePlayerStates(manager: NetworkManager): PlayerState[] {
  const spawns = mapLoader.getNavData().spawnPoints;
  return (manager.lobby?.players ?? [])
    .filter((player) => !player.isBot && player.id !== manager.localPlayerId)
    .map((player, index) => {
      const spawn = spawns[index + 1] ?? spawns[0];
      const position: Vec3 = spawn ? [spawn.x, spawn.y, spawn.z] : [0, 0, 0];
      return {
        id: player.id,
        callsign: player.callsign,
        isBot: false,
        isLocal: false,
        colorIndex: player.colorIndex,
        position,
        velocity: [0, 0, 0],
        yaw: 0,
        pitch: 0,
        health: PLAYER.maxHealth,
        maxHealth: PLAYER.maxHealth,
        shield: PLAYER.spawnShield,
        shieldMax: PLAYER.spawnShield,
        stamina: 1,
        alive: true,
        crouching: false,
        sliding: false,
        sprinting: false,
        ads: false,
        grounded: true,
        cameraMode: 'third',
        ability: player.ability,
        abilityCooldownLeft: 0,
        abilityCharges: 1,
        weapons: [createWeaponInventory('compiler_ar'), null, null],
        activeSlot: 0,
        reloading: false,
        cpuLoad: 0,
        activePatches: [],
        kills: 0,
        damageDealt: 0,
        hacks: 0,
        patchesCompiled: 0,
        spawnedAt: Date.now(),
      };
    });
}

async function createRoom(callsign: string, ability: PlayerState['ability'], settings: MatchSettings): Promise<void> {
  try { const lobby = await makeNetwork('host', callsign, ability, settings).hostRoom(); activeSettings = lobby.settings; ui.toast({ tone: 'success', title: `Room ${lobby.code} open`, body: 'Share the QR or four-letter code.' }); }
  catch (error) { ui.toast({ tone: 'danger', title: 'Could not open room', body: error instanceof Error ? error.message : String(error) }); }
}

async function joinRoom(code: string, callsign: string, ability: PlayerState['ability']): Promise<void> {
  try { await makeNetwork('client', callsign, ability, ui.lobby.getSettings()).joinRoom(code); }
  catch (error) { ui.toast({ tone: 'danger', title: 'Could not join room', body: error instanceof Error ? error.message : String(error) }); }
}

async function startSolo(callsign: string, ability: PlayerState['ability'], settings: MatchSettings): Promise<void> {
  const soloSettings = { ...settings, botFill: Math.max(1, Math.min(7, settings.botFill || 5)) };
  const manager = makeNetwork('solo', callsign, ability, soloSettings);
  activeSettings = soloSettings;
  await startMapIfNeeded();
  startSimulation(soloSettings, manager.localPlayerId, [], Date.now());
}

async function startHostedMatch(settings: MatchSettings): Promise<void> {
  if (!net || net.mode !== 'host') return;
  await startMapIfNeeded();
  startSimulation(settings, net.localPlayerId, makeRemotePlayerStates(net), Date.now() + NET.countdownSeconds * 1000);
  net.startMatch(game?.getPlayers() ?? [], game?.loot.items ?? [], deriveHackNodes(), settings, countdownEndsAt);
}

function deriveHackNodes(): HackNode[] {
  return mapLoader.getNavData().hackNodes.map((node) => ({ id: node.id, type: node.type, name: node.name, position: [node.x, node.y, node.z], radius: 3, hackTime: 4, state: 'idle', progress: 0, effectRadius: 90 }));
}

function wireMatchSubsystems(localId: string, ability: PlayerState['ability']): void {
  clearMatchSubsystems();
  patchEngine = new PatchEngine({ ownerId: localId, abilityId: ability });
  patchEngine.onChange(() => {
    const local = game?.getLocalPlayer();
    if (!local || !patchEngine) return;
    local.cpuLoad = patchEngine.getCpuLoad();
    local.activePatches = patchEngine.getActivePatchIds();
    local.patchesCompiled = patchEngine.compiledCount;
    game?.applyPatchModifiers(local.id, patchEngine.getModifiers(patchContext()));
  });
  patchDeckUI = new PatchDeckUI({
    engine: patchEngine,
    parent: uiRoot ?? undefined,
    toggleKeys: ['KeyC', 'Tab'],
    canOpen: () => phase === 'playing' && !!game?.getLocalPlayer()?.alive && !hackMiniGameUI?.isOpen() && !npcDialogueUI?.isOpen(),
    releasePointerLock: true,
    audio: { playCompileSuccess: () => audio.playCompileSuccess(), playSyntaxError: () => audio.playSyntaxError(), playHackKey: () => audio.playHackKey() },
    getRuntimeContext: patchContext,
    onOpenChange: (open) => { if (!open) resumePointerLock(); },
    onDeploy: (program) => { net?.sendMessage({ type: 'patch_apply', patch: program }); },
    onRevert: (patchId) => { net?.sendMessage({ type: 'patch_revert', patchId }); },
    onToast: (toast) => ui.toast(toast),
  });

  cityHackSystem = new CityHackSystem({
    scene,
    nodes: mapLoader.getNavData().hackNodes,
    localPlayerId: localId,
    authority: net?.mode !== 'client',
    callbacks: {
      onRevealEnemies: (event) => {
        if (!game) return;
        for (const id of event.enemyIds) {
          const target = game.players.get(id);
          if (!target) continue;
          target.revealedUntil = event.until;
          revealedPings.set(id, event.until);
          addPing(`reveal-${id}`, target.position, 'enemy', event.until, 'REVEALED');
        }
      },
      onTurretShot: (event) => {
        const target = game?.players.get(event.targetId);
        if (target?.alive) applyDamage(target, event.damage);
        if (target) ui.hud.damageNumber({ x: event.to[0], y: event.to[1] }, event.damage, { shield: target.shield > 0 });
      },
      onTramOverload: (event) => {
        for (const victim of event.victims) {
          const target = game?.players.get(victim.id);
          if (target?.alive) {
            applyDamage(target, event.damage);
            target.velocity[0] *= event.slowMul;
            target.velocity[2] *= event.slowMul;
          }
        }
        game?.triggerCameraShake(0.25);
      },
      onSpawnCrateLoot: (event) => {
        for (const item of event.items) {
          game?.loot.add(item);
          if (item.kind === 'patch_chip' && item.patchTemplate) patchDeckUI?.addChip(item.patchTemplate);
        }
        addPing(`crate-${event.nodeId}`, event.position, 'loot', Date.now() + 7000, 'EPIC CACHE');
        ui.toast({ tone: 'success', title: 'Epic cache spawned', body: `${event.items.length} items decrypted` });
      },
      onToast: (toast) => ui.toast(toast),
      onSound: (cue) => { if (cue === 'hack_start' || cue === 'hack_complete' || cue === 'exploit_complete' || cue === 'turret_fire' || cue === 'tram_arc' || cue === 'crate_alarm' || cue === 'wifi_pulse') audio.playHackKey(); },
      onNodeChanged: (node) => {
        ui.hud.setHackNodes(cityHackSystem?.getNodes() ?? [node]);
        if (!(net?.mode === 'client' && node.progress >= 1)) net?.sendMessage({ type: 'hack_update', node });
      },
      onHackStarted: ({ node }) => net?.sendMessage({ type: 'hack_start', nodeId: node.id }),
      onHackCancelled: ({ node }) => net?.sendMessage({ type: 'hack_cancel', nodeId: node.id }),
      getCallsign: (id) => game?.players.get(id)?.callsign,
    },
  });
  hackMiniGameUI = new HackMiniGameUI({
    system: cityHackSystem,
    localPlayerId: localId,
    parent: uiRoot ?? undefined,
    getHackSpeedMul: () => patchEngine?.getModifiers(patchContext()).hackSpeedMul ?? 1,
    releasePointerLock: true,
    audio: { playHackKey: () => audio.playHackKey(), playCompileSuccess: () => audio.playCompileSuccess(), playSyntaxError: () => audio.playSyntaxError() },
    onOpenChange: (open) => { if (!open) resumePointerLock(); },
    onComplete: (node, method) => {
      const syncNode = { ...node, method } as HackNode;
      net?.sendMessage({ type: 'hack_update', node: syncNode });
    },
    onCancel: (node) => { net?.sendMessage({ type: 'hack_cancel', nodeId: node.id }); },
  });

  npcBridge = new NpcBridge({
    scene,
    localPlayerId: localId,
    navSpawns: mapLoader.getNavData().npcSpawns,
    callbacks: {
      onUnlockPatchTip: (tip) => { patchDeckUI?.addTip(tip); ui.toast({ tone: 'patch', title: 'Patch tip unlocked', body: tip.title }); },
      onGrantSupply: (item) => {
        const local = game?.getLocalPlayer();
        if (!local) return false;
        if (item === 'espresso_heal') local.health = Math.min(local.maxHealth, local.health + 35);
        else if (item === 'shield_cell') local.shield = Math.min(local.shieldMax, local.shield + 25);
        else if (item === 'ammo_pack') { for (const w of local.weapons) if (w) w.ammoReserve += 45; }
        else if (item === 'ram_module') local.shield = Math.min(local.shieldMax, local.shield + 15);
        ui.toast({ tone: 'success', title: 'Supply received', body: item.replace('_', ' ') });
        return true;
      },
      onPingMap: (ping) => addPing(`npc-${ping.landmark}`, [ping.x, 0, ping.z], 'npc', Date.now() + ping.durationSec * 1000, ping.label),
      onToast: (toast) => ui.toast(toast),
      onDialogueEvent: (event) => { ui.hud.showSubtitle(event); net?.sendMessage({ type: 'npc_dialogue', event }); },
    },
  });
  npcDialogueUI = new NpcDialogueUI({
    bridge: npcBridge,
    parent: uiRoot ?? undefined,
    releasePointerLock: true,
    audio: { playUiClick: () => audio.playHackKey(), playUiOpen: () => audio.playHackKey(), playUiClose: () => audio.playHackKey() },
    onOpenChange: (open) => { if (!open) resumePointerLock(); },
    onOpenPatchDeck: (tip) => { patchDeckUI?.loadSource(tip.codeSnippet, tip.title); patchDeckUI?.open(); },
  });
  void npcBridge.connect();
  ui.hud.setPings([]);
}

async function startMapIfNeeded(): Promise<void> {
  if (mapReady || mapError) return;
  try { await mapLoader.load(); mapReady = true; ui.hud.setNavData(mapLoader.getNavData()); }
  catch (error) { mapError = error instanceof Error ? error.message : String(error); ui.hud.setNavData(mapLoader.getNavData()); ui.toast({ tone: 'warning', title: 'Campus map unavailable', body: 'The fallback world remains playable.' }); }
}

function startSimulation(settings: MatchSettings, localId: string, players: PlayerState[], startsAt: number): void {
  activeSettings = settings;
  clearMatchSubsystems();
  game = new GameEngine({ scene, camera, world: mapLoader, nav: mapLoader.getNavData(), localPlayerId: localId, settings, audio });
  game.startMatch(settings, players.filter((player) => player.id !== localId).map((player) => ({ ...player, isLocal: false })));
  const local = game.getLocalPlayer();
  if (local) { local.callsign = ui.lobby.getProfile().callsign; local.ability = ui.lobby.getProfile().ability; local.weapons[0] = createWeaponInventory('compiler_ar'); local.activeSlot = 0; }
  countdownEndsAt = startsAt;
  phase = startsAt > Date.now() ? 'countdown' : 'playing';
  previousAlive = true;
  matchEndBroadcast = false;
  lastStormPhase = -1;
  ui.setPhase(phase);
  ui.hud.setHackNodes(deriveHackNodes());
  ui.hud.setRoomCode(net?.room ?? null);
  wireMatchSubsystems(localId, local?.ability ?? ui.lobby.getProfile().ability);
  void audio.unlock();
}

function returnToLobby(): void { clearMatchSubsystems(); phase = 'lobby'; game = null; ui.setPhase('lobby'); ui.hud.setRoomCode(net?.room ?? null); }

function applySnapshot(snapshot: SnapshotEvent): void {
  if (!game || !net) return;
  const known = new Set(snapshot.players.map((player) => player.id));
  for (const player of game.getPlayers()) if (!known.has(player.id) && player.id !== net.localPlayerId) net.interpolator.remove(player.id);
}

function handleHit(hit: HitEvent, localShot: boolean): void {
  if (!game) return;
  const localId = net?.localPlayerId ?? game.getLocalPlayer()?.id;
  if (hit.shooterId === localId) {
    ui.hud.hitmarker(hit.killed ? 'kill' : hit.headshot ? 'head' : 'body');
    ui.hud.damageNumber(hit.point, hit.damage, { headshot: hit.headshot, shield: !hit.shieldBroken });
    if (hit.killed) { const victim = game.players.get(hit.targetId); ui.hud.killConfirm(victim?.callsign ?? 'process', { headshot: hit.headshot, weaponId: hit.weaponId }); }
  } else if (!localShot && hit.targetId === localId) ui.hud.damageFromWorld(hit.from);
}

function finishMatch(victory: boolean, placement: number, totalPlayers: number): void {
  if (!game || phase === 'victory' || phase === 'eliminated') return;
  const local = game.getLocalPlayer();
  if (!local) return;
  phase = victory ? 'victory' : 'eliminated';
  const result: EndScreenResult = { victory, canRestart: true, aliveRemaining: game.getPlayers().filter((player) => player.alive).length, stats: { placement, totalPlayers, kills: local.kills, damageDealt: local.damageDealt, hacks: local.hacks, patchesCompiled: local.patchesCompiled, survivalTime: Math.max(0, (Date.now() - local.spawnedAt) / 1000), winnerName: victory ? local.callsign : game.getPlayers().find((player) => player.alive)?.callsign } };
  if (victory) audio.playVictory();
  ui.showEnd(result);
}

function spectateCurrent(): void { spectateIndex = 0; spectateNext(); }
function spectateNext(): void {
  if (!game) return;
  const alive = game.getPlayers().filter((player) => player.alive && !player.isLocal);
  if (!alive.length) return;
  const target = alive[spectateIndex++ % alive.length];
  game.setSpectateTarget(target.id);
  ui.end.setSpectateTarget(target.callsign, `spectating · ${alive.length} alive`);
}

function encodeSnapshot(player: PlayerState): RemotePlayerSnapshot {
  const flags = (player.crouching ? 1 : 0) | (player.sliding ? 2 : 0) | (player.sprinting ? 4 : 0) | (player.ads ? 8 : 0) | (player.reloading ? 16 : 0) | (player.grounded ? 64 : 0) | (player.shield > 0 ? 128 : 0);
  return { id: player.id, t: Date.now(), p: [...player.position], v: [...player.velocity], yaw: player.yaw, pitch: player.pitch, hp: player.health, sh: player.shield, alive: player.alive, flags, weapon: player.weapons[player.activeSlot]?.weaponId ?? null, ability: player.ability, abilityActive: !!player.abilityActiveUntil && player.abilityActiveUntil > Date.now() };
}

function makeInputFrame(): PlayerInputFrame | null {
  if (!game) return null;
  const local = game.getLocalPlayer();
  if (!local) return null;
  const move: [number, number] = [Number(keys.has('d')) - Number(keys.has('a')), Number(keys.has('w')) - Number(keys.has('s'))];
  let buttons = 0;
  if (pendingJump) buttons |= 1;
  if (keys.has('control')) buttons |= 2;
  if (keys.has('shift')) buttons |= 4;
  if (mouseDown) buttons |= 8;
  if (adsDown) buttons |= 16;
  if (pendingReload) buttons |= 32;
  if (pendingInteract) buttons |= 64;
  if (pendingAbility) buttons |= 128;
  return { seq: ++inputSeq, t: Date.now(), move, yaw: local.yaw, pitch: local.pitch, buttons, slot: local.activeSlot };
}

function distanceTo(a: Vec3, b: Vec3): number { return Math.hypot(a[0] - b[0], a[2] - b[2]); }
function doInteract(): void {
  if (!game) return;
  const local = game.getLocalPlayer();
  if (!local) return;
  if (npcDialogueUI?.tryOpenNearby(local.position)) return;
  const nearbyHack = cityHackSystem?.findNearbyNode(local.position);
  if (nearbyHack?.available && hackMiniGameUI?.open(nearbyHack.node.id)) { audio.playHackKey(); return; }
  const loot = game.loot.findNearestInteractable(local.position);
  if (loot && game.loot.pickupLoot(local, loot.id)) { net?.sendMessage({ type: 'pickup', lootId: loot.id }); audio.playHackKey(); return; }
}

function handleKeyDown(event: KeyboardEvent): void {
  const key = event.key.toLowerCase();
  if ([' ', 'tab'].includes(key)) event.preventDefault();
  if (modalOpen()) {
    if (key === 'escape') {
      if (npcDialogueUI?.isOpen()) npcDialogueUI.close();
      else if (hackMiniGameUI?.isOpen()) hackMiniGameUI.close('cancelled');
      else patchDeckUI?.close();
    }
    if (key === 'escape' || [' ', 'tab', 'w', 'a', 's', 'd', '1', '2', '3', '4', 'q', 'r', 'e'].includes(key)) event.preventDefault();
    return;
  }
  if (key === ' ') pendingJump = true;
  if (key === 'r') pendingReload = true;
  if (key === 'e') { pendingInteract = true; doInteract(); }
  if (key === 'q') pendingAbility = true;
  if (key === 'v' && game) game.playerController.toggleCameraMode();
  if (key === 'm') { muted = !muted; audio.setMuted(muted); ui.toast({ tone: 'info', title: muted ? 'Audio muted' : 'Audio restored' }); }
  if (key === 'n') ui.hud.toggleMap();
  if (key === 'b' && game) { const local = game.getLocalPlayer(); const weapon = local?.weapons[local.activeSlot]; if (weapon) weapon.fireMode = weapon.fireMode === 'auto' ? 'burst' : 'auto'; }
  if (/^[1-4]$/.test(key) && game) { const local = game.getLocalPlayer(); if (local && Number(key) <= 3) game.combat.switchSlot(local, Number(key) - 1 as WeaponSlot); }
  keys.add(key);
}
function handleKeyUp(event: KeyboardEvent): void { keys.delete(event.key.toLowerCase()); }
window.addEventListener('keydown', handleKeyDown);
window.addEventListener('keyup', handleKeyUp);
window.addEventListener('blur', () => { keys.clear(); mouseDown = false; adsDown = false; });
window.addEventListener('mousemove', (event) => { if (modalOpen()) return; if (phase === 'playing' && game && document.pointerLockElement === renderer?.domElement) game.playerController.handlePointerMove(event.movementX, event.movementY); });
window.addEventListener('mousedown', (event) => { if (modalOpen()) return; void audio.unlock(); if (event.button === 0) mouseDown = true; if (event.button === 2) adsDown = true; });
window.addEventListener('mouseup', (event) => { if (event.button === 0) mouseDown = false; if (event.button === 2) adsDown = false; });
window.addEventListener('contextmenu', (event) => event.preventDefault());
window.addEventListener('wheel', (event) => { if (modalOpen() || !game) return; const local = game.getLocalPlayer(); if (!local) return; const slot = ((local.activeSlot + (event.deltaY > 0 ? 1 : 2)) % 3) as WeaponSlot; game.combat.switchSlot(local, slot); });
window.addEventListener('resize', () => { camera.aspect = window.innerWidth / Math.max(1, window.innerHeight); camera.updateProjectionMatrix(); renderer?.setPixelRatio(Math.min(window.devicePixelRatio || 1, window.innerWidth < 768 ? 1.0 : 1.25)); renderer?.setSize(window.innerWidth, window.innerHeight, false); });

function updateLobbyCamera(time: number): void { const t = time * 0.00006; const radius = 150; camera.position.set(Math.cos(t) * radius, 72 + Math.sin(t * 0.7) * 14, Math.sin(t) * radius); camera.lookAt(new THREE.Vector3(Math.sin(t * 0.37) * 45, 0, Math.cos(t * 0.31) * 35)); }

function updateGameplay(dt: number): void {
  if (!game || phase !== 'playing') return;
  const input = makeInputFrame();
  if (input) {
    game.playerController.setInput({ move: input.move, sprint: (input.buttons & 4) !== 0, crouch: (input.buttons & 2) !== 0, jump: pendingJump, ads: adsDown });
    if (pendingReload) game.combat.reload(game.getLocalPlayer()!);
    if (pendingAbility && game.castAbility()) {
      audio.playAbility(game.getLocalPlayer()!.ability);
      if (net?.mode === 'client') net.sendMessage({ type: 'ability_cast', abilityId: game.getLocalPlayer()!.ability, t: Date.now() });
    }
    pendingJump = false; pendingReload = false; pendingInteract = false; pendingAbility = false;
    if (net?.mode === 'client' && performance.now() - lastInputSentAt >= 1000 / NET.inputHz) { net.sendInput(input); lastInputSentAt = performance.now(); }
  }
  game.combat.updateReload(game.getLocalPlayer()!);
  if (mouseDown && game.getLocalPlayer()?.alive) {
    const local = game.getLocalPlayer()!;
    const origin = game.playerController.getPosition().add(new THREE.Vector3(0, 0.45, 0));
    const direction = game.playerController.getLookDirection();
    game.fire(origin, direction).forEach((hit) => handleHit(hit, true));
    if (net?.mode === 'client' && local.weapons[local.activeSlot]) net.sendMessage({ type: 'fire', weaponId: local.weapons[local.activeSlot]!.weaponId, origin: [origin.x, origin.y, origin.z], dir: [direction.x, direction.y, direction.z], t: Date.now(), seed: Math.floor(Math.random() * 0x7fffffff) });
  }
  const preUpdateLocal = game.getLocalPlayer();
  if (preUpdateLocal && patchEngine) {
    patchEngine.tick(dt);
    game.applyPatchModifiers(preUpdateLocal.id, patchEngine.getModifiers(patchContext()));
    preUpdateLocal.cpuLoad = patchEngine.getCpuLoad();
    preUpdateLocal.activePatches = patchEngine.getActivePatchIds();
  }
  game.update(dt);
  const localForSystems = game.getLocalPlayer();
  if (localForSystems) {
    if (patchEngine && patchDeckUI && patchEngine.getAbility() !== localForSystems.ability) patchDeckUI.setAbility(localForSystems.ability);
    patchDeckUI?.update(dt);
    const views: HackPlayerView[] = game.getPlayers().map((p) => ({ id: p.id, position: [...p.position], alive: p.alive, callsign: p.callsign }));
    cityHackSystem?.update(dt, views);
    hackMiniGameUI?.update(dt, localForSystems.position);
    const worldSnapshot = game.getWorldSnapshot();
    worldSnapshot.hackNodes = cityHackSystem?.getNodes() ?? [];
    npcBridge?.update(dt, localForSystems.position, worldSnapshot);
    npcDialogueUI?.update(dt);
  }
  if (net?.mode === 'client') {
    for (const remote of net.interpolator.sample()) {
      const rig = game.rigs.get(remote.id);
      if (rig) { rig.position.set(...remote.p); rig.rotation.y = remote.yaw; }
    }
  }
  if (net?.mode === 'host') {
    snapshotAccumulator += dt;
    if (snapshotAccumulator >= 1 / NET.snapshotHz) { snapshotAccumulator = 0; net.broadcastSnapshot({ t: Date.now(), players: game.getPlayers().map(encodeSnapshot), storm: game.getStorm(), alive: game.getPlayers().filter((player) => player.alive).length }); }
  }
  const local = game.getLocalPlayer();
  if (!local) return;
  const aliveCount = game.getPlayers().filter((player) => player.alive).length;
  const hudFrame = game.getHudFrame();
  const nearbyNpc = npcBridge?.findNearbyNpc(local.position) ?? null;
  const nearbyHack = cityHackSystem?.findNearbyNode(local.position) ?? null;
  const nearbyLoot = game.loot.findNearestInteractable(local.position);
  const contextualPrompt: ContextPrompt | null = npcBridge?.getPrompt(nearbyNpc)
    ?? (nearbyHack ? cityHackSystem?.getPrompt(nearbyHack) ?? null : null)
    ?? (nearbyLoot ? { kind: 'pickup', key: 'E', verb: 'Pick up', subject: nearbyLoot.label, rarity: nearbyLoot.rarity } : null);
  hudFrame.prompt = contextualPrompt;
  hudFrame.cpuLoad = patchEngine?.getCpuLoad() ?? hudFrame.cpuLoad;
  hudFrame.activePatchCount = patchEngine?.getActivePatchIds().length ?? hudFrame.activePatchCount;
  hudFrame.fps = 1 / Math.max(dt, 0.001);
  hudFrame.pingMs = net?.lobby?.players.find((player) => player.id === net?.localPlayerId)?.ping;
  ui.hud.update(hudFrame);
  if (game.getStorm().phaseIndex !== lastStormPhase) { lastStormPhase = game.getStorm().phaseIndex; if (lastStormPhase >= 0) audio.playStorm(); }
  if (previousAlive && !local.alive) finishMatch(false, aliveCount + 1, game.getPlayers().length);
  if (local.alive && aliveCount <= 1 && game.getPlayers().length > 1) finishMatch(true, 1, game.getPlayers().length);
  if (net?.mode === 'host' && aliveCount <= 1 && !matchEndBroadcast) {
    matchEndBroadcast = true;
    net.endMatch(local.alive ? local.id : game.getPlayers().find((player) => player.alive)?.id ?? null, game.getPlayers().map((player, index) => ({ id: player.id, placement: player.alive ? 1 : index + 2 })));
  }
  previousAlive = local.alive;
}

function frame(time: number): void {
  const dt = Math.min(0.05, Math.max(0.001, (time - lastFrame) / 1000));
  lastFrame = time;
  mapLoader.update(dt);
  if (phase === 'lobby') updateLobbyCamera(time);
  if (phase === 'countdown') { const remaining = Math.max(0, (countdownEndsAt - Date.now()) / 1000); ui.showCountdown(remaining); if (remaining <= 0) { phase = 'playing'; ui.setPhase('playing'); } }
  updateGameplay(dt);
  if (renderer) renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

void startMapIfNeeded();
const invite = readRoomFromUrl();
if (invite) void joinRoom(invite, ui.lobby.getProfile().callsign, ui.lobby.getProfile().ability);
const preview = new URLSearchParams(location.search).get('ui');
if (preview) void import('./ui/devPreview').then((module) => module.runUiPreview(ui, preview));
requestAnimationFrame(frame);

export { ui, scene, camera, renderer, mapLoader };
