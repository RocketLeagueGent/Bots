'use strict'

// PERFORMANCE + HARDENING: what !perf / GET /perf / status().perf measure,
// and the crash containment that keeps one bad promise — or one dead worker
// thread — from taking the whole swarm down. Pinned here:
//
//   1. Farm.perf() reports tick cost, A* pressure, memory and lifetime
//      join/kick counters; status() embeds it
//   2. tickAll() actually measures its own slice (EMA) and skips offline bots
//   3. the A* budget is WINDOWED — it can never stick at "deny" forever
//   4. unhandled rejections are counted + logged, NOT fatal (Node's default
//      would kill every live socket on one stray rejected promise)
//   5. uncaught exceptions still exit — but only after printing the stack
//   6. the coordinator aggregates shard perf, counts worker crashes, resets
//      the count when a worker boots cleanly, and backs off exponentially
//      (capped) when respawning — a crash-loop must never become a
//      reconnect storm against the game server

const fs = require('fs')
const os = require('os')
const path = require('path')
const { Farm } = require('./src/manager')
const { Coordinator, respawnDelayFor } = require('./src/coordinator')
const { installCrashGuards, crashStats } = require('./src/guard')
const { pfAllowed } = require('./src/behavior')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: Boolean(cond) })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`)
}

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-'))
const silent = { info: () => {}, warn: () => {}, error: () => {} }

// --- 1. Farm.perf() shape on a fresh, offline farm --------------------------
{
  const f = new Farm(cfg, silent, { names: [], trustFile: path.join(tmp, 'farm.json') })
  const p = f.perf()
  check('perf() reports a numeric tick average', typeof p.tickAvgMs === 'number' && p.tickAvgMs >= 0, p.tickAvgMs)
  check('perf() reports memory in MB', p.heapMB > 0 && p.rssMB > 0, { heapMB: p.heapMB, rssMB: p.rssMB })
  check('perf() starts join/kick counters at zero', p.joins === 0 && p.kicks === 0, p)
  check('perf() carries the A* budget with nothing spent', p.pathfindBudget > 0 && p.pathfindsThisSec === 0, p)
  check('perf() reports the tick cadence', p.tickEveryMs > 0 && p.tickBuckets >= 1, p)
  check('perf() reports pending retries (none yet)', p.retriesPending === 0, p)
  check('status() embeds the perf snapshot',
    f.status().perf && typeof f.status().perf.tickAvgMs === 'number')
}

// --- 2. tickAll() instrumentation -------------------------------------------
{
  const f = new Farm(cfg, silent, { names: [], trustFile: path.join(tmp, 'tick.json') })
  // Entity-less entries are skipped by the tick loop: a bot that hasn't
  // spawned yet must never be dispatched (it would throw in behavior.tick).
  f.bots.set('ghost1', { username: 'ghost1', entity: null })
  f.bots.set('ghost2', { username: 'ghost2', entity: null })
  f.tickAll()
  check('tickAll() skips offline bots', f._tickLastBots === 0, f._tickLastBots)
  check('tickAll() records the slice cost', typeof f._tickEmaMs === 'number' && f._tickEmaMs >= 0, f._tickEmaMs)
  f.bots.clear()
}

// --- 3. the A* budget is windowed, never sticky -----------------------------
{
  const farm = { pfWindowStart: Date.now(), pfCount: 0, config: { maxPathfindsPerSecond: 3 } }
  const allowed = [pfAllowed(farm), pfAllowed(farm), pfAllowed(farm)]
  check('A* budget grants exactly the configured number per second',
    allowed.every(Boolean) && farm.pfCount === 3, farm.pfCount)
  check('A* budget denies the request over the limit', pfAllowed(farm) === false, farm.pfCount)
  // A second has passed: the window must roll over. If it didn't, every bot
  // would walk straight forever ("bots feel like they ignore the pathfinder").
  farm.pfWindowStart = Date.now() - 1001
  check('A* budget resets when its window rolls over',
    pfAllowed(farm) === true && farm.pfCount === 1, farm)
}

// --- 4. crash guards: rejections are survivable, exceptions are loud --------
{
  const logged = []
  const log = { info: () => {}, warn: m => logged.push(['warn', m]), error: m => logged.push(['error', m]) }
  const before = {
    rej: process.listenerCount('unhandledRejection'),
    unc: process.listenerCount('uncaughtException')
  }
  installCrashGuards('test', log, { exitOnUncaught: false })
  check('crash guards register both process handlers',
    process.listenerCount('unhandledRejection') === before.rej + 1 &&
    process.listenerCount('uncaughtException') === before.unc + 1)

  const rejectionsBefore = crashStats().rejections
  process.emit('unhandledRejection', new Error('synthetic boom'), Promise.resolve())
  check('an unhandled rejection is counted', crashStats().rejections === rejectionsBefore + 1)
  check('an unhandled rejection is logged with its message',
    logged.some(([lvl, m]) => lvl === 'warn' && /synthetic boom/.test(m)), logged)

  process.emit('uncaughtException', new Error('synthetic fatal'))
  check('an uncaught exception prints its message (would exit in production)',
    logged.some(([lvl, m]) => lvl === 'error' && /synthetic fatal/.test(m)), logged)

  // Remove ONLY the handlers this test installed, so the rest of the suite
  // (and Node's own internals) are untouched.
  for (const l of process.listeners('unhandledRejection').slice(before.rej)) process.removeListener('unhandledRejection', l)
  for (const l of process.listeners('uncaughtException').slice(before.unc)) process.removeListener('uncaughtException', l)
  check('test process handlers cleaned up',
    process.listenerCount('unhandledRejection') === before.rej &&
    process.listenerCount('uncaughtException') === before.unc)
}

// --- 5. coordinator: aggregation, worker-crash bookkeeping, backoff ---------
{
  const coordCfg = { ...cfg, trustFile: path.join(tmp, 'coord.json') }
  const c = new Coordinator(coordCfg, silent)
  const p = c.perf()
  check('coordinator perf() reports the worker pool',
    p.workers === 0 && p.workersWanted === 0, p)
  check('coordinator perf() reports fleet counters from zero',
    p.joins === 0 && p.kicks === 0 && p.shardCrashes === 0, p)
  check('coordinator perf() reports its own memory', p.heapMB > 0 && p.rssMB > 0, p)
  check('coordinator status() embeds the perf snapshot',
    c.status().perf && typeof c.status().perf.tickAvgMs === 'number')

  // Backoff grows with the crash count and is hard-capped: an exponential
  // that never saturates would space respawns hours apart; no cap at all
  // would hammer the game server with reconnects.
  const d1 = respawnDelayFor(1)
  const d5 = respawnDelayFor(5)
  const d9 = respawnDelayFor(9)
  check('respawn backoff grows with the crash count', d1 < d5, { d1, d5 })
  check('respawn backoff is capped at ~30s', d9 >= 30000 && d9 <= 30500, d9)

  // Shutdown first: a worker exiting while the farm stops must NOT respawn.
  const warns = []
  const errs = []
  c.log = { info: () => {}, warn: m => warns.push(m), error: m => errs.push(m) }
  c.running = false
  c.onWorkerExit(0, 1, () => {})
  check('no respawn bookkeeping after shutdown',
    c.shardCrashes.size === 0 && warns.length === 0,
    { crashes: c.shardCrashes.size, warns })

  // A live crash: counted and scheduled for a respawn.
  c.running = true
  c.onWorkerExit(0, 1, () => {})
  check('a dead worker is counted as a shard crash', c.shardCrashes.get(0) === 1, [...c.shardCrashes])
  check('a dead worker is scheduled for respawn',
    warns.some(m => /respawning in/.test(m)), warns)

  // A worker that boots cleanly resets its crash count — so a farm that ran
  // fine for hours gets a fresh allowance, and only a true crash-LOOP trips
  // the cap.
  c.shardCrashes.set(2, 3)
  c.onWorkerMessage(2, { type: 'ready', count: 5 })
  check('a worker that boots cleanly resets its crash count', !c.shardCrashes.has(2))

  // Crash-loop guard: past the cap the shard stays down (loudly).
  c.maxWorkerRespawns = 0
  c.onWorkerExit(1, 1, () => {})
  check('crash-loop guard leaves the shard down after the cap',
    errs.some(m => /leaving this shard down/.test(m)), errs)

  c.running = false // make absolutely sure the scheduled respawn can't fire
}

const failed = results.filter(r => !r.ok)
console.log('---')
console.log(failed.length
  ? `PERF TEST FAILED (${failed.length}/${results.length} checks)`
  : `PERF TEST PASSED (${results.length} checks)`)
process.exit(failed.length ? 1 : 0)
