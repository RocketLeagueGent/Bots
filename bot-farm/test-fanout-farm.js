// Verifies the WORKER side of the fan-out: Farm.sayAll / Farm.commandAll must
// reach EVERY online bot, not just the first one.
//
// Calls the real prototype methods against a stub `this`, so we test the
// actual shipped logic without needing a server or a mineflayer instance.
const { Farm } = require('./src/manager')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`)
}

// Build a fake Farm-shaped `this` with n bots; each records the chats it sent.
function fakeFarm (n, { withEntity = true } = {}) {
  const said = []
  const bots = new Map()
  for (let i = 0; i < n; i++) {
    const name = 'bot' + i
    bots.set(name, {
      username: name,
      entity: withEntity ? { position: {} } : null,
      chat (t) { said.push({ name, text: t }) },
      _farm: { name }
    })
  }
  return { farm: { bots, log: { info: () => {}, warn: () => {}, error: () => {} } }, said }
}

// --- 1. sayAll reaches every ONLINE bot -------------------------------------
{
  const { farm, said } = fakeFarm(8)
  const n = Farm.prototype.sayAll.call(farm, 'hello everyone', { staggerMs: 0 })
  check('sayAll returns the number of bots it scheduled', n === 8, n)
  // setTimeout(...,0) still defers to the next tick.
  setTimeout(() => {
    check('sayAll actually made all 8 bots speak', said.length === 8, said)
    check('every message is the same text', said.every(s => s.text === 'hello everyone'), said)
    check('speakers are DISTINCT bots (no repeats, no single bot)', new Set(said.map(s => s.name)).size === 8, said)
    phase2()
  }, 30)
}

function phase2 () {
  // --- 2. offline bots (no entity) are skipped, not crashed on --------------
  {
    const { farm, said } = fakeFarm(5)
    // Make 3 of them "not spawned yet".
    let i = 0
    for (const b of farm.bots.values()) { if (i++ % 2 === 0) b.entity = null }
    const n = Farm.prototype.sayAll.call(farm, 'only online', { staggerMs: 0 })
    setTimeout(() => {
      check('sayAll skips bots with no entity', n === 2 && said.length === 2, { n, said })
      check('it is not always the SAME single bot speaking', new Set(said.map(s => s.name)).size > 1, said)
      phase3()
    }, 30)
  }
}

function phase3 () {
  // --- 3. the default cap is 20, and it is respected ------------------------
  {
    const { farm, said } = fakeFarm(30)
    const n = Farm.prototype.sayAll.call(farm, 'capped', { staggerMs: 0 })
    setTimeout(() => {
      check('default cap limits a 30-bot farm to 20', n === 20 && said.length === 20, { n, got: said.length })
      phase4()
    }, 30)
  }
}

function phase4 () {
  // --- 4. commandAll prefixes "/" and reaches everyone ----------------------
  {
    const { farm, said } = fakeFarm(6)
    const n = Farm.prototype.commandAll.call(farm, 'spawn', { staggerMs: 0 })
    setTimeout(() => {
      check('commandAll reaches every bot', n === 6 && said.length === 6, { n, said })
      check('command gets a leading slash added', said.every(s => s.text === '/spawn'), said)
      phase5()
    }, 30)
  }
}

function phase5 () {
  // --- 5. an empty message must NOT be broadcast ----------------------------
  {
    const { farm, said } = fakeFarm(4)
    const n = Farm.prototype.sayAll.call(farm, '   ', { staggerMs: 0 })
    setTimeout(() => {
      check('blank message is refused (0 sent)', n === 0 && said.length === 0, { n, said })
      const failed = results.filter(r => !r.ok)
      console.log('---')
      console.log(failed.length ? `FARM FANOUT FAILED (${failed.length})` : `FARM FANOUT PASSED (${results.length} checks)`)
      process.exit(failed.length ? 1 : 0)
    }, 30)
  }
}
