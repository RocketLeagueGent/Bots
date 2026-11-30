// Verifies MULTI-PLAYER orders + the new BODYGUARD mode, without a server.
// Stubs out mineflayer bots so we can drive behavior.tick() directly.
const Vec3 = require('vec3')
const config = require('./config.json')
const behavior = require('./src/behavior')
const { runLeaderCommand } = require('./src/commands')
const { namesFor } = require('./src/names')

const results = []
function check (label, cond) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}`)
}

// ---- stub farm + bots -------------------------------------------------------
function makeFarm () {
  return {
    config: { ...config, namePrefix: 'bot', leader: 'RocketLeagueGent' },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    pathfinding: new Set(),
    leaders: ['RocketLeagueGent'],
    protectees: [],
    bots: new Map()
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
      nextAttackAt: 0, nextStrafeAt: 0, strafeLeft: false,
      nextEquipCheckAt: 0, blocked: false, lastPos: null, lastCheckAt: 0,
      persona: 'guard', ai: null, threat: null, threatUntil: 0,
      targets: null, vip: null, guardTarget: null,
      nextThinkAt: Date.now() + 999999, lastHealth: 20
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

// ---- 1. command parsing: multiple names, commas, aliases --------------------
{
  const farm = makeFarm()
  const seen = {}
  const ctx = {
    config: farm.config,
    say () {},
    attack: (...p) => { seen.attack = p; return 1 },
    follow: (...p) => { seen.follow = p; return 1 },
    bodyguard: (...p) => { seen.bodyguard = p; return 1 },
    goto () { return 1 },
    stop () { seen.stop = true },
    onlineCount: () => 1,
    currentOrderLabel: () => 'idle'
  }
  runLeaderCommand(ctx, '!attack Steve Alex,Pana')
  runLeaderCommand(ctx, '!follow RocketLeagueGent Pana')
  runLeaderCommand(ctx, '!bodyguard RocketLeagueGent Pana Bob')

  check('attack parses space+comma separated names',
    JSON.stringify(seen.attack) === JSON.stringify(['Steve', 'Alex', 'Pana']))
  check('follow parses multiple names',
    JSON.stringify(seen.follow) === JSON.stringify(['RocketLeagueGent', 'Pana']))
  check('bodyguard parses multiple names',
    JSON.stringify(seen.bodyguard) === JSON.stringify(['RocketLeagueGent', 'Pana', 'Bob']))

  // Aliases must map to bodyguard too - capture each separately.
  const aliasSeen = []
  const aliasCtx = { ...ctx, bodyguard: (...p) => { aliasSeen.push(p) } }
  runLeaderCommand(aliasCtx, '!guard Pana')
  runLeaderCommand(aliasCtx, '!protect Steve')
  check('!guard and !protect aliases work', aliasSeen.length === 2)
}

// ---- 2. bodyguard: assign, stay close, engage threats -----------------------
async function bodyguardTests () {
  const farm = makeFarm()
  const guard = makeBot('bot1', 0, 50, 0)
  farm.bots.set('bot1', guard)

  // VIP 6 blocks away, no threats -> guard should move toward them.
  addPlayer(guard, 'Pana', 6, 50, 0)
  farm.protectees = ['Pana']
  guard._farm.mode = 'bodyguard'
  guard._farm.targets = ['Pana']

  await behavior.tick(farm, guard)
  check('bodyguard picks an assigned protectee', guard._farm.vip === 'Pana')
  // Out of range: the pathfinder gets a goal (movement is driven by it, not
  // by held control states), so assert on the goal rather than 'forward'.
  check('bodyguard paths toward protectee when out of range',
    guard._farm.moving === true)

  // Threat appears right next to the VIP -> guard must switch to attacking.
  const before = guard.attacked || 0
  addPlayer(guard, 'Griefer', 6.5, 50, 0)
  await behavior.tick(farm, guard)
  check('bodyguard engages a threat near the protectee',
    guard._farm.guardTarget === 'Griefer')

  // The VIP must NEVER be treated as hostile.
  const foe = behavior.nearestHostile(farm, guard, 10, guard.players.Pana.entity.position)
  check('protectee is never flagged hostile', foe === null || foe.username !== 'Pana')

  // A leader is never hostile either.
  addPlayer(guard, 'RocketLeagueGent', 2, 50, 0)
  const foe2 = behavior.nearestHostile(farm, guard, 10)
  check('leader is never flagged hostile', foe2 === null || foe2.username !== 'RocketLeagueGent')

  // Our own bots are never hostile. Use a name the generator actually
  // produced — names are random now, so a hardcoded 'bot7' is not ours.
  // Generate only the 7 names this assertion needs: asking for
  // `config.botCount` (2147483647 here) hits the known names.js landmine
  // (Set RangeError) and aborts the remaining checks. `namesFor` is
  // deterministic, so [6] is byte-identical either way.
  const ownName = namesFor(farm.config, 7)[6]
  addPlayer(guard, ownName, 1, 50, 0)
  const foe3 = behavior.nearestHostile(farm, guard, 10)
  check('friendly bots are never hostile',
    foe3 === null || foe3.username !== ownName || foe3.username === 'Griefer')

  // ---- 3. attack with MULTIPLE targets picks the nearest -------------------
  const farm2 = makeFarm()
  const atk = makeBot('bot2', 0, 50, 0)
  farm2.bots.set('bot2', atk)
  addPlayer(atk, 'Far', 30, 50, 0)
  addPlayer(atk, 'Near', 2, 50, 0)
  atk._farm.mode = 'attack'
  atk._farm.targets = ['Far', 'Near']
  await behavior.tick(farm2, atk)
  const nearest = behavior.nearestOf(atk, ['Far', 'Near'])
  check('multi-target attack picks NEAREST target', nearest && nearest.username === 'Near')

  // ---- 4. follow with MULTIPLE targets splits the swarm --------------------
  const a = makeBot('botA')
  const b = makeBot('botB')
  const pickA = behavior.stableAssign('botA', ['X', 'Y'])
  const pickB = behavior.stableAssign('botB', ['X', 'Y'])
  check('multi-target follow spreads bots across targets', pickA !== pickB)
  check('stableAssign is deterministic', behavior.stableAssign('botA', ['X', 'Y']) === pickA)

  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(failed.length ? `BODYGUARD TEST FAILED (${failed.length})` : 'BODYGUARD TEST PASSED')
  process.exit(failed.length ? 1 : 0)
}

bodyguardTests().catch(e => { console.error('ERROR', e); process.exit(1) })
