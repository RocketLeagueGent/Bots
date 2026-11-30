'use strict'

// IDLE RAMPAGE: with no order running, bots sprint around and attack the
// nearest valid target — INCLUDING our own bots (bot-vs-bot, per the leader's
// choice). The invariants that must hold no matter what:
//   * never the leader
//   * never a bodyguard protectee
//   * never a whitelisted player
//   * aggression off -> bots go back to loyal follow-the-leader behaviour
//   * the ally view and the rampage view must never contaminate each other

const Vec3 = require('vec3')
const config = require('./config.json')
const behavior = require('./src/behavior')
const { namesFor } = require('./src/names')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: Boolean(cond) })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : '  -> ' + JSON.stringify(extra)}`)
}

const LEADER = 'RocketLeagueGent'
// Generate only the 7 names this file needs: `config.botCount` is 2147483647
// and blows the known names.js Set landmine at module load, aborting the whole
// suite. namesFor is deterministic and index-ordered, so [6] is identical.
const OWN_BOT = namesFor(config, 7)[6] // a name we really generate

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

function makeBot (name, x = 0, y = 50, z = 0) {
  const controls = {}
  const bot = {
    username: name,
    health: 20,
    entity: { position: new Vec3(x, y, z), height: 1.8, username: name },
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
      nextThinkAt: 0, lastHealth: 20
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

// ---- 1. target selection ---------------------------------------------------
{
  const farm = makeFarm()
  const b = makeBot('bot1')
  addPlayer(b, LEADER, 3, 50, 0)
  addPlayer(b, 'Pana', 4, 50, 0)          // protectee
  addPlayer(b, 'Buddy', 5, 50, 0)         // whitelisted (trust store)
  addPlayer(b, 'Griefer', 2, 50, 0)
  addPlayer(b, OWN_BOT, 6, 50, 0)         // one of our own bots
  farm.protectees = ['Pana']
  farm.trust = { isTrusted: n => n === LEADER || n === 'Buddy' }

  const prey = behavior.nearestPrey(farm, b, 20)
  check('rampage picks a non-ally (Griefer, nearest valid)', prey && prey.username === 'Griefer', prey && prey.username)

  // Prove each protected name is individually rejected, one at a time.
  for (const [who, why] of [[LEADER, 'leader'], ['Pana', 'protectee'], ['Buddy', 'whitelisted']]) {
    const isolated = makeFarm({ trust: { isTrusted: n => n === LEADER || n === 'Buddy' } })
    isolated.protectees = who === 'Pana' ? ['Pana'] : []
    const bb = makeBot('botX')
    addPlayer(bb, who, 3, 50, 0)
    addPlayer(bb, 'Griefer', 9, 50, 0)     // only OTHER valid target
    const got = behavior.nearestPrey(isolated, bb, 20)
    check(`rampage never targets the ${why}`, !got || got.username !== who, got && got.username)
  }

  // The whole point of the leader's choice: own bots ARE fair game here...
  const swarm = makeFarm()
  const s1 = makeBot('botA')
  addPlayer(s1, OWN_BOT, 3, 50, 0)
  const sw = behavior.nearestPrey(swarm, s1, 20)
  check('rampage MAY target our own bots (bot-vs-bot)', sw && sw.username === OWN_BOT, sw && sw.username)

  // ...but the ALLY view (bodyguard / self-defense) still must not.
  const h = behavior.nearestHostile(swarm, s1, 20)
  check('ally view still protects our own bots', !h || h.username !== OWN_BOT, h && h.username)

  // Views are cached in separate slots: asking hostile then prey must not
  // return the same cached entity.
  behavior.nearestHostile(swarm, s1, 20)
  behavior.nearestPrey(swarm, s1, 20)
  check('hostile and rampage caches are separate slots',
    swarm && s1._hostileCache !== s1._preyCache)
}

// ---- 2. worker mode: trusted list pushed from the coordinator --------------
{
  const farm = makeFarm({ trusted: [LEADER, 'Buddy'], trust: null })
  farm.protectees = ['Pana']
  check('worker-mode: leader protected via pushed list', behavior.isRampageTarget(farm, LEADER) === false)
  check('worker-mode: protectee protected', behavior.isRampageTarget(farm, 'Pana') === false)
  check('worker-mode: whitelisted protected', behavior.isRampageTarget(farm, 'Buddy') === false)
  check('worker-mode: stranger IS a target', behavior.isRampageTarget(farm, 'Griefer') === true)
  check('worker-mode: own bot IS a target', behavior.isRampageTarget(farm, OWN_BOT) === true)
  check('empty name is never a target', behavior.isRampageTarget(farm, '') === false)
}

// ---- 3. aggroFor: config defaults + live override --------------------------
{
  const noCfg = makeFarm({ config: { ...config, aggression: undefined } })
  noCfg.config.aggression = undefined
  check('aggroFor is OFF when the config never mentions it', behavior.aggroFor(noCfg) === null)

  const off = makeFarm({ config: { ...config, aggression: { enabled: false } } })
  check('aggroFor is OFF when enabled:false', behavior.aggroFor(off) === null)

  const on = makeFarm()
  const a = behavior.aggroFor(on)
  check('aggroFor reads config defaults', a && a.enabled === true && a.radius === 26, a)

  // Live override pushed by !aggression <radius>
  on.aggroOverride = { enabled: true, radius: 50 }
  const b = behavior.aggroFor(on)
  check('live override widens the radius', b && b.radius === 50, b)

  on.aggroOverride = { enabled: false }
  check('live override can switch it off', behavior.aggroFor(on) === null)

  // Guard against the naming collision that would silently break every toggle:
  // a ctx method named `aggression` must NOT be mistaken for the override field.
  const trap = makeFarm()
  trap.aggression = () => {}          // simulates the method being present
  check('a method named `aggression` does not hijack the override',
    behavior.aggroFor(trap) && behavior.aggroFor(trap).enabled === true)
}

// ---- 4. end-to-end: idle bot actually attacks ------------------------------
async function e2e () {
  {
    const farm = makeFarm()
    const b = makeBot('bot1')
    farm.bots.set('bot1', b)
    addPlayer(b, 'Griefer', 2, 50, 0) // inside attackRange (3.2)
    b._farm.mode = 'idle'
    b._farm.nextThinkAt = 0
    await behavior.tick(farm, b)
    check('idle bot locks a raid target', b._farm.ai && b._farm.ai.kind === 'raid', b._farm.ai)
    check('idle bot actually swings at it', (b.attacked || 0) > 0, b.attacked)
    check('raid target is the visible player', b._farm.ai && b._farm.ai.name === 'Griefer', b._farm.ai)
  }

  // No prey in range -> it RUNS (sprints) to a wander point instead of idling.
  {
    const farm = makeFarm()
    const b = makeBot('bot1')
    farm.bots.set('bot1', b)
    b._farm.mode = 'idle'
    b._farm.nextThinkAt = 0
    await behavior.tick(farm, b)
    check('no prey -> bot picks a roam goal', b._farm.ai && b._farm.ai.kind === 'wander', b._farm.ai)
    check('roam goal is a SPRINT (runs, doesn amble)', b._controls.sprint === true, b._controls)
  }

  // Target dies / leaves mid-chase -> drop it, don't keep swinging at a ghost,
  // and recover onto a fresh goal instead of freezing.
  {
    const farm = makeFarm()
    const b = makeBot('bot1')
    farm.bots.set('bot1', b)
    addPlayer(b, 'Griefer', 2, 50, 0)
    b._farm.nextThinkAt = 0
    await behavior.tick(farm, b)
    const locked = b._farm.ai && b._farm.ai.kind === 'raid'

    delete b.entities.Griefer
    b.players.Griefer = { username: 'Griefer', entity: null }

    let relocked = false
    let recovered = false
    for (let i = 0; i < 4; i++) {
      b._farm.nextThinkAt = 0
      await behavior.tick(farm, b)
      const ai = b._farm.ai
      if (ai && ai.kind === 'raid' && ai.name === 'Griefer') relocked = true
      if (ai && ai.kind !== 'raid') recovered = true
    }
    check('raid acquires, then releases a vanished target', locked && !relocked, { locked, relocked })
    check('bot recovers onto a fresh goal (does not freeze)', recovered, b._farm.ai)
  }

  // Becoming a protectee mid-chase must make a bot stand down — and STAY down.
  // The real invariant is behavioural: no further hits land on them.
  {
    const farm = makeFarm()
    const b = makeBot('bot1')
    farm.bots.set('bot1', b)
    addPlayer(b, 'Griefer', 2, 50, 0)
    b._farm.nextThinkAt = 0
    await behavior.tick(farm, b)
    const wasRaid = b._farm.ai && b._farm.ai.kind === 'raid'

    farm.protectees = ['Griefer']         // leader ran !bodyguard Griefer
    const hitsAtProtect = b.attacked || 0

    let recovered = false
    for (let i = 0; i < 4; i++) {
      b._farm.nextThinkAt = 0
      await behavior.tick(farm, b)
      if (b._farm.ai && b._farm.ai.kind !== 'raid') recovered = true
    }
    check('stands down when the target becomes protected', wasRaid, b._farm.ai)
    check('never hits them again after they are protected',
      (b.attacked || 0) === hitsAtProtect, { before: hitsAtProtect, after: b.attacked || 0 })
    check('recovers onto a non-raid goal', recovered, b._farm.ai)
  }

  // Aggression off -> back to loyal follower.
  {
    const farm = makeFarm({ aggroOverride: { enabled: false } })
    const b = makeBot('bot1')
    farm.bots.set('bot1', b)
    addPlayer(b, LEADER, 8, 50, 0)
    addPlayer(b, 'Griefer', 2, 50, 0)
    b._farm.nextThinkAt = 0
    await behavior.tick(farm, b)
    check('aggression off -> follows the leader instead of attacking',
      b._farm.ai && b._farm.ai.kind === 'followLeader', b._farm.ai)
    check('aggression off -> nobody was hit', !b.attacked, b.attacked)
  }

  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(failed.length ? `AGGRESSION TEST FAILED (${failed.length})` : `AGGRESSION TEST PASSED (${results.length} checks)`)
  process.exit(failed.length ? 1 : 0)
}

e2e().catch(e => { console.error('ERROR', e); process.exit(1) })
