'use strict'

// BUILDING: bots must be able to gather their own materials and put up a
// named structure, end to end, without anyone handing them blocks. The
// guarantees pinned here:
//
//   1. every structure plan is BUILDABLE in order — each cell has a support
//      (ground or an earlier cell) the moment its turn comes (greedy topo)
//   2. assignment is a disjoint round-robin split across online bots
//   3. standFor/findSupports pick vanilla-legit placement (on top first)
//   4. gather finds only fast, accepted material near the bot
//   5. the !build command and its ctx contract are wired on BOTH ctx classes
//   6. doBuild really runs: dig -> pick up -> equip -> place, cell by cell,
//      and ends idle with the whole plan solid
//   7. the watchdog abandons a job that stops making progress

const Vec3 = require('vec3')
const path = require('path')
const os = require('os')
const fs = require('fs')
const config = require('./config.json')
const behavior = require('./src/behavior')
const {
  ACCEPTED, STRUCTURES, STRUCTURE_NAMES,
  planStructure, assignPlan, prepareOrder, standFor, findSupports,
  countMaterials, findSource
} = require('./src/build')
const { COMMANDS, requiredCtxMembers, validateCtx, runLeaderCommand } = require('./src/commands')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: Boolean(cond) })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : '  -> ' + JSON.stringify(extra)}`)
}

const ORIGIN = { x: 100, y: 64, z: 200 }
const key = (x, y, z) => x + ',' + y + ',' + z

// ---------------------------------------------------------------------------
// 1. structure library validity + plan buildability (all structures)
// ---------------------------------------------------------------------------
{
  check('library exposes structures', STRUCTURE_NAMES.length >= 5, STRUCTURE_NAMES)
  check('!build lists the library in usage', COMMANDS.find(c => c.name === 'build').usage.includes('hut'))

  for (const name of STRUCTURE_NAMES) {
    const def = STRUCTURES[name]
    const unique = new Set(def.cells.map(c => c.join(',')))
    check(`${name}: cells non-empty, unique, in bounds`,
      def.cells.length > 0 && unique.size === def.cells.length &&
      def.cells.every(c => c.length === 3 && Math.abs(c[0]) <= 3 && Math.abs(c[2]) <= 3 && c[1] >= 0 && c[1] <= 6),
      def.cells.length - unique.size)

    const pl = planStructure(name, ORIGIN)
    check(`${name}: plan ok and complete`, pl.ok === true && pl.plan.length === def.cells.length, pl.error)

    // The invariant that makes multi-bot building work: simulate the plan in
    // order on flat ground and every cell must find a support when its turn
    // comes (ground below the origin, or a cell placed earlier).
    const placed = new Set()
    const solid = (x, y, z) => y < ORIGIN.y || placed.has(key(x, y, z))
    let allSupported = true
    for (const c of pl.plan) {
      const ok = solid(c.x, c.y - 1, c.z) || solid(c.x, c.y + 1, c.z) ||
        solid(c.x + 1, c.y, c.z) || solid(c.x - 1, c.y, c.z) ||
        solid(c.x, c.y, c.z + 1) || solid(c.x, c.y, c.z - 1)
      if (!ok) { allSupported = false; break }
      placed.add(key(c.x, c.y, c.z))
    }
    check(`${name}: every cell supported in plan order`, allSupported)

    // Bottom-up: no cell above y of a cell that carries it — implied by the
    // check above, but pin the cheap version too.
    const ys = pl.plan.map(c => c.y - ORIGIN.y)
    check(`${name}: plan stays at dy >= 0`, ys.every(d => d >= 0), ys.filter(d => d < 0))
  }

  const hut = STRUCTURES.hut.cells
  check('hut has a doorway (1x3 gap in the wall)',
    !hut.some(c => c[0] === 0 && c[2] === -2 && c[1] <= 2) &&
    hut.some(c => c[0] === 0 && c[2] === -2 && c[1] === 3))
  const tower = STRUCTURES.tower.cells
  check('tower has a doorway too',
    !tower.some(c => c[0] === 0 && c[2] === -1 && c[1] <= 3) &&
    tower.some(c => c[0] === 0 && c[2] === -1 && c[1] === 4))

  check('unknown structure refused', planStructure('skyscraper', ORIGIN).ok === false)
  check('missing origin refused', planStructure('hut', null).ok === false)
}

// ---------------------------------------------------------------------------
// 2. assignment: disjoint, complete, order-preserving
// ---------------------------------------------------------------------------
{
  const pl = planStructure('hut', ORIGIN)
  const assign = assignPlan(pl.plan, ['B1', 'B2', 'B3'])
  const all = [].concat(assign.B1, assign.B2, assign.B3)
  const sortedUp = i => i.every((v, n) => n === 0 || v > i[n - 1])
  check('3-way split covers every cell exactly once',
    all.length === pl.plan.length && new Set(all).size === pl.plan.length, all.length)
  check('each bot keeps the plan order', sortedUp(assign.B1) && sortedUp(assign.B2) && sortedUp(assign.B3))

  const empty = assignPlan(pl.plan, [])
  check('no bots -> empty assignment', Object.keys(empty).length === 0)
}

// ---------------------------------------------------------------------------
// 3. standFor / findSupports
// ---------------------------------------------------------------------------
{
  const pl = planStructure('hut', ORIGIN)
  const groundCols = new Set(pl.plan.filter(c => c.dy === 0).map(c => c.dx + ',' + c.dz))

  const wallCell = pl.plan.find(c => c.dx === 2 && c.dy === 1 && c.dz === 0)
  const s1 = standFor(wallCell, ORIGIN, groundCols)
  check('wall cell: stand outside the footprint', s1.x === wallCell.x + 1 && s1.y === ORIGIN.y, s1)

  const roofMid = pl.plan.find(c => c.dx === 1 && c.dy === 3 && c.dz === 1)
  const s2 = standFor(roofMid, ORIGIN, groundCols)
  check('interior roof cell: stand under it (column open)', s2.x === roofMid.x && s2.z === roofMid.z && s2.y === ORIGIN.y, s2)

  const lineCenter = { x: 0, y: 64, z: 0, dx: 0, dy: 1, dz: 0 }
  const s3 = standFor(lineCenter, ORIGIN, new Set(['0,0']))
  check('centre of a line: step aside, never onto the cell', (s3.x !== 0 || s3.z !== 0), s3)

  // Under-first: solid ground below wins with an up face.
  const ground = new Map([[key(5, 63, 5), { name: 'stone', boundingBox: 'block', position: new Vec3(5, 63, 5) }]])
  const cellA = { x: 5, y: 64, z: 5 }
  const supA = findSupports(cellA, p => ground.get(key(p.x, p.y, p.z)) || null, null)
  check('support below -> click top face (0,1,0)',
    supA.length === 1 && supA[0].face.x === 0 && supA[0].face.y === 1 && supA[0].face.z === 0, supA[0] && supA[0].face)

  // No ground: a horizontal neighbour, and the far side is preferred when we
  // say where the bot stands (so the clicked face looks at the bot).
  const side = new Map([[
    key(6, 65, 5),
    { name: 'dirt', boundingBox: 'block', position: new Vec3(6, 65, 5) },
  ], [
    key(4, 65, 5),
    { name: 'dirt', boundingBox: 'block', position: new Vec3(4, 65, 5) },
  ]])
  const cellB = { x: 5, y: 65, z: 5 }
  const supB = findSupports(cellB, p => side.get(key(p.x, p.y, p.z)) || null, { x: 7, y: 64, z: 5 })
  check('side supports found with outward faces',
    supB.length === 2 && supB.every(s => Math.abs(s.face.y) === 0 || s.face.y === 1), supB.map(s => s.face))
  check('far side first (face aims back at the bot)',
    supB[0].block.position.x === 4, supB[0].block.position)

  check('isolated cell has no support', findSupports(cellB, () => null, null).length === 0)
}

// ---------------------------------------------------------------------------
// 4. gather: countMaterials / findSource
// ---------------------------------------------------------------------------
{
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    inventory: { items: () => [{ name: 'dirt', count: 32 }, { name: 'grass_block', count: 2 }, { name: 'cobblestone', count: 64 }] },
    blockAt (p) {
      const k = key(p.x, p.y, p.z)
      if (k === key(2, 64, 0)) return { name: 'dirt', boundingBox: 'block', position: new Vec3(2, 64, 0) }
      if (k === key(1, 64, 0)) return { name: 'dirt', boundingBox: 'block', position: new Vec3(1, 64, 0) } // undiggable
      if (k === key(-3, 64, 0)) return { name: 'cobblestone', boundingBox: 'block', position: new Vec3(-3, 64, 0) }
      return null
    },
    digTime (b) { return b.position.x === 1 ? Infinity : 100 }
  }
  check('countMaterials sums accepted only', countMaterials(bot) === 34, countMaterials(bot))

  const src = findSource(bot)
  check('findSource picks a fast accepted block (skips Infinity + stone)',
    src && src.position.x === 2, src && src.position)

  const empty = { ...bot, blockAt: () => null }
  check('findSource returns null when nothing to dig', findSource(empty) === null)

  // Exclusion: planned structure cells must never be dug (the next candidates
  // in this stub world are undiggable dirt and stone, so the result is null).
  check('findSource never returns an excluded (planned) block',
    findSource(bot, 6, new Set(['2,64,0'])) === null)

  const accepted = [...ACCEPTED]
  check('accepted materials are hand-diggable classics',
    accepted.includes('dirt') && accepted.includes('sand') && !accepted.includes('stone') && !accepted.includes('bedrock'))
}

// ---------------------------------------------------------------------------
// 5. command contract: wired on BOTH ctx classes, both branches
// ---------------------------------------------------------------------------
{
  const req = requiredCtxMembers()
  check('ctx.build is a required member', req.includes('build'), req.filter(m => m.includes('bui')))

  const calls = []
  const said = []
  const rec = new Proxy({}, {
    get (o, p) {
      if (p === 'config') return { chatCommandPrefix: '!' }
      return (...a) => { calls.push([p, ...a]); return p === 'build' ? 1 : undefined }
    },
    set (o, p, v) { o[p] = v; return true }
  })
  runLeaderCommand(rec, '!build hut', 'Leader')
  check('!build <valid> calls ctx.build', calls.some(c => c[0] === 'build' && c[1] === 'hut'), calls)

  calls.length = 0
  runLeaderCommand(rec, '!build nope', 'Leader')
  check('!build <invalid> shows usage and does NOT call build',
    !calls.some(c => c[0] === 'build') && calls.some(c => c[0] === 'say'), calls)

  const silent = { info: () => {}, warn: () => {}, error: () => {} }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'build-'))
  const { Farm } = require('./src/manager')
  const { Coordinator } = require('./src/coordinator')
  const farm = new Farm(config, silent, { names: [], trustFile: path.join(tmp, 'f.json') })
  const coord = new Coordinator(config, silent, { trustFile: path.join(tmp, 'c.json') })
  check('Farm implements every ctx member', validateCtx(farm).length === 0, validateCtx(farm))
  check('Coordinator implements every ctx member', validateCtx(coord).length === 0, validateCtx(coord))

  // 6. Farm.build error paths (deterministic without a server) + broadcast.
  check('Farm.build rejects unknown structure',
    farm.build('nope').ok === false && /unknown structure/.test(farm.build('nope').error))
  check('Farm.build without a visible leader explains itself',
    farm.build('hut').ok === false && /leader/.test(farm.build('hut').error))

  farm.bots.set('B1', {
    name: 'B1',
    entity: {},
    players: { [config.leader]: { entity: { position: new Vec3(10.7, 65.2, -3.9) } } },
    _farm: { name: 'B1', mode: 'idle', moving: false }
  })
  const n = farm.build('hut')
  check('Farm.build with a leader online broadcasts the order', n === 1, n)
  const ord = farm.globalOrder
  check('order carries plan/assign/ground',
    ord && ord.mode === 'build' && Array.isArray(ord.plan) && ord.assign.B1 && Array.isArray(ord.ground),
    ord && Object.keys(ord))
  check('origin floored from the leader feet', ord.origin.x === 10 && ord.origin.y === 65 && ord.origin.z === -4, ord.origin)
  check('ground columns are only dy-0 cells',
    ord.ground.length === STRUCTURES.hut.cells.filter(c => c[1] === 0).length, ord.ground.length)
  check('applyOrder built the job on the bot',
    farm.bots.get('B1')._farm.mode === 'build' && farm.bots.get('B1')._farm.build.mine.length === ord.plan.length)

  // Any other order (or none) drops the job.
  farm.applyOrder(farm.bots.get('B1'), { mode: 'hold' })
  check('a different order cancels the build job',
    farm.bots.get('B1')._farm.build === null && farm.bots.get('B1')._farm.mode === 'hold')

  // Coordinator mirrors the same contract.
  check('Coordinator.build rejects unknown structure', coord.build('nope').ok === false)
  check('Coordinator.build without a visible leader explains itself',
    coord.build('hut').ok === false && /leader/.test(coord.build('hut').error))
}

// ---------------------------------------------------------------------------
// 7. doBuild end to end: gather -> equip -> place every cell, end idle.
//    World: stone ground at y63, platform cells start as air at y64, dirt
//    pillars outside the footprint are the only accepted material.
// ---------------------------------------------------------------------------
async function e2e () {
  const platform = planStructure('platform', { x: 0, y: 64, z: 0 })
  const world = new Map()
  const set = (x, y, z, name) => world.set(key(x, y, z), { name, boundingBox: 'block', position: new Vec3(x, y, z) })

  for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) set(x, 63, z, 'stone') // ground
  for (const sx of [-5, 5]) for (let z = -6; z <= 6; z++) { set(sx, 64, z, 'dirt'); set(sx, 65, z, 'dirt') } // sources

  const inv = []
  const places = []
  const digs = []
  const controls = {}
  const bot = {
    username: 'Builder1',
    health: 20,
    entity: { position: new Vec3(3, 64, 3), height: 1.8, username: 'Builder1' },
    players: {},
    entities: {},
    _client: { closed: false },
    inventory: { items: () => inv },
    heldItem: null,
    pathfinder: {
      isMoving: () => false,
      stop () {},
      // Instant "path found": land on the goal so the next tick is close
      // enough to act (mirrors arrival without simulating navigation).
      setGoal (g) { bot.entity.position = new Vec3(g.x, g.y, g.z) },
      setMovements () {}
    },
    setControlState (k, v) { controls[k] = v },
    clearControlStates () {},
    lookAt () { return Promise.resolve() },
    chat () {},
    blockAt (p) { return world.get(key(p.x, p.y, p.z)) || null },
    digTime () { return 100 },
    async dig (blk) {
      digs.push(blk.position.clone())
      world.delete(key(blk.position.x, blk.position.y, blk.position.z))
      inv.push({ name: 'dirt', count: 1 })
    },
    async equip (item) { bot.heldItem = { name: item.name, count: 1 } },
    async placeBlock (ref, face) {
      const t = ref.position.plus(face)
      places.push({ target: t.clone(), face: { x: face.x, y: face.y, z: face.z } })
      world.set(key(t.x, t.y, t.z), { name: 'dirt', boundingBox: 'block', position: t.clone() })
      // the placed block consumes one material (hotbar stack drops)
      const i = inv.findIndex(it => it.name === 'dirt')
      if (i >= 0) { inv[i].count--; if (inv[i].count <= 0) inv.splice(i, 1) }
      if (!inv.some(it => it.name === 'dirt')) bot.heldItem = null
    },
    _farm: {
      name: 'Builder1', mode: 'build', target: null, targets: null, coords: null,
      moving: false, goalSig: null, goalInFlight: false, goalSetAt: 0,
      nextAttackAt: 0, nextStrafeAt: 0, strafeLeft: false, nextLookAt: 0,
      nextEquipCheckAt: 0, blocked: false, lastPos: null, lastCheckAt: 0,
      persona: 'guard', ai: null, threat: null, threatUntil: 0,
      vip: null, guardTarget: null, until: 0, build: null,
      forwardIntent: false, jumpHeld: false, strafeHeld: false,
      unstuckLevel: 0, unstuckSince: 0, unstuckPos: null, unstuckAt: 0,
      unstuckRecoverUntil: 0, unstuckStrafe: false, unstuckYaw: 0,
      unstuckHopAt: 0, unstuckHopUntil: 0, unstuckJitterUntil: 0,
      nextThinkAt: 0, lastHealth: 20
    }
  }

  const farm = {
    config: { ...config, leader: 'Leader' },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    pathfinding: new Set(),
    leaders: ['Leader'],
    protectees: [],
    bots: new Map(),
    pfWindowStart: 0,
    pfCount: 0,
    // Mirror of the Farm constructor field applyOrder reads (shared build
    // plan Sets). The stub predates it; without it prototype.applyOrder
    // dereferences undefined.
    _buildSets: new WeakMap()
  }

  // Install the job exactly the way a broadcast does.
  const prep = prepareOrder('platform', { x: 0, y: 64, z: 0 }, ['Builder1'])
  check('prepareOrder produces an order for the e2e', prep.ok === true && prep.blocks === 25, prep.error)
  farm.applyOrder = require('./src/manager').Farm.prototype.applyOrder
  farm.applyOrder(bot, prep.order)
  check('job installed on the stub farm', bot._farm.mode === 'build' && bot._farm.build.mine.length === 25)

  let ticks = 0
  while (bot._farm.mode === 'build' && ticks < 400) { await behavior.tick(farm, bot); ticks++ }

  check('platform finished within the tick budget', bot._farm.mode === 'idle', `${ticks} ticks, mode=${bot._farm.mode}`)
  check('job state cleared on completion', bot._farm.build === null)
  const placedAll = platform.plan.every(c => {
    const b = world.get(key(c.x, c.y, c.z))
    return b && b.name === 'dirt' && b.boundingBox === 'block'
  })
  check('all 25 platform cells are solid', placedAll)
  check('every placement was placed ON TOP of a support (face 0,1,0)',
    places.length === 25 && places.every(p => p.face.y === 1 && p.face.x === 0 && p.face.z === 0),
    places.slice(0, 3))
  check('materials were gathered by digging, not spawned',
    digs.length === 25 && inv.length === 0, { digs: digs.length, inv: inv.length })
  check('every dig was a raw source block, never the structure itself',
    digs.every(p => Math.abs(p.x) === 5), digs.filter(p => Math.abs(p.x) !== 5).slice(0, 3))

  // Watchdog: a job that stops progressing must be abandoned, not hang.
  const prep2 = prepareOrder('platform', { x: 0, y: 64, z: 0 }, ['Builder1'])
  farm.applyOrder(bot, prep2.order)
  bot._farm.build.progressAt = Date.now() - 91000
  let logged = ''
  farm.log.warn = () => {}
  farm.log.info = m => { logged = m }
  await behavior.tick(farm, bot)
  check('watchdog abandons a stuck job',
    bot._farm.mode === 'idle' && bot._farm.build === null && /no progress/.test(logged), logged)

  // A no-material world gives up instead of digging forever. Two ticks: the
  // first enters the gather phase (which starts the no-source budget NOW),
  // the second runs with that budget already expired.
  const world2 = new Map()
  for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) world2.set(key(x, 63, z), { name: 'stone', boundingBox: 'block', position: new Vec3(x, 63, z) })
  bot.blockAt = p => world2.get(key(p.x, p.y, p.z)) || null
  farm.log.info = m => { logged = m }
  const prep3 = prepareOrder('platform', { x: 0, y: 64, z: 0 }, ['Builder1'])
  farm.applyOrder(bot, prep3.order)
  await behavior.tick(farm, bot) // work -> toSource (starts the budget)
  check('gather phase entered when no material is held', bot._farm.build.phase === 'toSource', bot._farm.build.phase)
  bot._farm.build.gAt = Date.now() - 8100 // beyond the no-source budget
  await behavior.tick(farm, bot)
  check('no material anywhere -> job abandoned with a reason',
    bot._farm.mode === 'idle' && /no diggable material/.test(logged), logged)
}

// ---------------------------------------------------------------------------
// 8. dashboard renders the Builder card from the library
// ---------------------------------------------------------------------------
{
  const { dashboardHtml } = require('./src/dashboard')
  const html = dashboardHtml(config)
  check('dashboard has the Builder card',
    html.includes('id="buildsel"') && html.includes("post('/build'"))
  check('structure options are rendered server-side',
    html.includes('value="hut"') && html.includes('value="platform"'))
}

e2e().then(() => {
  const failed = results.filter(r => !r.ok)
  console.log(failed.length ? `BUILD TEST FAILED (${failed.length})` : `BUILD TEST PASSED (${results.length} checks)`)
  if (failed.length) process.exitCode = 1
}).catch(err => {
  console.error('BUILD TEST THREW:', err)
  process.exitCode = 1
})
