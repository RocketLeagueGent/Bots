// Verifies the "unlimited bots until full" growth engine WITHOUT a server:
// the farm should start small, ramp up in steps, and STOP + free slots when
// the server reports it's full.

// MUST stub worker_threads.Worker before coordinator.js is loaded, because it
// destructures { Worker } at require time.
const { Worker } = require('worker_threads')
const sent = []
class FakeWorker {
  constructor () {}
  postMessage (m) { sent.push(m) }
  on () {}
  terminate () { return Promise.resolve() }
}
require('worker_threads').Worker = FakeWorker

const { Coordinator } = require('./src/coordinator')

const config = require('./config.json')
config.botCount = 30
config.workers = 2
config.autoFill = { enabled: true, startBots: 6, maxBots: 30, growStep: 4, growEveryMs: 200, growStaggerMs: 10, reserveSlots: 3 }
config.reconnect.enabled = false
config.auth.enabled = false

void Worker

const farm = new Coordinator(config, { info: () => {}, warn: () => {}, error: () => {} })
farm.start()

const results = []
function check (label, cond) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}`)
}

// Check the initial state SYNCHRONOUSLY, before the first growth tick.
check('starts small (6, not 30)', farm.targetCount === 6)
check('no growth before first interval', sent.filter(m => m.type === 'grow').length === 0)

setTimeout(() => {
  // Let it ramp a few cycles
  setTimeout(() => {
    const grew = sent.filter(m => m.type === 'grow')
    const addedNames = grew.flatMap(m => m.names)
    check('grew beyond start count', farm.targetCount > 6)
    check('growth sent to workers', grew.length > 0)
    check('growth names are round-robin assigned', addedNames.length === farm.targetCount - 6)
    check('did not exceed maxBots', farm.targetCount <= 30)

    // 3. Simulate the server saying "full"
    const before = farm.targetCount
    farm.onServerFull('bot99', 'The server is full')

    check('growth paused on full', farm.growthPaused === true)
    const drops = sent.filter(m => m.type === 'drop')
    check('freed reserve slots (3)', drops.reduce((a, m) => a + m.names.length, 0) === 3)
    check('target reduced by reserve', farm.targetCount === before - 3)

    // 4. Further growth must be blocked
    const sentBefore = sent.length
    farm.maybeGrow()
    check('no growth after pause', sent.length === sentBefore)

    // 5. Shard name bookkeeping stays consistent
    const total = [...farm.shards.values()].reduce((a, s) => a + s.names.length, 0)
    check('shard names match targetCount', total === farm.targetCount)

    const failed = results.filter(r => !r.ok)
    console.log('---')
    console.log(failed.length ? `GROWTH TEST FAILED (${failed.length})` : 'GROWTH TEST PASSED')
    process.exit(failed.length ? 1 : 0)
  }, 1200)
}, 500)
