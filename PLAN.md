# PLAN.md — cs-web v3

Browser CS 1.6-derivative shooter. This is the v3 plan after the art/collision
rework (2026-07-25). v2 (`74f2af9`) established the C++ sim core; v3 removed the
last third-party dependency, replaced triangle-mesh collision with authored
convex brushes, and made every asset procedural. (The v1 research document, with
sources for every movement/gunplay fact below, lives in git at `8f0f180`.)

## 1. Vision

- 1.6 *feel*: GoldSrc movement (air-strafing, capped bhop with stamina,
  duck-jumps), punchy hitscan gunplay with learnable spray patterns.
  Derivative, not a rip.
- Quake's *eye*: enclosed industrial arenas, brush-built architecture, baked
  pools of light and deep shadow, verticality with multiple routes between
  levels.
- Low barrier (click a URL), high ceiling. Single player vs bots + small-server
  multiplayer.
- GoldSrc-era textured low-poly art with remastered lighting, **generated in code**.

## 2. Architecture

```
client (TS + Three.js + Vite)          sim core (C++20 -> WASM via Emscripten)
  renderer / input / HUD / audio  <->    fixed 64 Hz tick, flat POD state
  authors brushes, feeds them in,        quake-style pmove (ours)
  reads SimSnapshot out (C ABI)          gunplay: spray tables + punch + falloff
  bakes light via sim_trace_ray          collision: convex brush traces (ours)
```

- **Sim owns all gameplay.** The client is a dumb terminal: it samples input,
  calls `sim_step()`, interpolates between the last two snapshots, renders.
  No gameplay logic in TS — that rule is what makes the future server build
  (the same C++ compiled native) authoritative for free.
- **Collision is convex brushes**, the GoldSrc/Quake model. A swept AABB is
  traced by expanding each brush plane by the hull's support along that normal
  (Minkowski sum), reducing the sweep to a ray-vs-convex-polytope clip. Sealed
  brushes with outward normals make plane-side tests unambiguous. Axial bevel
  planes (Quake's `CM_AddBrushBevels`) keep box-vs-slope corners tight.
  ~330 lines in `sim/src/world.cpp`, behind the same `world.h` seam.
- **No third-party dependencies in the sim.** box3d was removed in v3: it was
  only ever used for queries, the display-mesh bugs it papered over are gone
  with trimesh support, and the native build (SIMD) and wasm build (scalar)
  were silently computing collision differently — a real determinism hazard for
  future rollback netcode. The build now fetches nothing.
- **Units/axes:** GoldSrc units (1u = 1 inch), Y-up, right-handed.
- **Determinism:** `-ffp-contract=off` everywhere, xorshift RNG inside sim
  state, verified by a hash test. Cross-platform bit-equality of libm sin/cos
  is still open for netcode rollback — revisit at M-net.

## 3. Movement spec (implemented, tested in sim/tests)

| Constant | Value | Notes |
|---|---|---|
| tick | 64 Hz fixed | client interpolates between snapshots |
| gravity | 800 | |
| accel / airaccel | 5 / 10 | air wishspeed cap **30** → air-strafing works |
| friction / stopspeed | 4 / 75 | |
| max speed | 250 base, per-weapon (AK 221) | ducked ×0.333, walking ×0.52 |
| jump | √(2·800·45) ≈ 268.33 | 45u apex, asserted by test |
| bhop cap | 1.7 × maxspeed, excess ×0.65 | PM_PreventMegaBunnyJumping |
| stamina | 1315.789429, −1400/s | scales jump impulse and landing speed |
| jump buffer | 8 ticks (125 ms) | early tap still hops on landing |
| auto-hop | held jump re-arms the buffer | holding space chains hops; cap still applies |
| hull | 32×32×72, ducked 32×32×36 | eye +28 / +12 above hull center |
| step height | 18u | step_slide_move up/down compare; `stairs()` enforces it |
| ground slope | normal.y ≥ 0.7 | |
| scoped speed | ×0.52 | on top of the per-weapon cap |
| stride | 82u of ground covered | footfall interval, distance not time |

**Footsteps are a movement rule, not an audio feature.** The sim emits an
`EventStep` every `kStrideDistance` of ground covered, carrying the surface
material under the feet and the position to play it at. Holding +speed makes no
sound at all — that trade (mobility for not announcing yourself) is only real if
the sim is what decides you were quiet. Measuring by distance rather than by a
timer means a ducked player steps as rarely as they move, for free. Every
touchdown is audible regardless of +speed — including an auto-hop that lands
and leaves the ground in the same tick — so a silent bhop is not a thing;
landings above `kLandingSpeed` (set clear of the jump impulse, so a hop is not a
fall) report as heavier ones.

**Three deliberate deviations from 1.6, all to make bhop learnable:**

1. **Auto-hop.** Every tick the jump button is down re-arms the buffer, so
   holding space chains hops and never spends a tick in ground friction — the
   `sv_autobunnyhopping` behaviour, not the frame-perfect 1.6 tap. Tapping and
   the scroll-wheel bind are unchanged: a press arms the same buffer.
2. **Jump buffering.** A jump pressed up to `kJumpBufferTicks` before touching
   ground fires on the landing tick, so an early tap still hops.
3. **Faster stamina drain** (1400/s vs GoldSrc's 1000/s). A hop lasts ~0.53 s,
   so most of the fatigue has bled off by landing and a chained hop keeps ~89%
   of its speed instead of ~85%. Bhop still decays without air-strafing; it just
   forgives a sloppier one.

None of the three touch the speed rules. PreventMegaBunnyJumping still clamps a
hop to 1.7x maxspeed and the landing stamina bleed still costs ~9% a hop, so
holding space alone *loses* speed: 221 -> ~100 u/s over fifteen hops. Air-strafing
is what pays it back and then some — turning into a held strafe key at ~3 rad/s
climbs 221 -> ~366 u/s over the same fifteen, walking into the 375 cap. Easy to
chain, still worth learning to steer.

**Stairs are a step-height contract, and the camera pays for it.** A step taller
than `kStepHeight` cannot be walked up at all — you have to jump every single
one — so `stairs()` in `client/src/map/brush.ts` refuses to emit a flight over
18u and names the count that would work. Silo's terraces (24u a step) and
depot's perches (32u) both shipped broken because the geometry was perfectly
valid and nothing checked the one number that mattered; the probe that pinned it
down walks the sim up a synthetic flight at each rise and finds the wall exactly
between 18u and 19u.

Climbing is still a teleport per step, which strobes the view, so the renderer
keeps up to `kStepHeight` of that jump as camera lag and pays it back at 180 u/s
(`Renderer.smoothStep`). View only: the sim's eye — what you shoot from and what
bots trace against — never moves. Rises bigger than a step are jumps, falls and
respawns and go through unsmoothed, and a ramp gains less per frame than the
catch-up rate, so slopes are untouched.

Feel checklist (manual, `?map=practice`): strafe-jumping gains speed, holding
space chains hops without stutter, bhop capped but chainable, duck-jump clears
36u crates, stairs don't launch you and
don't need jumping, no jitter resting against surfaces, ramps carry you
smoothly.

## 4. Gunplay spec (implemented, first pass)

- Deterministic 30-shot spray pattern (climb → left drift → right swing),
  scaled per weapon; pattern resets after `recovery_ticks` without firing.
- Inaccuracy: base spread × (1 + 2.5·speed/250, +5 airborne, ×0.7 ducked,
  ×`kUnscopedSpreadScale` if a scoped weapon is fired from the hip).
  The HUD crosshair gap mirrors these terms, so it tells the truth.
- View punch per shot with exponential decay. Punch is visual (client adds it
  to the camera); the pattern table controls actual bullet dirs.
- Damage: base × rangeMod^(dist/500) × hitgroup (head ×4, stomach ×1.25,
  legs ×0.75).
- Hitboxes: 4 AABBs per player (head/chest/stomach/limbs), ray-slab tested in
  the sim; the world ray bounds the search so walls block shots. Boxes squash
  to half height while ducked.
- Weapon table (AK, M4A1, AWP, MP5, Glock, USP, knife stub) in
  `sim/src/weapons.cpp`. An empty magazine starts a reload as soon as the
  trigger is down, so holding fire on a rifle does not sit on 0/90 until you
  tap.
- **Optics live in the sim.** `ButtonZoom` cycles a weapon's `zoom_fov` levels
  (AWP: 40° → 10° → hip); the snapshot carries the resulting `fov` and the
  client sets the camera and scales mouse gain from it. Scoping costs
  `kZoomSpeedFactor` of your move speed and un-scoping costs
  `kUnscopedSpreadScale`× your accuracy, so the FOV you see and the cone you
  shoot into can never disagree — the reason this was never a client-only
  change. Reloading drops the scope.
- **Wallbangs.** A round carries a budget in inches of concrete
  (`WeaponDef::penetration`: Glock 7 → AK 26 → AWP 48). Each brush it crosses
  spends thickness × `kMaterialHardness` (wood 0.35, sand 0.55, concrete 1.0,
  metal 1.7), and what is left of the budget multiplies the damage — so a
  wallbang always costs something and a wall that drains the budget stops the
  round in it. Capped at `kMaxPenetrations` walls.

  Thickness comes free from the trace: `clip_hull_to_brush` already computes the
  far side of the solid it clips, so `TraceResult::exit_fraction` is one
  assignment rather than a second query. The bullet then restarts just past that
  exit face, and because a trace that begins solid reports no hit, the wall it
  is leaving is invisible to the next query — a brush is entered once and never
  met again, with no per-surface bookkeeping. Measuring along the ray rather
  than per-face is what makes a corner shot cheaper than a face-on one, and that
  is the detail that makes learning a map pay.

  Maps carry cover meant to be shot: 12–16u plank screens on foundry's flanks,
  depot's lanes and silo's ring, plus a four-panel penetration range on
  practice (`x = 700`, wood 16u / wood 48u / metal 8u / concrete 32u against a
  backstop) that straddles every weapon budget. The client marks every surface a
  round entered, not just where it stopped, or the near-side spall of a bang
  that killed someone would be invisible from where you fired it.
- Not yet: per-weapon movement-inaccuracy curves, real melee, arm hitboxes (the
  `limbs` box covers legs only, so visible arms aren't hittable), armour.

## 4a. Players, bots and modes (implemented)

The sim holds a flat roster of `kMaxPlayers` entities. Index 0 is the one the
client drives; the rest are bots. **There is no second code path** — a bot
produces an `InputCommand` in `bots.cpp` and it goes through the same
`pmove_run` and `weapons_run` the local player's does. If a bot can do something
you can't, that is a bug in `bots.cpp`, not a different rulebook. It is also
what makes the M-net server a compile target rather than a rewrite.

- **Modes** (`sim_start_match`): `range` (bots roam, never shoot — the practice
  greybox), `deathmatch` (FFA), `team` (T vs CT, no friendly fire). No round
  loop and no economy: you die, you respawn 2 s later. Defuse is still later.
- **Enemies are opt-in.** Hostile modes start with zero bots; the menu's slider
  restarts the match in place (the world and its light bake are untouched, so
  it costs a roster rebuild and nothing else) and the choice persists. Loading
  a URL should not drop you into a firefight you didn't ask for. Range bots are
  exempt — they never shoot, so they're scenery.
- **Your loadout survives death.** `PlayerEntity::loadout` records the last
  deliberate weapon pick and `respawn_player` hands it back, including across a
  match restart. Re-selecting the AWP every life was the fastest way to make
  the scope feel like a chore.
- **Spawns** are authored per map and team-tagged. The first spawn is where the
  level wants you to enter, so the opening placement is authored; every respawn
  after that picks the point furthest from a living enemy.
- **Bot AI** follows a static waypoint graph flood-filled from spawns with the
  standing collision hull. Small step probes admit stairs and ramps, reject
  walls and gaps, and keep stacked floors separate. Roaming chooses reachable
  destinations across all levels; pursuit follows routes while aiming at the
  opponent. Reloading bots seek nearby cover and crouch behind it. Routes and
  cursors stay in deterministic sim state; movement still uses ordinary player
  inputs. Skill scales aim slew rate, aim error, reaction delay and burst
  discipline. It is a **continuous 0–2**, not three presets: `kSkills` holds
  easy/normal/hard as anchors and `skill_of` interpolates between the two a bot
  sits between, so the menu's slider and `?skill=1.4` are real settings rather
  than a rounded 1. Targets are re-scanned every 8 ticks, staggered by index.
- **Skill 0 is passive**, and is not an anchor — it is the absence of
  engagement. Those bots roam and never pull a trigger, so any map can be one
  with company in it rather than empty or a firefight. Same rule `ModeRange`
  uses, moved from per-mode to per-bot.

  The anchors are calibrated against a stationary player who never shoots (4
  bots, silo, 90 s): passive → never dies, 0.1 → one death in 90 s, 1.0 → a
  life every 8 s, 2.0 → every 2.7 s. Before that pass, "easy" killed a
  stationary player every 9 s and 1.0 and 2.0 were within 0.3 s of each other,
  so most of the dial did nothing.
- **Events**: the snapshot carries up to `kMaxEvents` (24) per tick (shots,
  deaths, footsteps) rather than one `last_shot`, because with ten guns firing
  the client needs all of them for tracers, impacts, audio and the killfeed.
  The client reads the snapshot after every step, so a per-tick array beats a
  ring buffer. A full tick drops a new footstep, or replaces one already in
  the array with a shot or death — never the other way around, so a killfeed
  line cannot be overwritten by someone else's stride. Growing the event array
  bumped `kSimApiVersion` to 4.
- **Player separation**: hulls that end a tick overlapping are pushed apart
  along the shallower horizontal axis, rejected if the push would drive them
  into the world. Full hull-vs-hull sweeps inside pmove would be the "correct"
  fix and would also reintroduce every wedging failure v3 spent its time
  eliminating, with ten hulls shoving each other every tick.
- Known gaps: bots don't plan crouch-only passages, don't bhop, and don't buy;
  teams never rebalance.

## 5. Art pipeline — everything is code

No binary assets. Nothing to license, nothing to download, everything diffs.

- **Maps are convex brushes** (`client/src/map/brush.ts`): `box`, `ramp`,
  `stairs`, `room` constructors emit plane sets. The *same* planes feed
  `sim_add_brush` for collision and a winding clipper for render geometry, so
  what you see and what you collide with cannot drift apart. Textures tile by
  Quake-style axial projection. A `MapDef` also declares its mode, bot count
  and spawn points; `npm run mapcheck` drop-probes every spawn, so one buried
  in a brush or hanging over a pit fails the build rather than the match.
- **Light is baked** (`client/src/map/build.ts`) at load into one lightmap
  atlas — a luxel every 16u, bilinear, exactly GoldSrc's density — and
  shadow-tested through `sim_trace_ray`, so lighting agrees with collision by
  construction. The remaster is in what a luxel holds: half-float overbrights,
  and ambient occlusion from six short rays, so corners and the foot of every
  crate sit down into the floor. Samples that land inside another brush borrow
  from valid neighbours instead of leaking. Wrapped diffuse stands in for
  bounce. The world renders as unlit `MeshBasicMaterial` × lightmap: free at
  runtime and correct for the era. About a second per map.
- **Textures** (`client/src/art/textures.ts`): seeded canvas generators at
  256² over 128u (two texels a unit), bilinear and mipped like the GL renderer
  of the day rather than point-sampled. Fractal value noise (`cloud`) carries
  the surface; seams, rivets, drips and soft stains sit on top. A crate texture
  is one whole framed, braced crate and is fitted to each face, not tiled by
  world position.
- **Characters** (`client/src/art/character.ts`, `client/src/art/skins.ts`):
  72u (six feet) tall like the hull, built to real adult proportions and to
  the fidelity of a Source-era player model — a 9u head, 15u between the
  shoulder joints, the hip joint at half height — so the figure sits inside
  the sim hitboxes instead of filling them. Three things carry it:
  *Sculpted form.* `loft` in `art/geometry.ts` is a sculpting primitive:
  sections with separate front and back depth are splined, then bumps and
  hollows are pressed into the surface. The head has a brow over hollow
  sockets, a nose, cheekbones, lips, chin and jaw; the body a plate under the
  vest, kneecaps, biceps. An arm is one sleeve and a leg one trouser, skinned
  across the elbow and knee to the rig's own joint groups.
  *Modelled kit.* Rounded boxes (`roundBox`): magazine pouches under flaps,
  admin and radio pouches, a pack, a duty belt, a drop-leg holster on its
  straps, hard knee pads, laced boots, and per-look headgear — a covered
  helmet with goggles or a peaked cap and glasses for CT, a knitted cap and
  scarf or bare-headed in dark glasses for T.
  *Painted relief.* Each body part has its own sheet, painted twice — colour
  and height — so light picks out a pocket flap or a strap: printed
  camouflage cut from noise fields, seams, cargo pockets, rows of webbing,
  laces, and a face of soft gradients with a shaped hairline. Materials are
  Phong with bump maps, patched for Source's half-Lambert wrap and a rim
  light. Looks are dealt out in pairs down the roster.
  Arms are two-bone IK onto the weapon's grips, and the torso blades behind a
  shouldered rifle.
  Animation follows GoldSrc's split: the lower body turns to the direction of
  travel (and backpedals rather than turn past a quarter) while the upper body
  holds the aim; knees fold through the swing; shots recoil through the arms
  with a muzzle flash, hits flinch, landings dip. Crouching is a kneel plus a
  mild squash to stay inside the ducked hitboxes. Deaths fall away from the
  shot — back, front or side — buckle, bounce once and drop the weapon.
  Tinted by a shadow-tested `sampleLight` so they sit inside the baked
  lighting, remapped onto a readable band because a body in shadow that reads
  as a black cutout defeats the point of the art; a blob shadow grounds them.
  Skins are cached per team, so a roster rebuild is cheap.
- **Weapons** (`client/src/art/weapons.ts`): each gun is a set of side
  silhouettes (`profile` in `art/geometry.ts`) extruded to thickness — receiver,
  stock, grip, curved magazine — plus faceted barrels, sights and optics, in
  real inches. Materials are physically-based — blued and parkerized steel,
  oiled wood with the grain along the stock, stippled polymer, each painted
  in colour and relief — and reflect a generated strip-lit room
  (`reflectionRoom`), which is what puts a moving streak of light on a flat
  receiver. The first-person hands are built as hands: one oriented palm from wrist to
  knuckles, three-bone gloved fingers wrapped round what they hold, a thumb
  with a base, on a camouflaged forearm with a rolled cuff; support grips
  differ for rifles and pistols, and the knife is held in a fist.
  `art/geometry.ts` batches static parts by material
  while preserving animated joints, including magazines and slides/bolts.
  Shared textures/materials survive swaps; each assembly owns its geometry.
  The first-person rig renders in a separate depth-cleared pass with a fixed
  70° FOV, lit by lights that follow the map light reaching the eye, so walls
  cannot slice through the arms and the gun dims when you step into shadow.
  It moves the way 1.6's did: bolted to the view with no mouse lag, riding the
  engine's view bob (shared with the camera), jolting back on a shot with a
  little per-shot scatter, an additive star of muzzle flash and brass out of
  the port. Tracer origins compensate for the difference from the world
  camera's FOV. Reloads reach, extract, insert and rack in time with the sim
  countdown; the support sleeve stretches between the fixed elbow and moving
  wrist. Draws settle over 0.25s. A switch, cancellation or respawn clears the
  pose, and an accepted shot ends any remaining draw.
- **Effects and HUD** (`client/src/renderer.ts`, `client/index.html`): a round
  kicks a puff of dust the colour of what it hit, a spark off steel, blood off
  a body — sprites from a fixed ring, so a spray allocates nothing. Taking a
  hit flashes the screen edges red. Health and ammo are 1.6's heavy amber
  numerals, health behind its cross and the magazine as `30 | 90`.
- **Audio** (`client/src/audio.ts`): Web Audio synthesis, no samples. A shot is
  five layers — transient click, band of crack, soft-clipped body, lowpassed
  report, action clatter — moved around per weapon, with brass tinkling after
  your own. Reloads are cued to the viewmodel's phases and cut if cancelled;
  footsteps add a heel under the surface scuff and a per-material extra (grate
  rattle, plank body, sand crunch); impacts throw debris and sometimes
  ricochet. Everything sends to one generated room reverb and sums through a
  bus compressor. Anything happening at a place in the world goes through an
  HRTF `PannerNode`; only the gun in your own hands and your own footfalls play
  flat, because a panner at the listener's position has no direction to give.
  Direction is not decoration in a shooter: footsteps behind you are the game
  telling you to turn around, and a mono mixdown throws that away. One shared
  noise buffer feeds every burst.
- **Occlusion** is a wall count, not a portal graph: the client walks
  `sim_trace_ray` from the ears to the sound, restarting each trace 1u past the
  surface it just hit. A trace that starts solid reports no hit, so every brush
  in the way is counted exactly once, and the count picks a lowpass — a wall
  eats the highs, which is the cue that tells you the AWP is through it rather
  than down your corridor. Three walls is the cap; past that it's inaudible
  anyway. Roughly 3µs per sound.

## 6. Repo layout

```
sim/                  C++20 core: pmove.cpp, weapons.cpp, world.cpp, bots.cpp,
                      sim.cpp (orchestration, match/spawn rules, C ABI)
sim/include/cs/sim.h  public types + tuning constants + C ABI
sim/tests/            native ctest: movement invariants, gunplay, match rules,
                      determinism hash (30 tests)
client/src/           main.ts loop, sim.ts (snapshot mirror), renderer.ts,
                      input.ts, touch.ts, hud.ts, audio.ts, viewmodel.ts,
                      menu.ts
client/src/map/       brush.ts, build.ts (geometry + light bake), maps/
client/src/map/maps/  foundry/depot/relay (team), silo (FFA), practice (range)
client/src/art/       textures.ts, geometry.ts, character.ts, weapons.ts
client/src/generated/ sim.mjs wasm artifact (gitignored, `npm run wasm`)
tools/mapcheck.ts     headless map validation against the real sim
```

There is no `assets/` directory and no binary in the tree: every texture,
model, map and sound is generated by the code above.

## 7. Milestones

Done in v3:

- **R3** — box3d removed, convex-brush collision, `sim_add_brush` +
  `sim_trace_ray` ABI, ramp/degenerate-brush/ray tests (13 total).
- **R4** — brush map pipeline with baked lighting; original maps `foundry`
  (arena) and `practice` (movement greybox); dust2 and all ref-asset loading
  deleted.
- **R5** — procedural textures, characters, weapons, viewmodel; per-weapon and
  per-material audio; dynamic crosshair; decals, tracers, muzzle flash.
- **R6** — shift-walk and scroll-jump; `mapcheck` tool; build no longer stages
  Valve-derived assets into `dist/`.
- **R7** (api v3) — multi-player sim: roster of entities, player health and
  damage, teams, kills/deaths, respawn, per-tick event list. Bots that play
  through the same pmove/weapons path. FFA/team/range modes with authored,
  team-tagged spawns. AWP scope as sim state. Bhop easing (jump buffer +
  stamina). Footsteps as a sim event, carrying material and position. Two new
  maps (`depot`, `silo`). Positional audio with wall-count occlusion; enemies
  opt-in; death camera; HUD health/killfeed/TAB scoreboard, in-game map
  switcher.
- **R9** (client only) — on-screen controls for phones and tablets: floating
  move stick, look pad, and a fire/jump/duck/reload/scope/weapon cluster, all
  feeding the same `InputCommand` the keyboard does. Auto-hop makes bunny
  hopping a held button rather than a tap the touchscreen can't deliver.
- **R8** (api v3, unchanged snapshot) — wallbang penetration with per-material
  hardness and shootable cover in every map; bot skill as a continuous dial
  rather than three presets; stair rises brought under the step height (silo to
  ramps, depot to ten steps) with `stairs()` enforcing it, plus camera step
  smoothing so a climb reads as a slope.

Content update (2026-09-05): Silo now has a 1536u square floor, a 224u central
crosscut and four 192u-wide balcony ramps. Relay adds an original orbital bridge
hall with three upper routes and a continuous lower floor, four return ramps,
sloped roof supports and procedural alloy/deck/cool-light textures. The map
checker walks both maps' main routes in both directions using the real sim,
including all ramps; a spawn/drop check alone cannot detect a blocked corridor.
Relay's open roof now reveals a procedural starfield and ringed planet. Four
corner sniper platforms have walkable ramps, canopies and crouch cover. Extra
bridge/gallery cover and two lower bulkheads leave a sheltered route across the
arena. Map checks verify access to each firing position and its sightline onto
the bridge, plus the lower crossing's protection from all four towers. The sky
is a cached 512px-per-face cubemap generated once at load, with no binary assets.
Its inclined rings compare depth against the planet, and a cratered moon in a
second direction carries city lights on its dark side. Relay also has two flush
glass floor viewports and two observation alcoves through the side galleries.
The glass is a solid brush with a translucent procedural texture; map checks
verify both walkable collision and the absence of opaque geometry behind it.
Two bridge cover blocks now rise 112u, shielding players from elevated angles.

Content update (2026-09-06): Foundry opens its central furnace roof to a
procedural smoky dusk sky. A perimeter canopy and two steel lighting gantries
retain the industrial silhouette and sodium light pools. Cooler ambient fill
keeps players readable underneath. Map checks verify the roof opening and walk
the outer ring, both catwalk ramps and both pit stairs in both directions.

Next, in order:

- **M-net** — authoritative server: compile the sim native (already proven by
  the test binary), WebRTC DataChannels (libdatachannel server-side, browser
  API client-side), WebSocket signaling, client prediction + reconciliation,
  snapshot delta vs last-acked. Budget ≤30 kB/s down per client. Harness:
  150 ms + 5% loss must stay playable. The roster/event snapshot from R7 is
  already the shape this wants to delta-encode.
- **M-bots+** — standing-hull route sampling, waypoint pathing and reload cover
  landed in September 2026. Next: crouch-only routes and coordinated tactics.
- **M-modes+** — round loop, buy menu, defuse.
- **M-content** — more maps; a TrenchBroom `.map` importer feeding
  `sim_add_brush` if hand-authoring in TS gets tiring; armour.
- **M-polish** — reload/draw viewmodel animations landed in September 2026;
  the 1.6-remaster art pass (lightmaps, rebuilt models, GoldSrc animation,
  layered audio with a fixed room reverb) in November 2026.
- **M-assets (CS 1.6 asset & `.map` pipeline)** — landed on
  `feat/cs16-assets-pipeline`:
  - Standard TrenchBroom / Valve-220 `.map` importer (`client/src/map/mapformat.ts`)
    supporting per-face UV offset/scale/rotation, `light_environment`,
    `prop_static`, and `infodecal`, plus flagship sunlit compound map `dustyard`
    (`client/src/map/maps/dustyard.map`).
  - Vetted CC0 & original assets in `client/public/assets/` (all recorded in
    `PROVENANCE.md`): 22 photo-sourced/bespoke 1.6 textures + GoldSrc
    `r_detailtextures` detail map, 7 CC0 `.glb` world props & firearms, and
    15 CC0 field-recorded firearm/reload/footstep `.mp3` samples routed through
    the existing HRTF panner, occlusion, and reverb.
  - ACES Filmic tone mapping, padded lightmap atlas charts, directional
    `light_environment` sun + sky fill, per-material bullet holes + wall blood
    splatters, knife slash animation, bot yaw/pitch interpolation, and pooled FX.
- **M-lighting (Lighting Quality Buff)** — landed on `feat/m2-lighting-buff`:
  - Upgraded lightmap baker (`client/src/map/build.ts`): 12u luxel density packed
    into a 2048px-wide half-float HDR atlas with 1px gutters and corner/border
    extrusion, 4-sample jittered solar disc penumbras, 8-ray stratified
    hemisphere gather (smooth distance-weighted contact AO + continuous sky
    visibility), 2-bounce color-bleeding radiosity via cached surface links +
    O(log N) normal-bucketed chart index, and edge-preserving bilateral denoise.
  - Unified directional + hemisphere world light probe (`sampleLightProbe`)
    driving character shading, GLB prop tinting, and camera-space directional
    key + sky/ground fill on the first-person viewmodel.
  - Pooled real-time dynamic muzzle-flash world lights (`MAX_WORLD_FLASHES = 4`):
    `THREE.PointLight`s for characters/props paired with shared `uFlashPos` /
    `uFlashColor` uniforms injected into the GoldSrc world shader (`dlight_t`
    feel in dark tunnels/interiors).
  - Headless radiosity, penumbra, light-probe, and atlas-budget regression suite
    (`npm run test:lighting`).
- **M-source-metro (Source + Subtle PSX Feel & Underground Metro Default Map)** — landed on `feat/source-metro-overhaul`:
  - New default map **`metro`** (`client/src/map/maps/metro.map`, TrenchBroom
    Valve-220): nighttime underground subway station with damp glazed-tile
    platforms, sunken tracks, walkable parked commuter train car with glowing
    headlights and warm cabin strip, overhead glass-and-steel skybridge, warm
    amber West maintenance corridor, flickering fluorescent fixture, backlit
    station signs, turnstiles, benches, and an open midnight street skylight
    (`nightSky()`).
  - Source + subtle PSX rendering stack (`client/src/renderer.ts`,
    `client/src/map/build.ts`): `EffectComposer` with `HalfFloatType` MSAA
    target, selective `UnrealBloomPass` for HDR emissives/muzzle flashes,
    custom ACES + Source split-tone + 4×4 Bayer ordered dither finish pass,
    wet-tile/terrazzo/steel Fresnel specular sheen + muzzle-flash Blinn-Phong
    glints, additive Fresnel volumetric light cones, and Quake/HL fluorescent
    flicker envelope.
  - 95% Source first-person feel (`client/src/viewmodel.ts`,
    `client/src/input.ts`): inertial mouse-look weapon sway, subtle strafe
    camera/gun roll (`cl_rollangle`), critically damped landing spring dip,
    pistol slide blowback & rifle bolt reciprocation on fire, crouch tuck, and
    `F`-key weapon inspect.
  - Upgraded Blender 5.3 low-poly weapons (`ak47`, `m4a1`, `mp5`, `knife` with
    tritium sights & cavity vertex AO), sculpted gloved hands with wristwatch
    & creased BDU sleeves, and bespoke metro textures/props, plus subtle
    underground metro room-tone ambience (`client/src/audio.ts`).

## 8. Rules that don't change

- No gameplay logic in TS. Tuning lives in `sim/include/cs/sim.h` and
  `sim/src/weapons.cpp`.
- Bots run the same `pmove_run`/`weapons_run` as the player. No bot-only
  movement, no bot-only accuracy fudge — only the InputCommand differs.
- Collision geometry is authored brushes, never a display mesh. A display mesh
  as collision is what caused every bug in the v2 dust2 handoff.
- GPL engines (Quake, xash3d) are *behavior* references only — no code copied.
  The brush trace and winding clipper are standard published geometry, written
  fresh here.
- New art is generated in code, or original/CC0 with provenance recorded in the
  commit that adds it. There is no `assets/` directory and no binary in the
  tree; the reference packs that used to sit there were deleted once every
  model, texture and sound was procedural.
- `vite.config.ts` `publicDir` must never be repointed at a directory of
  binaries — Vite copies it verbatim into `dist/`.
