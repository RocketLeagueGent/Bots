// Temporary smoke test - verifies farm + API wiring without a real server.
const config = require('./config.json')
config.botCount = 2
config.joinDelayMs = 50
config.reconnect.enabled = false
config.apiPort = 18765

const { Farm } = require('./src/manager')
const { startApi } = require('./src/api')

const farm = new Farm(config, { info: () => {}, warn: () => {}, error: console.error })
startApi(farm, config)
farm.start()

setTimeout(async () => {
  try {
    const s = await (await fetch('http://127.0.0.1:18765/status')).json()
    console.log('GET /status      ->', JSON.stringify({ wanted: s.wanted, online: s.online, order: s.order }))

    const a = await (await fetch('http://127.0.0.1:18765/attack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'Steve' })
    })).json()
    console.log('POST /attack     ->', JSON.stringify(a))

    const g = await (await fetch('http://127.0.0.1:18765/goto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 10, y: 64, z: -3 })
    })).json()
    console.log('POST /goto       ->', JSON.stringify(g))

    const st = await (await fetch('http://127.0.0.1:18765/stop', { method: 'POST' })).json()
    console.log('POST /stop       ->', JSON.stringify(st))

    const bad = await fetch('http://127.0.0.1:18765/attack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })
    console.log('POST /attack {}  ->', bad.status, '(expected 400)')

    const names = farm.names()
    console.log('names            ->', names[0], '..', names[names.length - 1], `(${names.length})`)
    console.log('SMOKE TEST PASSED')
  } catch (err) {
    console.error('SMOKE TEST FAILED:', err)
    process.exitCode = 1
  } finally {
    farm.running = false
    farm.disconnectAll()
    setTimeout(() => process.exit(process.exitCode || 0), 600)
  }
}, 2500)
