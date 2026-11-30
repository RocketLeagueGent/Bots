// Verifies the "say/command ALL" fan-out: the coordinator must reach EVERY
// shard, and each shard must reach EVERY online bot on it.
//
// The reported symptom was "only one bot speaks when I pick ALL", so these
// checks exist to prove the dispatch layer is or is not at fault.
const { Coordinator } = require('./src/coordinator')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`)
}
const silent = { info: () => {}, warn: () => {}, error: () => {} }

function makeCfg (over = {}) {
  return Object.assign({
    host: 'h.example', port: 25565, version: '1.21.11',
    botCount: 12, leader: 'Leader', workers: 4,
    auth: { file: require('path').join(require('os').tmpdir(), 'fanout-pw.json') },
    autoFill: { enabled: false, startBots: 12, maxBots: 12 }
  }, over)
}

// --- 1. coordinator reaches EVERY shard, not just the first -----------------
async function phase1 () {
  const c = new Coordinator(makeCfg(), silent)
  c.shards.set(0, { names: ['a'], status: null })
  c.shards.set(1, { names: ['b'], status: null })
  c.shards.set(2, { names: ['c'], status: null })

  const got = []
  // Fake workers that record what they were told, and answer like real ones.
  for (const id of [0, 1, 2]) {
    c.workers.set(id, {
      postMessage: (m) => {
        got.push({ id, type: m.type, message: m.message, command: m.command })
        // Real workers echo the count back with the same key.
        if (m.key) c.onWorkerMessage(id, { type: 'fanoutResult', key: m.key, count: 5 })
      }
    })
  }

  await c.sayAll('hello all')
  check('sayAll reaches all 3 shards', got.filter(g => g.type === 'sayAll').length === 3, got)

  got.length = 0
  await c.commandAll('/spawn')
  check('commandAll reaches all 3 shards', got.filter(g => g.type === 'commandAll').length === 3, got)

  // The message/command payload must survive the hop.
  const sa = got.find(g => g.type === 'commandAll')
  check('commandAll carries the command text', sa && sa.command === '/spawn', sa)
}

// --- 1b. the reported count is the REAL total across shards ----------------
async function phase1b () {
  const c = new Coordinator(makeCfg(), silent)
  c.shards.set(0, { names: ['a'], status: null })
  c.shards.set(1, { names: ['b'], status: null })
  c.shards.set(2, { names: ['c'], status: null })

  // Each shard reports a DIFFERENT number of bots that actually spoke.
  const perShard = { 0: 3, 1: 7, 2: 2 }
  for (const id of [0, 1, 2]) {
    c.workers.set(id, {
      postMessage: (m) => {
        if (m.key) c.onWorkerMessage(id, { type: 'fanoutResult', key: m.key, count: perShard[id] })
      }
    })
  }

  const total = await c.sayAll('count me')
  check('sayAll resolves the SUM across shards (3+7+2)', total === 12, total)

  const totalCmd = await c.commandAll('/who')
  check('commandAll resolves the SUM across shards', totalCmd === 12, totalCmd)
}

// --- 1c. a shard that never answers must not hang the request --------------
async function phase1c () {
  const c = new Coordinator(makeCfg(), silent)
  c.shards.set(0, { names: ['a'], status: null })
  c.shards.set(1, { names: ['b'], status: null })

  // Shard 0 replies; shard 1 is dead silent.
  c.workers.set(0, { postMessage: (m) => { if (m.key) c.onWorkerMessage(0, { type: 'fanoutResult', key: m.key, count: 4 }) } })
  c.workers.set(1, { postMessage: () => {} })

  const started = Date.now()
  const total = await c.sayAll('half dead')
  const took = Date.now() - started
  check('a silent shard still resolves with the live shard\'s count', total === 4, total)
  check('and it resolves promptly (not after the full timeout)', took < 2500, took + 'ms')
}

// --- 1d. no shards at all resolves to 0, not a crash -----------------------
async function phase1d () {
  const c = new Coordinator(makeCfg(), silent)
  const total = await c.sayAll('nobody here')
  check('no shards -> resolves 0', total === 0, total)
}

// --- 2. sayFrom routes to the shard that OWNS the name ----------------------
function phase2 () {
  const c = new Coordinator(makeCfg(), silent)
  c.shards.set(0, { names: ['alpha', 'gamma'], status: null })
  c.shards.set(1, { names: ['beta'], status: null })
  const got = []
  for (const id of [0, 1]) c.workers.set(id, { postMessage: (m) => got.push({ id, ...m }) })

  c.sayFrom('beta', 'hi beta')
  check('sayFrom("beta") routes to shard 1', got.length === 1 && got[0].id === 1 && got[0].name === 'beta', got)

  got.length = 0
  c.sayFrom('gamma', 'hi gamma')
  check('sayFrom("gamma") routes to shard 0', got.length === 1 && got[0].id === 0 && got[0].name === 'gamma', got)
}

// --- 3. workerIdFor is correct for every known name -------------------------
function phase3 () {
  const c = new Coordinator(makeCfg(), silent)
  c.shards.set(0, { names: ['n0', 'n2', 'n4'], status: null })
  c.shards.set(1, { names: ['n1', 'n3', 'n5'], status: null })
  check('workerIdFor round-robin n0/n2/n4 -> 0',
    c.workerIdFor('n0') === 0 && c.workerIdFor('n2') === 0 && c.workerIdFor('n4') === 0)
  check('workerIdFor round-robin n1/n3/n5 -> 1',
    c.workerIdFor('n1') === 1 && c.workerIdFor('n3') === 1 && c.workerIdFor('n5') === 1)
  check('workerIdFor unknown name -> null', c.workerIdFor('nope') === null)
}

async function main () {
  await phase1()
  await phase1b()
  await phase1c()
  await phase1d()
  phase2()
  phase3()

  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(failed.length ? `FANOUT TEST FAILED (${failed.length})` : `FANOUT TEST PASSED (${results.length} checks)`)
  process.exit(failed.length ? 1 : 0)
}

main().catch(err => {
  console.error('FANOUT TEST THREW:', err)
  process.exit(1)
})
