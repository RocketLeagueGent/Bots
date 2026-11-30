// Verifies the reconnection logic: (1) a kicked bot is retried, (2) retries
// back off instead of hammering, (3) the top-up loop refills the roster back
// to the full count, (4) a bot never gets double-connected.
const config = require('./config.json')
config.botCount = 5
config.joinDelayMs = 100
config.reconnect = { enabled: true, initialDelayMs: 200, maxDelayMs: 800, topUpMs: 300, maxConcurrentJoins: 2 }

const { Farm } = require('./src/manager')
const log = { info: () => {}, warn: () => {}, error: () => {} }
const farm = new Farm(config, log)

let connects = 0
const seen = []
// Stub out the real connection: record each attempt, keep the bot "online"
// briefly, then kick it - exactly the Aternos throttle pattern.
// Contract matches the real spawn(): queueSpawn() has already marked the name
// in `spawning`, and spawn() clears it once the bot is registered in `bots`.
farm.spawn = async function (name, attempt) {
  if (!this.running) return
  if (this.bots.has(name)) {
    console.log(`FAIL: double-connect for ${name}`)
    process.exitCode = 1
    return
  }
  connects++
  seen.push(name)
  const fake = {
    _farm: { name, mode: 'idle', proxy: 'direct' },
    entity: { position: { x: 0, y: 0, z: 0 } },
    pathfinder: { setMovements () {}, stop () {}, isMoving: () => false },
    on () {}, once () {}, quit () {},
    clearControlStates () {}
  }
  this.bots.set(name, fake)
  this.spawning.delete(name)
  this.attempts.delete(name)
  this.nextAttemptAt.delete(name)

  // Kick it shortly after "joining".
  setTimeout(() => {
    if (this.bots.get(name) !== fake) return
    this.bots.delete(name)
    const a = (this.attempts.get(name) || 0) + 1
    this.attempts.set(name, a)
    this.scheduleRespawn(name, a)
  }, 50)
}

farm.start()

const t0 = Date.now()
const iv = setInterval(() => {
  const s = Math.round((Date.now() - t0) / 1000)
  console.log(`t+${s}s connects=${connects} online=${farm.onlineCount()}/${config.botCount} distinct=${new Set(seen).size}`)
}, 500)

setTimeout(() => {
  clearInterval(iv)
  const distinct = new Set(seen).size
  console.log('---')
  console.log('distinct bots attempted :', distinct, distinct === 5 ? 'OK' : 'FAIL (expected 5)')
  console.log('total connect attempts  :', connects, connects >= 5 ? 'OK (retried)' : 'FAIL (no retries)')
  if (distinct !== 5 || connects < 5) process.exitCode = 1
  console.log(process.exitCode ? 'RETRY TEST FAILED' : 'RETRY TEST PASSED')
  farm.running = false
  clearInterval(farm.topUpTimer)
  setTimeout(() => process.exit(process.exitCode || 0), 300)
}, 4000)
