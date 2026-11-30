'use strict'

const { goals: Goals } = require('mineflayer-pathfinder')
const Vec3 = require('vec3')
const { isOwnBot } = require('./names')
const { standFor, findSupports, findSource, countMaterials, ACCEPTED } = require('./build')

// ---------------------------------------------------------------------------
// Core helpers (shared by orders + autonomous AI)
// ---------------------------------------------------------------------------

function getPlayerEntity (bot, name) {
  const info = bot.players[name]
  if (info && info.entity && info.entity !== bot.entity) return info.entity
  return null
}

// Best melee weapon in inventory, strongest first. Returns null with fists.
const WEAPON_ORDER = [
  'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'golden_axe', 'wooden_axe'
]

// Rank of each weapon by strength (lower = better). Built once at load; a
// single inventory pass then picks the best, instead of the old 12 separate
// `find()` scans per call.
const WEAPON_RANK = (() => {
  const m = new Map()
  WEAPON_ORDER.forEach((n, i) => m.set(n, i))
  return m
})()

function bestWeapon (bot) {
  const items = bot.inventory.items()
  let best = null
  let bestRank = Infinity
  for (const it of items) {
    const r = WEAPON_RANK.get(it.name)
    if (r !== undefined && r < bestRank) { bestRank = r; best = it }
  }
  return best
}

async function ensureWeapon (farm, bot, s) {
  const now = Date.now()
  if (now < s.nextEquipCheckAt) return
  s.nextEquipCheckAt = now + 5000 // re-scan at most every 5s (e.g. after /give)
  try {
    const held = bot.heldItem
    if (held && WEAPON_ORDER.includes(held.name)) return
    const w = bestWeapon(bot)
    if (w) await bot.equip(w, 'hand')
  } catch (_) {}
}

function stopMoving (farm, bot) {
  const s = bot._farm
  try { bot.pathfinder.stop() } catch (_) {}
  try { bot.clearControlStates() } catch (_) {}
  farm.pathfinding.delete(bot)
  s.moving = false
  s.goalSig = null
  s.forwardIntent = false
  s.unstuckRecoverUntil = 0 // never keep hopping after we stopped on purpose
  s.jumpHeld = false
  s.strafeHeld = false
}

// Release only the side/hop controls the unstuck ladder may have pressed, so
// we never leave a bot strafing sideways forever after it recovered.
function releaseSideControls (bot) {
  const s = bot._farm
  try { bot.setControlState('jump', false) } catch (_) {}
  if (s.strafeHeld) {
    try { bot.setControlState('left', false) } catch (_) {}
    try { bot.setControlState('right', false) } catch (_) {}
    s.strafeHeld = false
  }
  s.jumpHeld = false
  s.unstuckRecoverUntil = 0
}

// Aim at an entity's head/chest the way a real player keeps their crosshair
// glued to what they're hitting.
//
// Where ON a target to aim: upper chest, not feet — players don't aim at the
// ground in a fight, and not at the crosshair-perfect centre either.
function chestOf (target) {
  const h = Math.min(1.6, Math.max(0.9, (target.height || 1.8) * 0.85))
  return target.position.offset(0, h, 0)
}

// Aiming has to look like a PERSON turning their head, or everything else is
// wasted. Three details make or break it:
//
//   1. Aim at the ENTITY, not its ground XZ. `straightWalk` looks at
//      (x, MY eye height, z), so a bot chasing someone up a hill stares dead
//      horizontal — instantly readable as a bot.
//   2. Turn, don't snap. The old code called lookAt(..., force=true) straight
//      onto the chest every 50ms: a perfect mechanical lock, no ramp-up, no
//      overshoot, no drift. Anticheats graph this (constant angular velocity
//      onto a moving point) and it is half of what reads as killaura.
//      Now an eased aim point CHASES the chest over several ticks — a real
//      turn takes ~150-300ms.
//   3. Never hold dead still. A small "hand wobble" offset re-rolls every
//      couple hundred ms so the crosshair drifts a degree or two off target,
//      like a mouse being held rather than a value being assigned.
//
// force=true on lookAt keeps it synchronous (rotation queued for the next
// physics packet) so this stays safe to call at tick rate.
const AIM_EASE = 0.4 // fraction of the remaining angle closed per 50ms look

// Project the bot's CURRENT view direction out to the target's distance, so a
// newly acquired target is acquired with a visible turn instead of a one-tick
// flick onto them. Returns null when we don't know the view (headless test
// stubs, world not settled) and callers fall back to aiming directly.
function gazePoint (bot, chest) {
  try {
    const e = bot.entity
    if (typeof e.yaw !== 'number' || typeof e.pitch !== 'number') return null
    const eyeH = typeof e.eyeHeight === 'number' ? e.eyeHeight : (e.height || 1.8) * 0.9
    const eye = e.position.offset(0, eyeH, 0)
    const csP = Math.cos(e.pitch), snP = Math.sin(e.pitch)
    const csY = Math.cos(e.yaw), snY = Math.sin(e.yaw)
    // Same pitch/yaw -> direction conversion mineflayer uses to cast the
    // entity at the cursor; copying theirs avoids any sign disagreement.
    const dir = Vec3(-snY * csP, snP, -csY * csP)
    const dist = eye.distanceTo(chest)
    if (!isFinite(dist) || dist <= 0.05) return null
    return eye.plus(dir.normalize().scaled(dist))
  } catch (_) {
    return null
  }
}

function faceTarget (bot, target, s) {
  if (!target || !target.position || !bot.entity) return false
  const now = Date.now()
  // 20Hz matches the client's own rotation packet rate; faster is just noise.
  if (s && now < (s.nextLookAt || 0)) return true
  if (s) s.nextLookAt = now + 50

  const chest = chestOf(target)
  if (!s) { try { bot.lookAt(chest, true) } catch (_) {} return true }

  // New target (or first look): pick up from wherever the view ALREADY
  // points. Snapping from a standing stare onto a fresh target in one tick is
  // exactly where an aimbot is easiest to spot.
  if (s.aimFor !== target || !s.aimPt) {
    s.aimFor = target
    s.aimPt = gazePoint(bot, chest) || chest.clone()
    s.wobAt = 0
  }

  // Hand wobble: a couple of degrees of drift, re-rolled every 180-500ms.
  if (!s.wobAt || now >= s.wobAt) {
    s.wobAt = now + 180 + Math.random() * 320
    s.wob = {
      x: (Math.random() - 0.5) * 0.22,
      y: (Math.random() - 0.5) * 0.16,
      z: (Math.random() - 0.5) * 0.22
    }
  }

  // Ease toward the wobbled aim point. This single line is the difference
  // between "a player turned to look at you" and "a value was assigned".
  const want = Vec3(chest.x + s.wob.x, chest.y + s.wob.y, chest.z + s.wob.z)
  s.aimPt = Vec3(
    s.aimPt.x + (want.x - s.aimPt.x) * AIM_EASE,
    s.aimPt.y + (want.y - s.aimPt.y) * AIM_EASE,
    s.aimPt.z + (want.z - s.aimPt.z) * AIM_EASE
  )

  try { bot.lookAt(s.aimPt, true) } catch (_) {}
  return true
}

// How far the eased aim still is from the target's chest, in blocks. Used to
// withhold the swing until the turn has actually completed.
// Returns the SQUARED distance: the sole caller only compares it against a
// threshold (`> AIM_ON`), so squaring both sides gives the identical verdict
// without a sqrt on the per-swing path.
function aimError2 (bot, target) {
  const s = bot._farm
  if (!s || !s.aimPt || !target || !target.position) return 0
  try {
    const c = chestOf(target)
    const ax = s.aimPt.x - c.x
    const ay = s.aimPt.y - c.y
    const az = s.aimPt.z - c.z
    return ax * ax + ay * ay + az * az
  } catch (_) { return 0 }
}

// Fallback used while a real path is being rate-limited: walk toward the goal
// in a straight line, but JUMP and strafe when we bump into something so we
// don't just faceplant into a wall forever.
//
// `aimAt` (optional) is an entity position to LOOK at while walking. When it is
// omitted we look at the goal horizontally, which is right for "walk to these
// coordinates" but wrong for chasing a moving player.
function straightWalk (farm, bot, pos, aimAt) {
  const s = bot._farm
  if (s.goalInFlight) return // pathfinder is already navigating this bot
  const from = bot.entity.position
  const dx = pos.x - from.x
  const dz = pos.z - from.z
  if (dx * dx + dz * dz < 1.44) { // Math.hypot(dx, dz) < 1.2, minus the sqrt
    bot.setControlState('forward', false)
    s.forwardIntent = false
    return
  }
  const look = aimAt || Vec3(pos.x, from.y + bot.entity.height, pos.z)
  bot.lookAt(look).catch(() => {})
  bot.setControlState('forward', true)
  s.forwardIntent = true // tells the unstuck watchdog we MEANT to move

  // blocked-detection: barely moved in the last ~900ms -> hop + strafe
  const now = Date.now()
  if (!s.lastPos || now - s.lastCheckAt >= 900) {
    if (s.lastPos) {
      // Squared comparison (< 0.15 blocks, sqrt monotonic).
      const bdx = s.lastPos.x - from.x
      const bdy = s.lastPos.y - from.y
      const bdz = s.lastPos.z - from.z
      if (bdx * bdx + bdy * bdy + bdz * bdz < 0.0225) {
        s.blocked = true
        s.strafeLeft = !s.strafeLeft
        bot.setControlState('jump', true)
        s.jumpHeld = true
        setTimeout(() => {
          try {
            if (bot._farm && bot._farm.jumpHeld) bot.setControlState('jump', false)
          } catch (_) {}
        }, 400)
      } else {
        s.blocked = false
      }
    } else {
      s.blocked = false
    }
    s.lastPos = from.clone()
    s.lastCheckAt = now
  }
  if (s.blocked) {
    bot.setControlState('left', s.strafeLeft)
    bot.setControlState('right', !s.strafeLeft)
    s.strafeHeld = true
  } else if (s.strafeHeld) {
    // We un-blocked: let go of the strafe or the bot slides sideways forever.
    bot.setControlState('left', false)
    bot.setControlState('right', false)
    s.strafeHeld = false
  }
}

// ---------------------------------------------------------------------------
// Unstuck watchdog
//
// The common failure mode: a bot drives into a 1-block step (or another bot)
// and holds forward forever. The straight-walk fallback had hop logic, but
// while the PATHFINDER owns the controls there was no recovery at all — so
// bots wedged against ledges and never climbed.
//
// This runs on every tick for every bot that WANTS to move but hasn't moved
// for `unstuck.afterMs`, and escalates:
//   level 1: hold JUMP            -> hop the step we're pressed against
//   level 2: JUMP + strafe        -> shuffle off a corner / around a block
//   level 3: abandon the path     -> walk a fresh heading out, then recompute
// Real progress resets the whole ladder.
// ---------------------------------------------------------------------------

function headingLook (bot, yaw) {
  const from = bot.entity.position
  const dx = -Math.sin(yaw) // minecraft yaw -> unit direction
  const dz = Math.cos(yaw)
  return Vec3(from.x + dx * 3, from.y + bot.entity.height, from.z + dz * 3)
}

// Level 3: we own the controls — walk a new heading and hop while shuffling.
function shuffleWalk (bot, now) {
  const s = bot._farm
  try {
    bot.lookAt(headingLook(bot, s.unstuckYaw || 0)).catch(() => {})
    bot.setControlState('forward', true)
    bot.setControlState('sprint', false)
    s.forwardIntent = true
  } catch (_) {}
  if (!s.unstuckHopAt || now >= s.unstuckHopAt) { // pulse the jump key
    s.unstuckHopAt = now + 350
    s.unstuckHopUntil = now + 300
  }
  try {
    const held = now < (s.unstuckHopUntil || 0)
    bot.setControlState('jump', held)
    s.jumpHeld = held
  } catch (_) {}
}

function escalateStuck (farm, bot, now) {
  const s = bot._farm
  const cfg = farm.config.unstuck || {}

  s.unstuckLevel = Math.min((s.unstuckLevel || 0) + 1, 3)
  s.unstuckSince = 0 // the NEXT step needs a fresh no-progress window
  s.unstuckPos = bot.entity.position.clone()

  if (s.unstuckLevel === 1 || s.unstuckLevel === 2) {
    // CRITICAL: the pathfinder re-asserts forward/jump on EVERY PHYSICS TICK
    // (20/s — see monitorMovement in mineflayer-pathfinder), so if we leave it
    // running it overwrites our hop within ~50 ms and the bot never actually
    // jumps. Stop the path first, then drive the controls ourselves.
    clearGoal(farm, bot)
    s.unstuckRecoverUntil = now + (cfg.holdJumpMs ?? 450)
    if (s.unstuckLevel === 2) {
      s.unstuckStrafe = !s.unstuckStrafe
      s.strafeHeld = true
      try {
        bot.setControlState('left', s.unstuckStrafe)
        bot.setControlState('right', !s.unstuckStrafe)
      } catch (_) {}
    }
    return
  }

  // Level 3: this route is hopeless. Stop the path entirely and walk our own
  // way out (roughly the way we were facing, but angled off the obstacle),
  // then let the order recompute a completely fresh goal.
  clearGoal(farm, bot)
  releaseSideControls(bot)
  const yaw = bot.entity.yaw || 0
  s.unstuckYaw = yaw + (Math.random() < 0.5 ? 1 : -1) * (Math.PI / 2.4)
  s.unstuckJitterUntil = now + (cfg.shuffleMs ?? 1200)
  s.unstuckHopAt = 0
  s.unstuckHopUntil = 0
  shuffleWalk(bot, now)
}

// Returns TRUE when the watchdog is actively driving this bot (the caller
// must not touch the controls), false when normal order/AI logic should run.
function unstuckTick (farm, bot) {
  const s = bot._farm
  const cfg = farm.config.unstuck || {}
  if (cfg.enabled === false) return false
  const now = Date.now()

  // --- phase A: self-directed shuffle in progress (level 3) ----------------
  if (s.unstuckJitterUntil && now < s.unstuckJitterUntil) {
    shuffleWalk(bot, now)
    return true
  }
  if (s.unstuckJitterUntil) { // window just ended: back to normal orders
    s.unstuckJitterUntil = 0
    s.unstuckLevel = 0
    s.unstuckSince = 0
    s.unstuckPos = null
    s.unstuckAt = 0
    s.goalSig = null // force a FRESH path on the next tick
    releaseSideControls(bot)
    try { bot.setControlState('forward', false) } catch (_) {}
    s.forwardIntent = false
  }

  // --- phase C: does this bot even want to move? ---------------------------
  // Still "wants to move" while we're mid-recovery: clearing the path for the
  // hop sets moving/goalInFlight false, but we obviously haven't given up.
  const inRecovery = Boolean(s.unstuckRecoverUntil && now < s.unstuckRecoverUntil)
  const wants = Boolean(s.moving || s.goalInFlight || s.forwardIntent || inRecovery || s.unstuckLevel > 0)
  if (!wants) {
    if (s.jumpHeld || s.strafeHeld || s.unstuckRecoverUntil) releaseSideControls(bot)
    s.unstuckLevel = 0
    s.unstuckSince = 0
    s.unstuckPos = null
    s.unstuckAt = 0
    return false
  }

  // --- phase B: keep pressing jump/strafe while in a recovery state -------
  // The pathfinder is STOPPED for levels 1-2, so we own the controls entirely
  // and must hold forward ourselves (it would have been doing that for us).
  if (s.unstuckLevel >= 1) {
    try {
      bot.setControlState('forward', true) // walk INTO the ledge while hopping
      bot.setControlState('sprint', false)
      s.forwardIntent = true
      bot.setControlState('jump', true) // hold: minecraft re-jumps each landing
      s.jumpHeld = true
      if (s.unstuckLevel >= 2) {
        bot.setControlState('left', s.unstuckStrafe)
        bot.setControlState('right', !s.unstuckStrafe)
        s.strafeHeld = true
      }
    } catch (_) {}
  } else if (inRecovery) {
    releaseSideControls(bot) // recovery window expired -> stop hopping/strafing
  }

  // --- phase D: sample progress -------------------------------------------
  const sampleMs = cfg.sampleMs ?? 400
  // Clamped at 0 so the squared comparison below stays equivalent to the old
  // `moved >= minMove` for any config value (sqrt is only monotonic on >= 0).
  const minMove = Math.max(0, cfg.minMoveBlocks ?? 0.35)
  if (s.unstuckAt && now - s.unstuckAt < sampleMs) return false

  const pos = bot.entity.position
  if (!s.unstuckPos) {
    s.unstuckPos = pos.clone()
    s.unstuckAt = now
    s.unstuckSince = now
    return false
  }
  // Squared distance: the only use below is `moved >= minMove` (sqrt is
  // monotonic on >= 0, so the verdict is identical).
  const mdx = pos.x - s.unstuckPos.x
  const mdy = pos.y - s.unstuckPos.y
  const mdz = pos.z - s.unstuckPos.z
  const moved2 = mdx * mdx + mdy * mdy + mdz * mdz
  s.unstuckPos = pos.clone()
  s.unstuckAt = now

  if (moved2 >= minMove * minMove) { // making progress -> clear the ladder
    s.unstuckLevel = 0
    s.unstuckSince = 0
    releaseSideControls(bot) // let go of hop + strafe, we're free
    return false
  }
  if (!s.unstuckSince) s.unstuckSince = now
  if (now - s.unstuckSince >= (cfg.afterMs ?? 1400)) {
    escalateStuck(farm, bot, now)
    // Level 3 takes over THIS tick: if we returned false, the order logic
    // below would immediately re-create the very goal we just abandoned.
    if (s.unstuckLevel >= 3) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Global A* rate limiter
//
// mineflayer-pathfinder computes paths SYNCHRONOUSLY inside the physics tick
// (up to pathfinder.tickTimeout ms each). With ~100 bots that can freeze the
// whole event loop -> delayed keepalives -> every bot shows 1 bar of ping on
// the server. We therefore allow at most maxPathfindsPerSecond path computes
// across the entire farm; bots over the limit walk straight for one tick and
// retry. Combined with tickTimeout=5ms the worst case is ~20% of one core.
// ---------------------------------------------------------------------------

function pfAllowed (farm) {
  const now = Date.now()
  if (now - farm.pfWindowStart >= 1000) {
    farm.pfWindowStart = now
    farm.pfCount = 0
  }
  if (farm.pfCount >= (farm.config.maxPathfindsPerSecond || 40)) return false
  farm.pfCount++
  return true
}

// Requests a real pathfinder goal, but only when the goal "signature"
// changed (target moved far enough) AND the global rate limit allows it.
//
// IMPORTANT: this version of mineflayer-pathfinder exposes no `pathfinder.goal`
// property, so we track "is a path in flight" ourselves (s.goalInFlight).
// Re-issuing setGoal while the previous path is still being computed RESETS
// that path — the bot would restart from scratch forever and never move.
// `makeGoal` is a FACTORY, invoked only once we know we will actually call
// setGoal (signature changed AND the rate limiter allows it). Constructing a
// GoalNear on every tick just to discard it in the early-return paths was
// ~3k allocations/sec farm-wide across chase/follow/goto/build/formation.
function applyGoal (farm, bot, sig, makeGoal) {
  const s = bot._farm

  if (s.goalSig === sig && s.goalInFlight) {
    // Same goal already running. Give it time; only re-issue if the pathfinder
    // has gone quiet (no path computed, nothing moving) for a few seconds.
    if (bot.pathfinder.isMoving() || Date.now() - (s.goalSetAt || 0) < 6000) {
      s.moving = true
      return true
    }
  }

  if (!pfAllowed(farm)) return false // over budget: straight-walk and retry next tick

  s.goalSig = sig
  s.goalInFlight = true
  s.goalSetAt = Date.now()
  farm.pathfinding.add(bot)
  try {
    bot.setControlState('left', false)
    bot.setControlState('right', false)
    bot.pathfinder.setGoal(makeGoal(), false)
  } catch (err) {
    s.goalInFlight = false
    s.goalSig = null
    farm.log.warn(`[behavior] ${s.name}: setGoal failed: ${err.message}`)
  }
  s.moving = true
  return true
}

function clearGoal (farm, bot) {
  const s = bot._farm
  if (farm.pathfinding.has(bot)) {
    try { bot.pathfinder.stop() } catch (_) {}
    farm.pathfinding.delete(bot)
  }
  s.goalSig = null
  s.goalInFlight = false
  s.moving = false
}

// Called from the manager when the pathfinder reports a terminal result, so
// our own "path in flight" bookkeeping never gets stuck.
function onPathResult (farm, bot, result) {
  const s = bot._farm
  if (!s) return
  if (result && result.status === 'noPath') {
    s.goalInFlight = false
    s.goalSig = null
    s.moving = false
  }
}

function onGoalReached (farm, bot) {
  const s = bot._farm
  if (!s) return
  s.goalInFlight = false
  s.goalSig = null
  s.moving = false
}

// ---------------------------------------------------------------------------
// Reusable movement / combat primitives (used by both orders and AI)
// ---------------------------------------------------------------------------

// Vanilla survival melee reach, measured feet-to-feet like the server does
// (~3.0 blocks). Swinging further is not "good aim", it is reach extension —
// the loudest cheat there is. Hard cap regardless of what config asks for.
const LEGIT_REACH = 3.0

// Swing distance, latency-compensated.
//
// The swing packet crosses the relay tunnel BEFORE the server judges it, and
// vanilla re-checks distance at ARRIVAL, not at send. On a laggy free relay
// (median 1-3s) both fighters have moved by then — a swing sent at a
// "legit" 3.0 arrives at 4-5 blocks and registers to every watching player
// (and every anticheat) as a reach hack. So the swing distance SHRINKS with
// measured ping: on a fast relay bots fight at normal reach; on a slow one
// they close to point-blank; past ~1.5s RTT melee through the tunnel is
// geometrically impossible without cheating, so they stop swinging entirely
// and the fight reads as pursuit — which is all anyone can see anyway.
function swingReachFor (bot) {
  const rtt = (bot.player && Number(bot.player.ping)) || 0
  if (rtt > 1500) return 0 // no swings through junk tunnels: pursuit only
  if (rtt > 700) return 2.4
  return LEGIT_REACH // <=700ms: vanilla behaviour, full legit reach
}

// Aim-band: a swing is withheld until the eased aim is within this of the
// chest. At 3 blocks, 0.45 is ~8 degrees — generous for a steady human, but
// it only ever gates "still turning to face them".
const AIM_ON = 0.45

// Only blocks that actually COLLIDE count as cover: tall grass and flowers
// between two players must not stop a swing (they don't in vanilla).
const SOLID = block => Boolean(block) && block.boundingBox === 'block'

// Can this bot SEE the target right now? Without this check bots happily
// swing at people through walls — the single most recognizable cheat in the
// game.
//
// DEFAULT-DENY: only a clean raycast that finds NO cover permits a swing.
// Headless stubs and pre-world bots have no world to test against and keep
// the old "visible" answer (combat must not freeze on missing data); but if a
// REAL world throws mid-raycast we answer NO SIGHT and the fight falls back
// to pathing around — vanilla does NOT re-check walls server-side on attack,
// so every "assume visible" here is a wallhack the whole server can see.
async function canSee (bot, target) {
  if (!bot.entity || !target || !target.position) return true
  if (!bot.world || typeof bot.world.raycast !== 'function') return true
  try {
    const e = bot.entity
    const eyeH = typeof e.eyeHeight === 'number' ? e.eyeHeight : (e.height || 1.8) * 0.9
    const eye = e.position.offset(0, eyeH, 0)
    const chest = chestOf(target)
    const delta = chest.minus(eye)
    // vec3 exposes norm(), not length() — getting this wrong throws, and the
    // catch below must NEVER answer "visible".
    const range = delta.norm()
    if (!isFinite(range) || range <= 0.05) return true
    // Range stops AT the chest: blocks behind the target are irrelevant.
    const hit = await Promise.resolve(bot.world.raycast(eye, delta.normalize(), range, SOLID))
    return !hit
  } catch (_) {
    return false // world misbehaving: rather a shy bot than a wallhack
  }
}

// Swing cadence. A fixed 600ms metronome is one of the most reliable bot
// tells there is — graph a fight and it shows a sine wave. Real players click
// in bursts around their weapon's cooldown and pause while they reposition,
// so jitter the interval and occasionally take a beat.
function humanClickDelay (cfg) {
  const base = (cfg && cfg.attackIntervalMs) || 600
  let ms = base * (0.55 + Math.random() * 0.7) // 0.55x .. 1.25x of base
  if (Math.random() < 0.15) ms += 450 + Math.random() * 700 // hesitate
  return Math.round(ms)
}

// Chase and strike a target entity. Returns nothing; drives controls directly.
async function doEngage (farm, bot, target) {
  const s = bot._farm
  const cfg = farm.config
  // Squared distance: every use below is a COMPARISON, so skipping the sqrt
  // makes identical decisions (sqrt is monotonic) on the hottest per-fight path.
  const ePos = bot.entity.position
  const tPos = target.position
  const dxE = ePos.x - tPos.x
  const dyE = ePos.y - tPos.y
  const dzE = ePos.z - tPos.z
  const dist2 = dxE * dxE + dyE * dyE + dzE * dzE

  // TACTICAL BRAIN HOOKS — once per fight, never inside the swing loop, and
  // optional-chained so headless test stubs without a brain keep working.
  // Rate limits live in Farm.noteTactical; here we only notice the EVENTS.
  if (s.shoutTarget !== target.username) {
    s.shoutTarget = target.username // new fight: allow one shout per kind again
    s.shoutHurt = false
    s.lastSwingAt = 0
    farm.noteTactical?.(bot, 'engage', {
      target: target.username,
      health: Math.round((bot.health ?? 20) / 2)
    })
  }
  if (!s.shoutHurt && bot.health !== undefined && bot.health < 8) {
    s.shoutHurt = true
    farm.noteTactical?.(bot, 'hurt', { health: Math.round(bot.health / 2) })
  }

  if (dist2 <= cfg.attackRange * cfg.attackRange) {
    const now = Date.now()

    // Line of sight, cached ~100ms: a raycast per bot per tick would be
    // wasteful with a few hundred fighters.
    if (now >= (s.losAt || 0)) {
      s.losOk = await canSee(bot, target)
      s.losAt = now + 100
    }

    // Strict: only a POSITIVE sighting permits the close-range fight block.
    // `undefined` (not yet computed) and `null` (test default) must not read
    // as "visible" — vanilla never re-checks walls on attack, so every
    // lenient branch here is a wallhack on the receiving end.
    if (s.losOk === true) {
      // In reach AND visible: stop pathing, watch them, prepare to strike.
      if (farm.pathfinding.has(bot)) clearGoal(farm, bot)
      bot.setControlState('sprint', false)
      await ensureWeapon(farm, bot, s)

      // Keep eyes on the target EVERY tick, not just when we entered range:
      // knockback and their own movement both drag the aim off between swings.
      faceTarget(bot, target, s)

      // Latency-compensated swing distance (see swingReachFor). Through a
      // junk tunnel (srRaw 0) bots still approach and strafe like fighters —
      // a high-ping player missing every swing looks the same — they just
      // never send the hit packet that would land at reach-hack distance.
      const srRaw = swingReachFor(bot)
      const sr = srRaw > 0 ? srRaw : 2.0

      if (dist2 > (sr + 0.05) * (sr + 0.05)) {
        // Inside the approach ring but not yet in swing range: walk the last
        // half-block in, the way a person closes distance. Standing frozen at
        // ring edge would be its own tell, and so would swinging from there.
        bot.setControlState('forward', true)
        return
      }

      bot.setControlState('forward', false)

      // Circle-strafe, but with jittered timing. A constant 900ms toggle is a
      // metronome no human keeps, and it is one of the most reliable bot tells.
      if (now >= s.nextStrafeAt) {
        s.strafeLeft = Math.random() < 0.5 ? !s.strafeLeft : s.strafeLeft
        // Sometimes hold the same direction longer (real players commit to a
        // side), sometimes flip immediately.
        s.nextStrafeAt = now + (350 + Math.random() * 900)
      }
      bot.setControlState('left', s.strafeLeft)
      bot.setControlState('right', !s.strafeLeft)

      // Occasional hop mid-fight: humans strafe-jump to make themselves harder
      // to hit. Pulsed, never held, so it can't wedge the bot on a block edge.
      if (Math.random() < 0.02 && !s.jumpHeld) {
        s.jumpHeld = true
        s.unstuckRecoverUntil = now + 350 // borrow the pulse-release timer
        bot.setControlState('jump', true)
      }
      if (s.jumpHeld && now >= s.unstuckRecoverUntil) {
        s.jumpHeld = false
        bot.setControlState('jump', false)
      }

      if (now >= s.nextAttackAt && srRaw > 0 && dist2 <= srRaw * srRaw) {
        if (aimError2(bot, target) > AIM_ON * AIM_ON) {
          // Still turning onto them. Never swing here: the hit packet would
          // overtake the rotation that justifies it, and the server would see
          // a player attacking in a direction they were not yet facing —
          // which is precisely what angle checks flag. Re-check shortly; the
          // aim is already easing in.
          s.nextAttackAt = now + 60
        } else {
          // On target: re-aim (micro-correction) immediately before swinging,
          // since attack() never aims for us.
          faceTarget(bot, target, s)
          try { bot.attack(target) } catch (_) {}
          s.lastSwingAt = now // for kill detection when the entity vanishes
          s.nextAttackAt = now + humanClickDelay(cfg)
        }
      }
      return
    }
    // In reach but a wall is between us: fall through to pathing so the bot
    // walks AROUND the obstruction instead of pounding on a silhouette.
  }

  // Out of reach: real A* path to the target. Goal only recomputed when the
  // target crossed a 2-block grid line (rate-limited globally).
  const p = target.position
  const sig = `atk:${Math.floor(p.x / 2)}:${Math.floor(p.y / 2)}:${Math.floor(p.z / 2)}`
  const range = Math.max(1, Math.floor(cfg.attackRange - 1.2))
  bot.setControlState('sprint', dist2 > 64)
  // Chase WITH our eyes on them, not on the horizon at our own eye height.
  faceTarget(bot, target, s)
  if (!applyGoal(farm, bot, sig, () => new Goals.GoalNear(p.x, p.y, p.z, range))) {
    straightWalk(farm, bot, p, target.position.offset(0, Math.min(1.6, (target.height || 1.8) * 0.85), 0))
  }
}

// Keep `dist` blocks behind a target entity.
async function doFollowEntity (farm, bot, target, dist) {
  // Squared distance: both uses below are comparisons (`<= dist+1`, `> 8`),
  // so skipping the sqrt decides identically (sqrt is monotonic).
  const fp = bot.entity.position
  const tx0 = target.position
  const fdx = fp.x - tx0.x
  const fdy = fp.y - tx0.y
  const fdz = fp.z - tx0.z
  const d2 = fdx * fdx + fdy * fdy + fdz * fdz
  // Bodyguards and followers watch WHO they are escorting, not the horizon.
  faceTarget(bot, target, bot._farm)
  if (d2 <= (dist + 1) * (dist + 1)) {
    if (farm.pathfinding.has(bot)) clearGoal(farm, bot)
    bot.setControlState('forward', false)
    bot.setControlState('sprint', false)
    return
  }
  const p = target.position
  const sig = `fol:${Math.floor(p.x / 3)}:${Math.floor(p.z / 3)}`
  const range = Math.max(1, dist - 1)
  bot.setControlState('sprint', d2 > 64)
  // Track the person we're escorting while closing the gap, not the horizon.
  if (!applyGoal(farm, bot, sig, () => new Goals.GoalNear(p.x, p.y, p.z, range))) {
    straightWalk(farm, bot, p, target.position.offset(0, Math.min(1.6, (target.height || 1.8) * 0.85), 0))
  }
}

// ---------------------------------------------------------------------------
// BODYGUARD: protect one or more players.
//
// Each bot is STABLY assigned one protectee (via stableAssign, so bots don't
// all swap targets every tick). The bot orbits its protectee at a short range,
// and if a hostile comes near, it breaks off and attacks — protectee safety
// beats proximity.
// ---------------------------------------------------------------------------
const BODYGUARD_RANGE = 2.5 // blocks we try to stay within
const BODYGUARD_ALERT = 7   // blocks around the protectee that count as "threatened"

async function doBodyguard (farm, bot, protecteeNames) {
  const s = bot._farm
  const now = Date.now()

  // Lock in our assigned protectee once per order (re-evaluated if they leave).
  if (!s.vip || !protecteeNames.includes(s.vip)) {
    s.vip = stableAssign(s.name, protecteeNames)
  }
  const vip = s.vip
  if (!vip) return

  const vipEnt = getPlayerEntity(bot, vip)

  // 1) RETALIATION: the server told us who attacked our protectee. Hunt that
  //    exact player — this deliberately bypasses isFriendly, so the LEADER is
  //    a valid target here. That's the point: if you hit a protected player,
  //    the bodyguards come for you.
  const hit = farm.vipThreats && farm.vipThreats.get(vip)
  if (hit && now - hit.at >= BODYGUARD_HUNT_MS) {
    // Expired: drop it. The old cleanup line sat INSIDE the fresh-hit branch
    // behind an impossible condition (`< HUNT` && `>= HUNT`) and never ran,
    // so entries only ever accumulated for the process lifetime. Deleting an
    // expired entry changes no decision — the outer branch never engaged on
    // one anyway.
    farm.vipThreats.delete(vip)
  } else if (hit) {
    const foe = getPlayerEntity(bot, hit.attacker)
    if (foe) {
      // Stand down once the attacker leaves the protectee's side — guarding
      // means staying with the VIP, not chasing someone across the map.
      // Squared comparison: both sides are plain numbers (comparison only).
      // The null check MUST stay first — it short-circuits past the access.
      if (!vipEnt) {
        // no VIP in sight: cannot judge proximity — engage anyway, exactly as
        // the old `!vipEnt || dist <= ALERT` short-circuit did (guardTarget
        // included).
        s.guardTarget = hit.attacker
        return doEngage(farm, bot, foe)
      }
      const adx = foe.position.x - vipEnt.position.x
      const ady = foe.position.y - vipEnt.position.y
      const adz = foe.position.z - vipEnt.position.z
      if (adx * adx + ady * ady + adz * adz <= BODYGUARD_ALERT * BODYGUARD_ALERT) {
        s.guardTarget = hit.attacker
        return doEngage(farm, bot, foe)
      }
    }
  }

  // 2) PROXIMITY: any other hostile closing in on OUR protectee.
  const threatRadius = BODYGUARD_ALERT
  const foe = vipEnt
    ? nearestHostile(farm, bot, threatRadius, vipEnt.position)
    : nearestHostile(farm, bot, threatRadius)
  if (foe) {
    s.guardTarget = foe.username
    return doEngage(farm, bot, foe)
  }
  s.guardTarget = null

  // 3) No threat: stay close to the protectee.
  if (!vipEnt) {
    // Protectee out of render distance / offline — hold position, don't wander.
    if (s.moving) stopMoving(farm, bot)
    return
  }
  return doFollowEntity(farm, bot, vipEnt, BODYGUARD_RANGE)
}

// Walk to fixed coordinates. Returns true once we've arrived.
//
// `opts.anyY` (used by wander) makes the target's HEIGHT irrelevant: the
// point is a spot on the map, not a block to stand on exactly. Wander picks
// its Y from the bot's position at pick time, so on any sloped terrain the
// GoalNear target can be buried inside a hill (or hang in mid-air) — A* can
// never satisfy it, the search exhausts, and the bot falls back to
// straight-line walking into the slope. GoalNearXZ ends at the same X/Z
// column at whatever height the terrain actually is, which is what
// "wander over there" really means.
async function doGoto (farm, bot, c, sigPrefix = 'goto', opts = {}) {
  const p = bot.entity.position
  const gdx = p.x - c.x
  const gdz = p.z - c.z
  const yOk = opts.anyY || Math.abs(p.y - c.y) <= 2
  if (gdx * gdx + gdz * gdz <= 2.25 && yOk) { // <= 1.5 blocks
    if (farm.pathfinding.has(bot)) clearGoal(farm, bot)
    bot.setControlState('forward', false)
    return true
  }
  const sig = `${sigPrefix}:${c.x}:${c.y}:${c.z}`
  const makeGoal = opts.anyY
    ? () => new Goals.GoalNearXZ(c.x, c.z, 1)
    : () => new Goals.GoalNear(c.x, c.y, c.z, 1)
  if (!applyGoal(farm, bot, sig, makeGoal)) {
    straightWalk(farm, bot, c)
  }
  return false
}

// ---------------------------------------------------------------------------
// !build: the gather-then-place state machine (one step per tick).
//
// `st` (s.build, created by applyOrder in manager.js) holds:
//   plan       full cell list for the structure (shared by every bot)
//   mine       indices of the cells THIS bot must place (round-robin slice)
//   cursor     next index in `mine` to attempt
//   phase      'work' | 'toSource' | 'digging' | 'pickup'
//   origin     commander's feet (floored); groundSet = 'dx,dz' columns the
//              plan occupies at dy 0 (decides where a bot stands)
//   planned    every cell of the structure as 'x,y,z' — findSource must
//              never dig the work itself (or a teammate's slice of it)
//   digging/placing   in-flight async guards
//   fails      consecutive real placement failures at the current cell
//   noSupAt    when the current cell first lacked any support (30s skip)
//   progressAt last placed cell or gained material (90s watchdog)
//
// Support missing is NOT a failure — another bot may still be building the
// layer underneath, so we wait (the plan guarantees the support exists
// globally). Only a placeBlock/equip that actually THROWS counts toward the
// skip-after-8 budget.
// ---------------------------------------------------------------------------

const BUILD_SKIP_FAILS = 8
const BUILD_NO_SUPPORT_MS = 30000
const BUILD_WATCHDOG_MS = 90000
const BUILD_DIG_TIMEOUT_MS = 15000
const BUILD_PICKUP_TIMEOUT_MS = 6000
const BUILD_NO_SOURCE_MS = 8000

function cellBlock (bot, c) {
  try { return bot.blockAt(new Vec3(c.x, c.y, c.z)) } catch (_) { return null }
}

function finishBuild (farm, bot, st, why) {
  const s = bot._farm
  try { if (farm.pathfinding.has(bot)) clearGoal(farm, bot) } catch (_) {}
  try { bot.clearControlStates() } catch (_) {}
  if (why) farm.log.info(`[build] ${s.name}: ${why} (${st.cursor}/${st.mine.length} cells)`)
  s.build = null
  s.mode = 'idle'
  s.goalSig = null
}

// Gather loop: find a fast material block nearby, walk to it, dig it (the
// dig promise resolves when the block breaks), then walk over the drop.
function gatherTick (farm, bot, st, now) {
  const s = bot._farm

  // Any accepted block in the inventory ends the gather immediately.
  if (countMaterials(bot) >= 1) {
    st.phase = 'work'
    st.source = null
    st.drop = null
    return
  }

  if (st.phase === 'work') { st.phase = 'toSource'; st.gAt = now }
  if (st.phase === 'digging') return // promise callback will move us on

  if (st.phase === 'toSource') {
    if (!st.source) {
      // st.planned = every cell of the structure: never dig our own work.
      st.source = findSource(bot, 6, st.planned)
      if (!st.source) {
        if (now - st.gAt > BUILD_NO_SOURCE_MS) {
          finishBuild(farm, bot, st, 'no diggable material nearby — abandoning')
        }
        return // chunks may still be loading: retry next tick
      }
    }
    const sp = st.source.position
    const p = bot.entity.position
    const sdx = p.x - (sp.x + 0.5)
    const sdz = p.z - (sp.z + 0.5)
    if (sdx * sdx + sdz * sdz > 7.84) { // > 2.8 blocks
      const sig = `buildsrc:${sp.x}:${sp.y}:${sp.z}`
      if (!applyGoal(farm, bot, sig, () => new Goals.GoalNear(sp.x, sp.y, sp.z, 2))) {
        straightWalk(farm, bot, { x: sp.x + 0.5, y: sp.y, z: sp.z + 0.5 })
      }
      return
    }
    if (farm.pathfinding.has(bot)) clearGoal(farm, bot)
    const cur = cellBlock(bot, { x: sp.x, y: sp.y, z: sp.z })
    if (!cur || !ACCEPTED.has(cur.name)) { st.source = null; return } // vanished

    st.phase = 'digging'
    st.digAt = now
    st.digging = true
    bot.dig(cur)
      .then(() => {
        st.digging = false
        st.phase = 'pickup'
        st.drop = { x: cur.position.x, y: cur.position.y, z: cur.position.z }
        st.source = null
        st.pickAt = Date.now()
        st.progressAt = Date.now()
      })
      .catch(() => {
        st.digging = false
        st.source = null
        st.phase = 'toSource'
        st.gAt = Date.now()
      })
    return
  }

  if (st.phase === 'pickup') {
    const d = st.drop
    if (!d) { st.phase = 'work'; return }
    const p = bot.entity.position
    const ddx = p.x - (d.x + 0.5)
    const ddz = p.z - (d.z + 0.5)
    if (ddx * ddx + ddz * ddz > 0.81) { // > 0.9 blocks
      const sig = `builddrop:${d.x}:${d.y}:${d.z}`
      if (!applyGoal(farm, bot, sig, () => new Goals.GoalNear(d.x, d.y, d.z, 0))) {
        straightWalk(farm, bot, { x: d.x + 0.5, y: d.y, z: d.z + 0.5 })
      }
      return
    }
    if (farm.pathfinding.has(bot)) clearGoal(farm, bot)
    if (now - st.pickAt > BUILD_PICKUP_TIMEOUT_MS) { // drop lost or stolen: rescan
      st.phase = 'work'
      st.drop = null
    }
    // else: standing on the drop — the pickup packet bumps our count and the
    // next tick flips us back to 'work'.
  }
}

async function doBuild (farm, bot) {
  const s = bot._farm
  const st = s.build
  if (!st) { s.mode = 'idle'; return }
  const now = Date.now()

  // An async dig/place/equip is in flight: its callback advances the state.
  if (st.digging || st.placing) {
    if (st.digging && now - st.digAt > BUILD_DIG_TIMEOUT_MS) {
      farm.log.warn(`[build] ${s.name}: dig timed out — rescanning`)
      st.digging = false
      st.source = null
      st.phase = 'toSource'
      st.gAt = now
    }
    return
  }

  // 90s without placing a cell or gaining a material: the job is stuck.
  if (now - st.progressAt > BUILD_WATCHDOG_MS) {
    finishBuild(farm, bot, st, 'no progress for 90s — abandoning')
    return
  }

  // Advance over cells that are already solid (placed by us earlier, or the
  // world changed them). Resets the failure budgets as we land on a new cell.
  while (st.cursor < st.mine.length) {
    const c = st.plan[st.mine[st.cursor]]
    const b = cellBlock(bot, c)
    if (b && b.boundingBox === 'block') {
      st.cursor++
      st.fails = 0
      st.noSupAt = 0
      st.progressAt = now
      continue
    }
    break
  }
  if (st.cursor >= st.mine.length) {
    finishBuild(farm, bot, st, 'done')
    return
  }

  const cell = st.plan[st.mine[st.cursor]]

  if (st.fails >= BUILD_SKIP_FAILS) {
    farm.log.warn(`[build] ${s.name}: skipping ${cell.x},${cell.y},${cell.z} after ${st.fails} failed placements`)
    st.cursor++
    st.fails = 0
    st.noSupAt = 0
    st.progressAt = now
    return
  }

  // No material in hand (or mid-gather): run the gather loop instead.
  if (st.phase !== 'work' || countMaterials(bot) < 1) {
    gatherTick(farm, bot, st, now)
    return
  }

  // Walk next to the cell: under it when that column is open, else one step
  // outside the footprint. Within 1.6 blocks is close enough to click.
  const stand = standFor(cell, st.origin, st.groundSet)
  const p = bot.entity.position
  const bdx = p.x - (stand.x + 0.5)
  const bdz = p.z - (stand.z + 0.5)
  const close = bdx * bdx + bdz * bdz <= 2.56 && // <= 1.6 blocks
                Math.abs(p.y - stand.y) <= 2.6
  if (!close) {
    const sig = `build:${st.cursor}:${cell.x}:${cell.y}:${cell.z}`
    if (!applyGoal(farm, bot, sig, () => new Goals.GoalNear(stand.x, stand.y, stand.z, 1))) {
      straightWalk(farm, bot, stand)
    }
    return
  }
  if (farm.pathfinding.has(bot)) clearGoal(farm, bot)

  // Need the material in hand (hotbar counts too — items() spans the hotbar).
  const held = bot.heldItem
  if (!held || !ACCEPTED.has(held.name)) {
    const item = bot.inventory.items().find(it => it && ACCEPTED.has(it.name))
    if (!item) { st.phase = 'toSource'; st.gAt = now; return }
    st.placing = true
    bot.equip(item, 'hand')
      .then(() => { st.placing = false })
      .catch(() => { st.placing = false; st.fails++ })
    return
  }

  // A missing support is just someone else still building that layer: wait,
  // but not forever (a skipped cell below us would strand this one).
  const supports = findSupports(cell, pos => bot.blockAt(pos), stand)
  if (!supports.length) {
    if (!st.noSupAt) st.noSupAt = now
    else if (now - st.noSupAt > BUILD_NO_SUPPORT_MS) {
      farm.log.warn(`[build] ${s.name}: skipping ${cell.x},${cell.y},${cell.z} — no support after ${BUILD_NO_SUPPORT_MS / 1000}s`)
      st.cursor++
      st.noSupAt = 0
      st.progressAt = now
    }
    return
  }
  st.noSupAt = 0

  // Click the first support whose face is actually reachable from here.
  st.placing = true
  ;(async () => {
    try {
      for (const sup of supports) {
        try {
          await bot.placeBlock(sup.block, new Vec3(sup.face.x, sup.face.y, sup.face.z))
          st.fails = 0
          return
        } catch (_) { /* face unreachable from this angle: next candidate */ }
      }
      st.fails++
    } finally {
      st.placing = false
    }
  })()
}

// ---------------------------------------------------------------------------
// Personalities + awareness (the "smarter" layer)
// ---------------------------------------------------------------------------

// Stable per-bot persona derived from the name, so a given bot always acts
// the same way. Weighted toward guards so most of the swarm stays loyal.
function personaFor (name) {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  const kinds = ['guard', 'guard', 'guard', 'wanderer', 'wanderer', 'scout', 'hunter']
  return kinds[h % kinds.length]
}

// Nearest NON-friendly player within `radius` blocks (excludes our bots and
// every protected/leader player). Used for self-defense and for hunters.
//
// Hot path: called every tick for every bodyguard/hunter. The leader and
// protectee lists are converted to Set-backed lookups (array.includes is
// O(n) and this runs per entity), and the whole scan is cached briefly so a
// burst of bots asking the same question in the same tick only pay once.

// name -> Set, rebuilt only when the underlying array IDENTITY changes.
function setFor (arr, cacheSlot, owner) {
  if (owner[cacheSlot + 'Src'] !== arr) {
    owner[cacheSlot] = new Set(Array.isArray(arr) ? arr : [])
    owner[cacheSlot + 'Src'] = arr
  }
  return owner[cacheSlot]
}

function isFriendly (farm, name) {
  if (!name) return false
  // Membership in the generated roster, NOT a prefix test: names are random
  // now, and a prefix test also false-positives on a real player whose name
  // merely starts with the prefix.
  if (isOwnBot(farm.config, name)) return true // our own bots
  if (setFor(farm.leaders, '_leaderSet', farm).has(name)) return true
  if (setFor(farm.protectees, '_protecteeSet', farm).has(name)) return true
  return false
}

// Who an idle, order-less bot is allowed to attack (the IDLE RAMPAGE feature).
//
// WIDER than isFriendly on purpose. isFriendly keeps our own bots allied
// because bodyguards and self-defense must never start a friendly-fire brawl —
// that's a different job with a different rule. Here the leader explicitly
// asked for bot-vs-bot, so a teammate IS a valid target.
//
// Still never targeted, under any setting:
//   * the leader(s)              — turning on you would be absurd
//   * bodyguard protectees       — would contradict !bodyguard
//   * whitelisted (!whitelist)   — would contradict !whitelist
function isRampageTarget (farm, name) {
  if (!name) return false
  if (setFor(farm.protectees, '_protecteeSet', farm).has(name)) return false
  // Worker shards receive a flat authorized list (leaders + whitelist) from the
  // coordinator; a standalone Farm owns a TrustStore and answers for itself.
  // Either way "is this an ally?" resolves to one Set lookup on the hot path.
  if (Array.isArray(farm.trusted)) {
    return !setFor(farm.trusted, '_trustedSet', farm).has(name)
  }
  if (farm.trust && typeof farm.trust.isTrusted === 'function') {
    return farm.trust.isTrusted(name) === false
  }
  // Thin test stub: leaders only.
  return !setFor(farm.leaders, '_leaderSet', farm).has(name)
}

// How long a hostile-scan result stays fresh. 150 ms is under one tick window
// (200 ms) but still re-evaluates fast enough that a threat appearing is
// noticed almost immediately.
const HOSTILE_CACHE_MS = 150

// One scan, parameterised by who counts as acceptable.
//
// Cached per (slot, position, radius) for HOSTILE_CACHE_MS so a burst of bots
// asking the same question in the same tick only pay once. The SLOT is part of
// the key: the ally-filtered view (bodyguard/self-defense) and the rampage view
// (idle aggression) can never bleed into each other, even though they run
// against the same bot one tick apart.
function scanNearest (farm, bot, radius, fromPos, accept, slot) {
  const me = bot.username
  const origin = fromPos || bot.entity.position
  const cache = bot[slot]

  // Only reuse a cached scan when nobody passed a custom origin and the bot
  // hasn't moved (a moved bot has a different neighbourhood).
  const useCache = !fromPos && cache && Date.now() - cache.at < HOSTILE_CACHE_MS &&
    cache.x === origin.x && cache.y === origin.y && cache.z === origin.z && cache.radius === radius
  if (useCache) return cache.entity

  let best = null
  // Compared in SQUARED space: sqrt is monotonic on >= 0, so the winning
  // entity (and the inclusive radius bound) is identical — but this loop runs
  // bots x entities (~60k/s farm-wide) and used to pay one Math.sqrt per entity.
  const r2 = radius * radius
  let bestD2 = r2
  // for..in avoids allocating an intermediate array (Object.values does).
  for (const key in bot.entities) {
    const e = bot.entities[key]
    if (!e || e.type !== 'player') continue
    const n = e.username
    if (!n || n === me) continue
    if (!accept(farm, n)) continue
    const ep = e.position
    const dx = origin.x - ep.x
    const dy = origin.y - ep.y
    const dz = origin.z - ep.z
    const d2 = dx * dx + dy * dy + dz * dz
    if (d2 <= bestD2) { bestD2 = d2; best = e }
  }

  if (!fromPos) {
    bot[slot] = { at: Date.now(), x: origin.x, y: origin.y, z: origin.z, radius, entity: best }
  }
  return best
}

// Polarity adapter.
//
// scanNearest() asks "is this a VALID TARGET?", but isFriendly() answers the
// opposite question ("is this an ALLY?"). Passing isFriendly straight through
// would have made it target exactly the people it is meant to protect — which
// is precisely what test-bodyguard caught. Wrapping once at module scope keeps
// the hot path allocation-free instead of building a closure per call.
function notFriendly (farm, name) { return !isFriendly(farm, name) }

// Nearest NON-friendly player within `radius` blocks (excludes our bots and
// every protected/leader player). Used for self-defense and for hunters.
//
// Hot path: called every tick for every bodyguard/hunter. The leader and
// protectee lists are converted to Set-backed lookups (array.includes is
// O(n) and this runs per entity), and the whole scan is cached briefly so a
// burst of bots asking the same question in the same tick only pay once.
function nearestHostile (farm, bot, radius, fromPos) {
  return scanNearest(farm, bot, radius, fromPos, notFriendly, '_hostileCache')
}

// Nearest valid IDLE-RAMPAGE target. Deliberately WIDER than isFriendly: the
// leader chose bot-vs-bot skirmishes, so our own bots are fair game here.
//
// What is still never targeted: the leader(s), anyone under bodyguard
// protection, and whitelisted players. Aggression must never turn on the
// people we're supposed to protect — that would contradict !bodyguard and
// !whitelist directly.
function nearestPrey (farm, bot, radius, fromPos) {
  return scanNearest(farm, bot, radius, fromPos, isRampageTarget, '_preyCache')
}

// Deterministically spread a bot across a list of names so the swarm divides
// itself evenly (and STABLY across ticks) instead of piling onto one target.
function stableAssign (name, list) {
  if (!list || !list.length) return null
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return list[h % list.length]
}

// Nearest target from a LIST of names (attack with multiple targets picks the
// closest one rather than a fixed pick).
function nearestOf (bot, names) {
  let best = null
  let bestD2 = Infinity
  const bp = bot.entity.position
  for (const n of names || []) {
    const e = getPlayerEntity(bot, n)
    if (!e) continue
    // Squared: the only use is "is this closer than the current best?".
    const dx = bp.x - e.position.x
    const dy = bp.y - e.position.y
    const dz = bp.z - e.position.z
    const d2 = dx * dx + dy * dy + dz * dz
    if (d2 < bestD2) { bestD2 = d2; best = e }
  }
  return best
}

// Stagger think intervals per persona so 100 bots don't all re-decide (and
// re-path) on the same tick — that would recreate the lag we just fixed.
function thinkIntervalFor (persona) {
  const base = { guard: 3500, wanderer: 5000, scout: 4000, hunter: 2500 }[persona] || 4000
  return base + Math.random() * 2500
}

function pickWanderPoint (farm, bot) {
  const p = bot.entity.position
  const r = (farm.config.autonomous && farm.config.autonomous.wanderRadius) || 16
  const a = Math.random() * Math.PI * 2
  const d = 4 + Math.random() * r
  return {
    kind: 'wander',
    x: Math.floor(p.x + Math.cos(a) * d),
    y: Math.floor(p.y),
    z: Math.floor(p.z + Math.sin(a) * d)
  }
}

// Effective aggression settings for this farm.
//
// config.aggression supplies the defaults; farm.aggroOverride is the live copy
// the !aggression command writes, so the leader can flip the whole swarm between
// peaceful and hostile without a restart. Returns null when the feature is off,
// which is also the answer for configs/tests that never mention it.
//
// NOTE the field is aggroOverride, NOT farm.aggression — the latter is the ctx
// METHOD (!aggression) and would shadow this read, silently making every live
// toggle a no-op.
function aggroFor (farm) {
  const base = (farm.config && farm.config.aggression) || null
  const live = farm.aggroOverride || null
  if (!base && !live) return null
  const a = { ...(base || {}), ...(live || {}) }
  return a.enabled === false ? null : a
}

// Decide what this bot wants to do next (runs every few seconds, staggered).
function decide (farm, bot) {
  const s = bot._farm
  const cfg = farm.config

  // IDLE RAMPAGE. With no order running, every bot hunts — including our own
  // bots, because the leader opted into bot-vs-bot. This outranks every other
  // idle routine: someone standing in front of you beats a scripted patrol.
  const aggro = aggroFor(farm)
  if (aggro) {
    const prey = nearestPrey(farm, bot, aggro.radius || 26)
    if (prey) {
      s.ai = {
        kind: 'raid',
        name: prey.username,
        until: Date.now() + (aggro.maxPursueMs || 25000)
      }
      return
    }
    // Nobody in reach: RUN to the next spot instead of standing still. Sprint
    // is what separates "a player moving across a field" from "an idle bot".
    s.ai = pickWanderPoint(farm, bot)
    s.ai.sprint = true
    return
  }

  // --- peaceful modes below (aggression off) -------------------------------

  // Hunters actively look for a real player to fight.
  if (s.persona === 'hunter') {
    const prey = nearestHostile(farm, bot, 18)
    if (prey) { s.ai = { kind: 'hunt', name: prey.username }; return }
  }

  // Default: stay loyal and hover around the leader.
  if (cfg.leader && getPlayerEntity(bot, cfg.leader)) {
    s.ai = { kind: 'followLeader', name: cfg.leader }
    return
  }

  // Leader not around: wander to stay lively.
  s.ai = pickWanderPoint(farm, bot)
}

// The autonomous brain, run whenever there's NO explicit order on this bot.
async function autonomousTick (farm, bot) {
  const s = bot._farm
  const cfg = farm.config

  // If autonomy is off, fall back to the old "stand still" behaviour.
  if (!cfg.autonomous || !cfg.autonomous.enabled) {
    if (s.moving || farm.pathfinding.has(bot)) stopMoving(farm, bot)
    return
  }

  const now = Date.now()

  // Self-defense overrides everything: if we were recently hurt, fight back.
  if (s.threat && now < s.threatUntil) {
    const ent = getPlayerEntity(bot, s.threat)
    if (ent) return doEngage(farm, bot, ent)
    s.threat = null // attacker left
  } else if (s.threat) {
    s.threat = null // defense window expired
  }

  // Pick a new goal infrequently (staggered per bot).
  if (now >= s.nextThinkAt) {
    s.nextThinkAt = now + thinkIntervalFor(s.persona)
    decide(farm, bot)
  }

  let ai = s.ai
  if (!ai) return

  // IDLE RAMPAGE: chase and fight whoever we locked on. Re-validated every
  // tick, not just when picked — a target can die, disconnect, walk out of
  // render distance, or become whitelisted/protected mid-chase, and none of
  // those should leave a bot swinging at a ghost.
  if (ai.kind === 'raid') {
    const ent = getPlayerEntity(bot, ai.name)
    const expired = Date.now() >= (ai.until || 0)
    if (ent && !expired && isRampageTarget(farm, ai.name)) {
      return doEngage(farm, bot, ent)
    }
    // Dropped for a REASON. Throw away the scan that selected it: without
    // this the next decide() would re-read the still-warm 150 ms cache and
    // re-lock onto the very target we just rejected, ping-ponging until the
    // cache aged out. One tick idle, then a genuinely fresh choice.
    bot._preyCache = null
    s.ai = null
    s.nextThinkAt = 0
    return
  }

  if (ai.kind === 'hunt') {
    const ent = getPlayerEntity(bot, ai.name)
    if (!ent) { s.ai = null; return }
    return doEngage(farm, bot, ent)
  }
  if (ai.kind === 'followLeader') {
    const ent = getPlayerEntity(bot, ai.name)
    if (!ent) { s.ai = null; return }
    const pad = s.persona === 'guard' ? 0 : 4 // guards press close, others hang back
    return doFollowEntity(farm, bot, ent, cfg.followDistance + pad)
  }
  if (ai.kind === 'wander') {
    // Sprint when the goal was raised in rampage mode. doGoto never touches
    // sprint, so we own it here and must always release it on arrival.
    if (ai.sprint) { try { bot.setControlState('sprint', true) } catch (_) {} }
    // anyY: the wander point is a spot on the map, not an exact block — see
    // doGoto. Without it, sloped terrain makes the frozen-Y goal unsatisfiable.
    const arrived = await doGoto(farm, bot, { x: ai.x, y: ai.y, z: ai.z }, 'wan', { anyY: true })
    if (arrived) {
      s.ai = null
      try {
        bot.setControlState('forward', false)
        bot.setControlState('sprint', false)
      } catch (_) {}
      // A short breathing pause before the next dash. Re-pathing on the exact
      // tick of arrival reads as a machine; pausing a beat reads as a player
      // looking around before moving on.
      s.nextThinkAt = Date.now() + 700 + Math.random() * 1500
    }
  }
}

// ---------------------------------------------------------------------------
// Main per-bot tick (called by the manager every ~200 ms for every bot)
// Explicit orders always win; otherwise the autonomous brain runs.
// ---------------------------------------------------------------------------

async function tick (farm, bot) {
  const s = bot._farm
  if (!s || !bot.entity || bot._client?.closed) return

  // Unstuck watchdog runs FIRST: if we're wedged against a block/another bot,
  // it takes over the controls (hop -> strafe-hop -> abandon path & shuffle)
  // and the regular order logic waits until we've broken free.
  if (unstuckTick(farm, bot)) return

  if (s.mode === 'attack') {
    // Support one OR many targets: each bot hits the closest one it can see.
    const target = s.targets?.length ? nearestOf(bot, s.targets) : getPlayerEntity(bot, s.target)
    if (!target) { // target offline / out of render distance
      // We were swinging at them moments ago and now their entity is gone:
      // that is a kill (deaths remove the entity; a plain disconnect almost
      // never follows a fresh swing). Shout, then forget the fight.
      if (s.shoutTarget && Date.now() - (s.lastSwingAt || 0) < 2500) {
        farm.noteTactical?.(bot, 'kill', { target: s.shoutTarget })
      }
      s.shoutTarget = null
      if (s.moving) stopMoving(farm, bot)
      return
    }
    return doEngage(farm, bot, target)
  }

  if (s.mode === 'follow') {
    // Multiple targets: split the swarm across them so nobody piles on one.
    if (s.targets?.length > 1) {
      const pick = stableAssign(s.name, s.targets)
      const ent = pick ? getPlayerEntity(bot, pick) : null
      if (!ent) { if (s.moving) stopMoving(farm, bot); return }
      return doFollowEntity(farm, bot, ent, farm.config.followDistance)
    }
    const target = getPlayerEntity(bot, s.target)
    if (!target) {
      if (s.moving) stopMoving(farm, bot)
      return
    }
    return doFollowEntity(farm, bot, target, farm.config.followDistance)
  }

  if (s.mode === 'bodyguard') {
    const names = s.targets?.length ? s.targets : (s.target ? [s.target] : [])
    if (!names.length) { if (s.moving) stopMoving(farm, bot); return }
    return doBodyguard(farm, bot, names)
  }

  if (s.mode === 'build') {
    await doBuild(farm, bot)
    return
  }

  if (s.mode === 'goto' && s.coords) {
    await doGoto(farm, bot, s.coords, 'goto')
    return
  }

  // ---- formation orders: everyone takes a slot relative to the leader -----

  if (s.mode === 'come' || s.mode === 'scatter' || s.mode === 'circle') {
    const leader = getPlayerEntity(bot, farm.config.leader)
    // Leader not in render distance: nothing to form up on. Hold still rather
    // than all piling onto our own spawn point.
    if (!leader) { if (s.moving) stopMoving(farm, bot); return }

    let tx = leader.position.x
    let tz = leader.position.z
    let ty = leader.position.y

    if (s.mode === 'scatter') {
      // Push outward on our own bearing so the swarm spreads instead of
      // converging. Stable per-bot angle keeps bots from swapping slots.
      const a = stableFraction(s.name) * Math.PI * 2
      const d = farm.globalOrder?.dist || 12
      tx += Math.cos(a) * d
      tz += Math.sin(a) * d
    } else if (s.mode === 'circle') {
      const [i, n] = ringSlot(farm, bot)
      const a = (i / Math.max(1, n)) * Math.PI * 2
      const r = farm.globalOrder?.radius || 5
      tx += Math.cos(a) * r
      tz += Math.sin(a) * r
    }

    // `come` just walks straight to the leader; the other two stop short of
    // their slot so bots don't shoulder-to-shoulder shove each other off it.
    const range = s.mode === 'come' ? 2 : 1.2
    const p = bot.entity.position
    const fdx = p.x - tx
    const fdz = p.z - tz
    if (fdx * fdx + fdz * fdz <= range * range && Math.abs(p.y - ty) <= 2) {
      if (farm.pathfinding.has(bot)) clearGoal(farm, bot)
      bot.setControlState('forward', false)
      return
    }
    const sig = `${s.mode}:${Math.floor(tx)}:${Math.floor(ty)}:${Math.floor(tz)}`
    if (!applyGoal(farm, bot, sig, () => new Goals.GoalNear(tx, ty, tz, range))) {
      straightWalk(farm, bot, { x: tx, y: ty, z: tz })
    }
    return
  }

  // Freeze exactly where we are.
  if (s.mode === 'hold') {
    if (s.moving || farm.pathfinding.has(bot)) stopMoving(farm, bot)
    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
    return
  }

  // Timed emotes (jump / dance). They run for `until`, then release the
  // controls and fall back to idle AI so bots don't emote forever.
  if ((s.mode === 'jump' || s.mode === 'dance')) {
    if (!s.until || Date.now() >= s.until) {
      releaseSideControls(bot)
      try { bot.setControlState('forward', false) } catch (_) {}
      s.mode = 'idle'
      return
    }
    if (s.moving || farm.pathfinding.has(bot)) stopMoving(farm, bot)
    if (s.mode === 'jump') {
      bot.setControlState('jump', true)
      s.jumpHeld = true
      return
    }
    // dance: shuffle side to side and hop on a beat
    const beat = Math.floor(Date.now() / 500) % 2 === 0
    bot.setControlState('left', beat)
    bot.setControlState('right', !beat)
    s.strafeHeld = true
    bot.setControlState('jump', Math.floor(Date.now() / 250) % 2 === 0)
    s.jumpHeld = true
    return
  }

  // `persona` is a SETTING, not an order: applyOrder already swapped the
  // personality in place, so just fall through to the normal brain.
  if (s.mode === 'persona') s.mode = 'idle'

  // No explicit order -> think for yourself.
  return autonomousTick(farm, bot)
}

// Stable fraction in [0,1) derived from a name — used to give each bot its
// own bearing when scattering, without needing to know the roster size.
function stableFraction (name) {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return (h % 10000) / 10000
}

// Which slot in the ring this bot takes, from its position in the roster.
// Insertion order is stable, so the ring doesn't reshuffle every tick.
// The name->index map is cached against the Farm's roster-change counter
// (_botsVersion): the old version walked every roster key per bot per tick —
// an O(n^2) scan over 120 bots whenever a `circle` order was active.
function ringSlot (farm, bot) {
  const m0 = farm._ringMap
  if (!m0 || farm._ringMapV !== farm._botsVersion || farm._ringMapN !== farm.bots.size) {
    const m = new Map()
    let i = 0
    for (const name of farm.bots.keys()) m.set(name, i++)
    farm._ringMap = m
    farm._ringMapV = farm._botsVersion
    farm._ringMapN = farm.bots.size
  }
  const idx = farm._ringMap.get(bot.username)
  return [idx === undefined ? 0 : idx, farm.bots.size]
}

module.exports = {
  tick,
  getPlayerEntity,
  nearestHostile,
  nearestPrey,
  nearestOf,
  personaFor,
  onPathResult,
  onGoalReached,
  stableAssign,
  isFriendly,
  isRampageTarget,
  aggroFor,
  doBodyguard,
  faceTarget,
  // Combat-legitimacy pieces, exported so tests can pin each guarantee
  // (reach cap, line of sight, human click timing) independently.
  doEngage,
  canSee,
  humanClickDelay,
  LEGIT_REACH,
  // A* rate limiter, exported so the perf test can pin the windowed budget
  // (bots over budget walk straight for one tick and retry).
  pfAllowed
}
