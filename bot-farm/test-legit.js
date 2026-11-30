'use strict'

// NO-CHEAT COMBAT: the bots must fight the way a vanilla client fights, or
// every server with an anticheat (or every human with eyes) reads them as
// killaura instantly. The five guarantees pinned here:
//
//   1. reach      — never swing beyond ~3.0 blocks, whatever config says
//   2. line of sight — never swing through a solid block
//   3. aim        — eased turn + hand wobble, never a one-tick snap lock
//   4. ordering   — finish turning onto the target BEFORE the hit packet
//   5. cadence    — jittered click timing, never a fixed 600ms metronome

const Vec3 = require('vec3')
const config = require('./config.json')
const behavior = require('./src/behavior')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: Boolean(cond) })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : '  -> ' + JSON.stringify(extra)}`)
}

const LEADER = 'RocketLeagueGent'

function makeFarm (over = {}) {
  return {
    config: { ...config, namePrefix: 'bot', leader: LEADER, ...(over.config || {}) },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    pathfinding: new Set(),
    leaders: [LEADER],
    protectees: [],
    trusted: null,
    trust: null,
    bots: new Map(),
    pfWindowStart: 0,
    pfCount: 0,
    ...over
  }
}

// `look` (yaw/pitch) is optional: tests that care about aim turn it on, tests
// that don't behave like the older stubs where the view is unknown (aim
// initialises straight onto the chest).
function makeBot (name, x = 0, y = 50, z = 0, look = null) {
  const controls = {}
  const entity = { position: new Vec3(x, y, z), height: 1.8, username: name }
  if (look) { entity.yaw = look.yaw; entity.pitch = look.pitch }
  const bot = {
    username: name,
    health: 20,
    entity,
    players: {},
    entities: {},
    inventory: { items: () => [] },
    heldItem: null,
    _client: { closed: false },
    pathfinder: {
      isMoving: () => false,
      stop () {}, setGoal () {}, setMovements () {},
      thinkTimeout: 0, tickTimeout: 0, searchRadius: 0
    },
    setControlState (k, v) { controls[k] = v },
    clearControlStates () {},
    lookAt () { return Promise.resolve() },
    attack () { bot.attacked = (bot.attacked || 0) + 1 },
    equip () { return Promise.resolve() },
    chat () {},
    _farm: {
      name, mode: 'idle', target: null, targets: null, coords: null,
      moving: false, goalSig: null, goalInFlight: false, goalSetAt: 0,
      nextAttackAt: 0, nextStrafeAt: 0, strafeLeft: false, nextLookAt: 0,
      nextEquipCheckAt: 0, blocked: false, lastPos: null, lastCheckAt: 0,
      persona: 'guard', ai: null, threat: null, threatUntil: 0,
      vip: null, guardTarget: null, until: 0,
      nextThinkAt: 0, lastHealth: 20,
      aimPt: null, aimFor: null, wobAt: 0, wob: null,
      losAt: 0, losOk: null
    },
    _controls: controls
  }
  return bot
}

function addPlayer (bot, name, x, y, z) {
  const e = { type: 'player', username: name, position: new Vec3(x, y, z), height: 1.8 }
  bot.players[name] = { username: name, entity: e }
  bot.entities[name] = e
  return e
}

// Error between the bot's eased aim point and the target chest — the same
// number doEngage gates swings on (behavior does not export aimError).
function chestOf (t) { return t.position.offset(0, 1.53, 0) } // 1.8 * 0.85
function aimErrorOf (b, t) {
  if (!b._farm.aimPt) return 0
  return b._farm.aimPt.distanceTo(chestOf(t))
}

// Simulate one production tick interval (~55ms) elapsing: both the aim rate
// limit and the swing retry window must lapse before the next call, or we are
// testing the inside of the same millisecond instead of real behaviour.
function step (b) {
  b._farm.nextThinkAt = 0
  b._farm.nextLookAt = 0
  b._farm.nextAttackAt = 0
}

// ---- 1. reach: never swing past ~3.0 blocks --------------------------------
async function reach () {
  const farm = makeFarm()
  const b = makeBot('bot1') // unknown view -> aim initialises on the chest
  farm.bots.set('bot1', b)
  addPlayer(b, 'Griefer', 3.1, 50, 0) // within attackRange (3.2), past LEGIT_REACH

  for (let i = 0; i < 3; i++) {
    b._farm.nextThinkAt = 0
    await behavior.tick(farm, b)
  }
  check('never swings beyond vanilla reach (3.1 blocks)', !b.attacked, b.attacked)
  check('but does walk in to close the gap', b._controls.forward === true, b._controls)

  // Inside 3.0 -> same bot, same tick pipeline, hits must land now. The aim
  // is still on the old spot, so give the turn a few production ticks.
  addPlayer(b, 'Griefer', 2, 50, 0)
  for (let i = 0; i < 4 && !(b.attacked > 0); i++) {
    step(b)
    await behavior.tick(farm, b)
  }
  check('swings once actually inside reach', (b.attacked || 0) > 0, b.attacked)
}

// ---- 2. line of sight: never swing through a wall --------------------------
async function lineOfSight () {
  const farm = makeFarm()
  const b = makeBot('bot1')
  farm.bots.set('bot1', b)
  addPlayer(b, 'Griefer', 2, 50, 0)

  const calls = []
  b.world = {
    raycast: async (...args) => {
      calls.push(args)
      return { name: 'stone', boundingBox: 'block' } // a wall between them
    }
  }

  for (let i = 0; i < 3; i++) {
    b._farm.nextThinkAt = 0
    await behavior.tick(farm, b)
  }
  check('no swing while a wall is between the bots', !b.attacked, b.attacked)
  check('line of sight was actually raycast', calls.length >= 1, calls.length)

  const matcher = calls[0] && calls[0][3]
  check('LOS matcher only counts solid, colliding blocks',
    typeof matcher === 'function' &&
    matcher({ boundingBox: 'block' }) === true &&
    matcher({ boundingBox: 'empty' }) === false,
    String(matcher))

  // Wall gone -> visibility returns -> swings resume.
  b.world.raycast = async () => null
  b._farm.losAt = 0 // bypass the 100ms cache within the same test millisecond
  for (let i = 0; i < 4 && !(b.attacked > 0); i++) {
    step(b)
    await behavior.tick(farm, b)
  }
  check('swings again once the wall is gone', (b.attacked || 0) > 0, b.attacked)
}

// ---- 3. aim: eased turn + wobble, never a snap lock ------------------------
async function aimEasing () {
  const b = makeBot('bot1', 0, 50, 0, { yaw: 0, pitch: 0 }) // staring down -Z
  const foe = { type: 'player', username: 'Griefer', position: new Vec3(0, 50, 3), height: 1.8 }

  const s = b._farm
  s.nextLookAt = 0
  behavior.faceTarget(b, foe, s)
  const first = aimErrorOf(b, foe)
  check('first look does NOT snap onto the chest', first > 0.45,
    { first: +first.toFixed(2) })

  let last = first
  for (let i = 0; i < 14; i++) {
    s.nextLookAt = 0 // simulate the 20Hz rate limit elapsing between ticks
    behavior.faceTarget(b, foe, s)
    last = aimErrorOf(b, foe)
  }
  check('the turn completes over subsequent ticks', last < 0.45,
    { first: +first.toFixed(2), last: +last.toFixed(2) })
  check('aim actually converged toward the target', last < first,
    { first: +first.toFixed(2), last: +last.toFixed(2) })
}

// ---- 4. ordering: finish turning BEFORE the hit goes out -------------------
async function turnThenClick () {
  const farm = makeFarm()
  const b = makeBot('bot1', 0, 50, 0, { yaw: 0, pitch: 0 }) // facing away from the fight
  farm.bots.set('bot1', b)
  const foe = addPlayer(b, 'Griefer', 0, 50, 3) // ...target is behind them

  b._farm.nextThinkAt = 0
  await behavior.tick(farm, b)
  check('no hit on the tick that only starts the turn', !b.attacked,
    { attacked: b.attacked, aimErr: +aimErrorOf(b, foe).toFixed(2) })

  let swappedAt = null
  for (let i = 0; i < 12 && !swappedAt; i++) {
    // Simulate ~55ms passing so both rate limits (aim + swing retry) elapse.
    b._farm.nextThinkAt = 0
    b._farm.nextLookAt = 0
    b._farm.nextAttackAt = 0
    await behavior.tick(farm, b)
    if ((b.attacked || 0) > 0) swappedAt = aimErrorOf(b, foe)
  }
  check('bot does turn and eventually swings', swappedAt !== null, { attacked: b.attacked })
  check('and the hit lands only once already aimed on them',
    swappedAt !== null && swappedAt <= 0.45, { err: swappedAt })
}

// ---- 5. cadence: jittered clicks, not a metronome --------------------------
function cadence () {
  check('reach cap is the vanilla 3.0 blocks', behavior.LEGIT_REACH === 3.0, behavior.LEGIT_REACH)

  const seen = new Set()
  let min = Infinity, max = 0, bad = 0
  for (let i = 0; i < 60; i++) {
    const ms = behavior.humanClickDelay({ attackIntervalMs: 600 })
    seen.add(ms)
    min = Math.min(min, ms)
    max = Math.max(max, ms)
    if (ms < 300 || ms > 2000) bad++
  }
  check('click delay varies (no fixed interval)', seen.size >= 10, { distinct: seen.size })
  check('click delay stays human-plausible', bad === 0, { min, max, bad })
  check('delays centre around the configured base', min >= 300 && max <= 2000, { min, max })
}

async function main () {
  await reach()
  await lineOfSight()
  await aimEasing()
  await turnThenClick()
  cadence()

  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(failed.length ? `LEGIT TEST FAILED (${failed.length})` : `LEGIT TEST PASSED (${results.length} checks)`)
  process.exit(failed.length ? 1 : 0)
}

main().catch(e => { console.error('ERROR', e); process.exit(1) })
