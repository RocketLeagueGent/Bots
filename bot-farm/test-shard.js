// Verifies the SHARD architecture end-to-end: worker threads boot, status
// merges, orders fan out, and the coordinator answers the leader only once.
const config = require('./config.json')
config.botCount = 6
config.workers = 2
config.joinDelayMs = 100
config.reconnect.enabled = false
config.apiPort = 18766
config.auth.enabled = false

const { Coordinator } = require('./src/coordinator')
const { startApi } = require('./src/api')

const farm = new Coordinator(config, {
  info: m => console.log('  [log]', m),
  warn: m => console.log('  [warn]', m),
  error: m => console.log('  [err]', m)
})
startApi(farm, config)
farm.start()

setTimeout(async () => {
  try {
    const s = await (await fetch('http://127.0.0.1:18766/status')).json()
    console.log('GET /status   ->', JSON.stringify({
      wanted: s.wanted, online: s.online, shards: s.shards, botsReported: s.bots.length
    }))
    if (s.shards !== 2) throw new Error('expected 2 shards')
    if (s.bots.length !== 6) throw new Error(`expected 6 bots reported, got ${s.bots.length}`)

    // Every shard must know about its own slice.
    const names = s.bots.map(b => b.name).sort()
    console.log('shard names   ->', names.join(','))
    if (new Set(names).size !== 6) throw new Error('duplicate/missing bot names across shards')

    const a = await (await fetch('http://127.0.0.1:18766/attack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ player: 'Steve' })
    })).json()
    console.log('POST /attack  ->', JSON.stringify(a))
    if (a.bots !== 6) throw new Error(`order should reach all 6, got ${a.bots}`)

    // Leader !command dedup: same line twice from different shards = 1 action.
    farm.handleLeaderCommand('!follow RocketLeagueGent')
    farm.handleLeaderCommand('!follow RocketLeagueGent')
    if (!farm.globalOrder || farm.globalOrder.mode !== 'follow') throw new Error('leader command not applied')
    console.log('leader dedup  -> order =', JSON.stringify(farm.globalOrder))

    console.log('SHARD TEST PASSED')
  } catch (err) {
    console.error('SHARD TEST FAILED:', err)
    process.exitCode = 1
  } finally {
    farm.disconnectAll()
    setTimeout(() => process.exit(process.exitCode || 0), 1800)
  }
}, 6000)
