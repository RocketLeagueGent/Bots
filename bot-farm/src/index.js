'use strict'

const config = require('../config.json')
const { Coordinator } = require('./coordinator')
const { startApi } = require('./api')
const { installCrashGuards } = require('./guard')

// One stray rejected promise anywhere must not kill 250 live sockets; an
// uncaught exception is still fatal but at least prints its stack first.
// Installed here (entry point) and in worker.js, never in the Farm
// constructor — see guard.js.
installCrashGuards('farm', console)

// Main thread = HTTP API + dashboard + worker pool. Each worker thread owns a
// slice of the swarm on its own CPU core (see coordinator.js / worker.js).
const farm = new Coordinator(config, console)

startApi(farm, config)

// start() is async: it resolves the server's DNS SRV record first (Aternos
// rotates its port every restart) before spawning the workers.
farm.start().catch(err => {
  console.error('[farm] failed to start:', err.message || err)
})

console.log('--- bot farm (sharded) ---')
console.log(`Control:  Fabric mod, chat prefix "${config.chatCommandPrefix}" from ${config.leader}, or:`)
console.log(`  curl -X POST http://127.0.0.1:${config.apiPort}/attack -H "Content-Type: application/json" -d "{\"player\":\"Steve\"}"`)
console.log(`  curl http://127.0.0.1:${config.apiPort}/status`)
console.log('Press Ctrl+C to stop all bots.')

let shuttingDown = false
process.on('SIGINT', () => {
  if (shuttingDown) process.exit(1)
  shuttingDown = true
  console.log('\n[farm] shutting down, disconnecting bots...')
  farm.disconnectAll()
  setTimeout(() => process.exit(0), 1500)
})
