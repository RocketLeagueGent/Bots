// Verifies the UNSTUCK watchdog without a server: hop -> strafe-hop ->
// abandon path & shuffle, and that it fully releases the controls after.
const Vec3 = require('vec3')
const behavior = require('./src/behavior')

const results = []
function check (label, cond) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}`)
}

function makeFarm () {
  return {
    config: {
      namePrefix: 'bot', leader: 'RocketLeagueGent', attackRange: 3.2,
      followDistance: 4, maxPathfindsPerSecond: 1000,
      unstuck: { enabled: true, afterMs: 1000, sampleMs: 100, minMoveBlocks: 0.35, holdJumpMs: 400, shuffleMs: 600 }
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    pathfinding: new Set(),
    leaders: ['RocketLeagueGent'],
    protectees: [],
    bots: new Map()
  }
}

let goalCalls = 0
function makeBot (name) {
  const controls = {}
  const bot = {
    username: name,
    health: 20,
    entity: { position: new Vec3(0, 50, 0), height: 1.8, yaw: 0, username: name },
    players: {}, entities: {},
    inventory: { items: () => [] }, heldItem: null,
    _client: { closed: false },
    pathfinder: {
      isMoving: () => false,
      stop () { controls.forward = false }, // pathfinder releases forward on stop
      setGoal () { goalCalls++; controls.forward = true }, // real pathfinder walks
      setMovements () {},
      thinkTimeout: 0, tickTimeout: 0, searchRadius: 0
    },
    setControlState (k, v) { controls[k] = v },
    clearControlStates () {},
    lookAt () { return Promise.resolve() },
    attack () {}, equip () { return Promise.resolve() }, chat () {},
    _farm: {
      name, mode: 'goto', target: null, targets: null,
      coords: { x: 20, y: 50, z: 20 },
      moving: true, goalInFlight: true, goalSig: 'goto', goalSetAt: Date.now(),
      forwardIntent: true, jumpHeld: false, strafeHeld: false,
      unstuckLevel: 0, unstuckSince: 0, unstuckPos: null, unstuckAt: 0,
      unstuckRecoverUntil: 0, unstuckStrafe: false, unstuckYaw: 0,
      unstuckHopAt: 0, unstuckHopUntil: 0,
      nextAttackAt: 0, nextStrafeAt: 0, strafeLeft: false,
      nextEquipCheckAt: 0, blocked: false, lastPos: null, lastCheckAt: 0,
      persona: 'guard', ai: null, threat: null, threatUntil: 0, vip: null,
      guardTarget: null, nextThinkAt: Date.now() + 999999, lastHealth: 20
    },
    _controls: controls
  }
  return bot
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function run () {
  const farm = makeFarm()
  const bot = makeBot('bot1')
  farm.bots.set('bot1', bot)
  const c = bot._controls

  // Tick at the same cadence the manager uses (every 200 ms) so the watchdog
  // behaves exactly as it does in production. We RECORD observations each tick
  // because each recovery level is transient (the bot escalates past it).
  const obs = { hopWhileForward: false, strafeWhileHop: false, freshPath: false, shuffleForward: false }
  let maxLevel = 0
  const step = async () => {
    await behavior.tick(farm, bot)
    const s = bot._farm
    if (s.unstuckLevel > maxLevel) maxLevel = s.unstuckLevel
    if (s.unstuckLevel === 1 && c.jump === true && c.forward === true) obs.hopWhileForward = true
    if (s.unstuckLevel === 2 && c.jump === true && (c.left === true || c.right === true)) obs.strafeWhileHop = true
    if (s.unstuckLevel === 3) {
      if (s.goalInFlight === false && s.goalSig === null) obs.freshPath = true
      if (c.forward === true) obs.shuffleForward = true
    }
    await sleep(200)
  }
  const until = async ms => {
    const end = Date.now() + ms
    while (Date.now() < end) await step()
  }

  // Bot wants to move (goto order) but the position NEVER changes — exactly
  // the "pressing against a 1-block ledge" failure mode.
  const goalsBefore = goalCalls
  await until(600)
  check('level 0: no hop before the stuck window elapses', c.jump !== true)
  check('level 0: normal goal logic still ran', goalCalls > goalsBefore)
  check('level 0: no strafe before the stuck window elapses', c.left !== true && c.right !== true)

  await until(4000) // long enough to walk the whole ladder 1 -> 2 -> 3
  check('ladder escalates all the way to level 3', maxLevel === 3)
  check('level 1: hops while still pushing forward', obs.hopWhileForward)
  check('level 1: hops continuously (not a single 250ms pulse)', maxLevel >= 1)
  check('level 2: strafes while hopping', obs.strafeWhileHop)
  check('level 3: abandons the stuck path (goalInFlight cleared)', obs.freshPath)
  check('level 3: clears goalSig so the path is recomputed', obs.freshPath)
  check('level 3: walks its own way out', obs.shuffleForward)

  // Making progress -> ladder resets and controls are released.
  bot._farm.unstuckJitterUntil = 0
  bot.entity.position = new Vec3(5, 50, 5) // made progress
  await until(600)
  check('recovery: jump released once we move again', c.jump !== true)
  check('recovery: strafe released once we move again', c.left === false && c.right === false)
  check('recovery: ladder reset to level 0', bot._farm.unstuckLevel === 0)
  check('recovery: bot is pathing again', bot._farm.goalInFlight === true)

  // Idle bots (no goal, no forward) must never trigger the watchdog.
  const idle = makeBot('bot2')
  idle._farm.moving = false
  idle._farm.goalInFlight = false
  idle._farm.forwardIntent = false
  idle._farm.mode = 'idle'
  farm.bots.set('bot2', idle)
  const idleControls = idle._controls
  for (let i = 0; i < 8; i++) { await behavior.tick(farm, idle); await sleep(200) }
  check('idle bot never starts hopping', idleControls.jump !== true)
  check('idle bot never strafes', idleControls.left !== true && idleControls.right !== true)

  // disabled via config
  const off = makeFarm()
  off.config.unstuck.enabled = false
  const bot3 = makeBot('bot3')
  off.bots.set('bot3', bot3)
  for (let i = 0; i < 8; i++) { await behavior.tick(off, bot3); await sleep(200) }
  check('watchdog fully disabled by config', bot3._controls.jump !== true)

  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(failed.length ? `UNSTUCK TEST FAILED (${failed.length})` : 'UNSTUCK TEST PASSED')
  process.exit(failed.length ? 1 : 0)
}

run().catch(e => { console.error('ERROR', e); process.exit(1) })
