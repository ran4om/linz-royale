# LINZ://ROYALE — design bible

An eight-player, eight-minute battle royale on the real JKU Linz campus and Science Park. Programmers fight with realistic guns, abilities they can **patch live** while they fight, and hacks on the campus itself. Players join from one QR code on the projector.

**The feeling we're after:** a sunny October afternoon on campus that turns into a fight. The world looks ordinary and the HUD is a precise instrument. The programmer jokes go in the names and in the moments that pay off, never in neon.

---

## 1. Visual direction: Linz at 16:40

| Layer | Direction |
|---|---|
| Light | Low sun from the south-west (elev. 17°, az. 238°) behind the Danube. Long blue-grey shadows (`shadowTint #3B4A5C`), warm rim light on concrete and glass. ACES tone mapping, exposure 1.0. |
| Atmosphere | Warm haze `#CDBAA3`, fog 140→820 m. Sky runs from `#6F93B8` at the zenith to `#E8CBA6` at the horizon. No bloom on the HUD. Bloom only on sun glints and muzzle flashes. |
| Materials | Science Park: dark glass `#5B7084` that catches the sun (`#E9C38F`) plus pale concrete. Kepler/TNF: weathered concrete `#B8B2A8`. Lawns go a little dry `#9A9358` at the edges. Pond `#3E5A5B`. Tram livery red `#C8312D` is the only saturated colour in the world. |
| Storm ("the outage") | Cold cobalt `#6C86A8`. Outside the safe zone the screen loses saturation and turns cobalt. It reads as "the network is down here", so no purple energy wall. |

All tokens live in `src/shared/constants.ts → PALETTE` and `LIGHTING`. Don't hard-code colours anywhere else.

### HUD typography and colour
- **Barlow Condensed** for labels and numerals (tabular), **Barlow** for prose, **JetBrains Mono** only where the content *is* code (patches, build lines, coordinates).
- Warm graphite `#0E1012` plus paper `#ECE6DA`. **Signal amber `#F2A33A` is the only accent**: objectives, selection, storm timer, your own player.
- Semantic colours: teal `#4FB7B0` for intel and hacking, red `#E5484D` for harm, blue `#5AA9E6` for shield/armor, brass `#C8B560` for CPU and patches. Rarity colours appear on loot only.
- Use hairlines and scrims, not boxed panels. Cut corners (`--cut`) only on buttons.

## 2. Camera feel
- First person by default, FOV 78°. Each weapon sets its own ADS FOV (DMR 30°, AR 56°) with `adsTime` easing. `V` toggles an over-the-shoulder third-person view (`PLAYER.thirdPersonOffset`) that keeps the crosshair raycast from the camera.
- Recoil kicks the camera pitch per shot (`recoilPitch`) and recovers over ~120 ms. Crosshair gap = live spread projected through the current FOV, so it widens as you fire and tightens to a dot on ADS.
- Slides drop the camera 0.5 m and tilt it 4°. Landing dips 6 cm. Taking damage flashes a directional arc and adds a slight trauma shake, never a full-screen red wash.

## 3. HUD hierarchy (what the eye hits first)
1. **Centre:** crosshair, then hitmarker (white body, red head, larger red X on a kill). Floating damage numbers: white on health, blue on shield, red on a headshot.
2. **Bottom corners:** vitals (HP number, shield cells of 25 each, health bar with a damage trail, stamina line, CPU badge) and loadout (ammo is the biggest number, codename and real model, fire mode, slots 1–3, `Q` ability ring, `C` / `M` / `V` hints).
3. **Top centre:** compass tape with landmark pins (SCI PARK, KEPLER, TNF, POND, MENSA, with distances), Alive / Build timer / Elims.
4. **Top corners:** minimap (north-up, storm ring, next safe zone, hack nodes, pings, view cone) and kill feed (your rows get an amber left bar).
5. **Contextual:** `[E] verb + subject` with a hold bar, NPC captions, toasts.

**Signature beat:** every elimination is a build that passed. Under the crosshair you see `✓ build #3 passed · 84 m · headshot` above the victim's callsign, about 1.9 s. Death reads `exit 137 · SIGKILL received`, victory `exit 0 · ROOT ACCESS GRANTED // #1 LINZ CHAMPION`.

**Lobby signature:** picking a class types its starter patch into the code pane (~240 ms). The room's join card is a Linz tram ticket (lines 1/2 to *JKU · Universität*) with the QR code on the stub. If someone arrives with `?room=` on a phone, the room panel comes first.

## 4. Sound cues (AudioEngine keys)
| Cue | Character |
|---|---|
| `shot_ar / shot_smg / shot_dmr / shot_shotgun / shot_pistol` | Realistic and dry. Courtyard slapback near buildings, longer tail on open lawns. |
| `hit_body` / `hit_head` / `hit_shield` / `shield_break` | Short tick, high ping, glassy plink, then a crack with a downward sweep. |
| `elim_confirm` | Two-note rising "build passed" chime (≤ 300 ms) under the gunfire. |
| `ability_ready` | Soft brass click when the Q ring completes. |
| `patch_compile` / `patch_error` / `cpu_overheat` | Keyboard flurry into a click / dull thunk / fan spin-up. |
| `hack_progress` / `hack_done` | Modem-style warble that rises with progress / clean relay clunk. |
| `storm_close` / `storm_outside` | Distant transformer hum / low-passed world with a 50 Hz buzz. |
| `tram_bell` | Real Linz tram bell, used for the tram-grid hack and ambience. |

Mix: gunfire > hits > voice (NPC) > UI > ambience. All cues duck under NPC speech by −6 dB.

## 5. Balance

**Effective HP:** 100 health + 50 spawn shield. Armor T1/T2/T3 raises max shield to 50/75/100.

| Weapon | Codename | Role | Body TTK @150 EHP |
|---|---|---|---|
| SIG 556 | Compiler | All-rounder, auto/burst | ~0.73 s |
| MP9 | RaceCondition | Doorways, falls off after 38 m | ~0.65 s |
| M14 EBR | StackTrace | Precision, 4 body / 2 head + 1 | 0.8 s (4 taps) |
| M870 | GarbageCollector | One pump ≤ 6 m | ~0 s / 0.86 s |
| P226 | Hotfix | Spawn sidearm | ~1.0 s |

**Abilities (Q):** each has hook points and tunable params with legal bounds plus a CPU cost per step.

| Ability | Role | CD | Hooks |
|---|---|---|---|
| SWARM.EXE | Recon: drones reveal enemies | 25 s | onCast, onTargetFound, onExpire |
| FORK_BOMB | Assault: charge splits into N forks | 20 s | onCast, onHit, onExpire |
| KERNEL_SHIELD | Defense: bullet-blocking dome | 30 s | onCast, onDamageTaken, onExpire |
| SYMLINK_BLINK | Mobility: blink, then snap back | 12 s ×2 | onCast, onArrive, onExpire |

**Patch Deck (C):** a CPU budget of 100 and at most 3 active patches. Going over budget overheats the deck, which suspends all patches for 6 s, so patching is a decision you make mid-fight and not a free buff. Raising a param costs `cpuPerStep`. Trading one away (for example a shorter fuse) refunds CPU.

**Hack nodes (E, hold):** Wi-Fi Tower 3.5 s → reveal within 90 m for 8 s. Turret 4.5 s → fights for you for 25 s. Tram Grid 5 s → 45 damage plus a slow along the tracks. Server Crate 6 s → epic loot and a patch chip, and everyone within 60 m hears it.

## 6. Round pacing (≤ 480 s)
| Build | Hold | Shrink | Radius kept | DPS |
|---|---|---|---|---|
| 1 · Deploy window | 60 | 60 | 62% | 2 |
| 2 · Integration | 45 | 50 | 55% | 4 |
| 3 · Code freeze | 40 | 45 | 50% | 7 |
| 4 · Release | 30 | 40 | 38% | 11 |
| Final collapse | — | to 0 by 480 s | — | 20 |

Phases 1–4 take 370 s. The last 110 s is the final collapse. **Demo preset:** 240 s total (`STORM_DEMO`). If time runs out with several players alive, the winner is decided by most eliminations, then highest HP + shield, then most damage dealt.

Beats: hot drop at the Science Park (hot loot) or a quiet landing at Mensa or the Library. First fights by about 0:45. Wi-Fi hacks matter in Builds 2–3. The final circle tends to land near Kepler Plaza or the pond.

## 7. Architecture and ownership
```
index.html            #scene-root (three canvas) + #ui-root (DOM UI)
src/shared/           contracts (types.ts), tuning (constants.ts), nav helpers (nav.ts)
src/ui/               LobbyUI, HudUI, EndScreenUI, UIManager (facade), dom.ts, devPreview.ts
src/world/            campus scene from public/assets/map (Astra-Map)
src/assets/           models, PBR materials, audio (Astra-Assets)
src/game/             player controller, combat, abilities, VFX, storm, bots
src/net/              PeerJS host/client and the /api/signal LAN fallback
src/scripting/        Patch Deck compiler/sandbox → PatchProgram/PatchEffectModifiers
src/hacking/          HackNode state machine
src/npc/              Alex's OpenAI Realtime NPC bridge (consumes GameWorldSnapshot, emits NpcDialogueEvent)
```
- **Coordinates:** +X east, +Y up, +Z south, metres, origin at the JKU campus centre. Yaw 0 looks north (−Z). Use `yawToBearing` and `bearingTo` from `src/shared/nav.ts`.
- **Clock:** `HudFrame.t`, `StormState.*At` and `MinimapPing.until` all share one host-synced ms clock.
- **Networking:** the host is authoritative. Clients send `input` at 30 Hz plus discrete events, and the host sends `snapshot` at 20 Hz with 100 ms interpolation. All messages are `NetworkMessage`. Room codes are 4 letters with no I or O. PeerJS ids are `PEER_ID_PREFIX + code`. Locally, `vite` serves `/api/signal` (SSE + POST of `SignalEnvelope`) for LAN play without the public broker.
- **UI:** `new UIManager(root, callbacks)`, then `ui.bindPointerLock(canvas)` → `ui.setPhase(phase)` → each frame `ui.hud.update(frame)` → events such as `ui.hud.hitmarker()`, `damageNumber()`, `killConfirm()`, `pushKill()`, `showSubtitle()` → `ui.showEnd({ victory, stats })`. Preview the UI alone with `?ui=hud`, `?ui=end`, `?ui=win` or `?ui=lobby-room`.
