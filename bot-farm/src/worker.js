'use strict'

// ---------------------------------------------------------------------------
// Worker thread: owns one SHARD of the swarm (a slice of the bot names) and
// runs it entirely on its own CPU core. The main thread only coordinates:
// fan-out orders, merge status, and answer the leader exactly once.
//
// Splitting the bots across worker threads is what makes 100 bots cheap:
// every bot simulates physics at 20 ticks/sec, and in a single process all of
// that fought over ONE core (the "1 bar of lag" / slow joins). Now each core
// only runs its own slice.
// ---------------------------------------------------------------------------

const { parentPort, workerData } = require('worker_threads')
const { Farm } = require('./manager')
const { installCrashGuards } = require('./guard')

const { names, config, workerId, authFile } = workerData

// Logs are BATCHED: reconnect storms and [tick] bursts used to post one IPC
// message per line (each handled by a synchronous console.log on the main
// thread), which is exactly when the coordinator can least afford to block.
// `error` flushes immediately so a fatal diagnostic still reaches the main
// thread before this worker thread dies.
let logBuf = []
let logFlushAt = 0
function flushLogs () {
  if (logFlushAt) { clearTimeout(logFlushAt); logFlushAt = 0 }
  if (!logBuf.length) return
  const lines = logBuf
  logBuf = []
  parentPort.postMessage({ type: 'logs', workerId, lines })
}
function postLog (level, msg) {
  logBuf.push({ level, msg })
  if (level === 'error' || logBuf.length >= 100) return flushLogs()
  if (!logFlushAt) {
    logFlushAt = setTimeout(flushLogs, 100)
    if (logFlushAt.unref) logFlushAt.unref()
  }
}
const log = {
  info: msg => postLog('info', msg),
  warn: msg => postLog('warn', msg),
  error: msg => postLog('error', msg)
}

// Crash containment inside the worker thread too: a rejected promise in one
// shard's bots must not take the thread (and its slice of the swarm) down.
// If the thread does die, the coordinator respawns it (see onWorkerExit).
installCrashGuards(`worker-${workerId}`, log)

const farm = new Farm(config, log, {
  names,
  workerId,
  authFile,
  // Leader "!commands" travel up to the coordinator instead of being handled
  // here, so all shards get one consistent order and only one bot replies.
  // The speaker's name rides along so the coordinator can enforce the
  // whitelist (and know who is allowed to change it).
  onLeaderCommand: (message, username) => parentPort.postMessage({ type: 'leader-command', message, username, workerId }),
  // The server refused a player because it's full: tell the coordinator to
  // stop growing the roster.
  onCapacity: (name, reason) => parentPort.postMessage({ type: 'capacity', workerId, name, reason })
})

// Status is pushed up on a slow, fixed cadence (cheap: no per-tick chatter).
// The players roster is the expensive half (playersSeen walks every visible
// player for every bot), so it rides along only on the first push and every
// 3rd after; the coordinator retains the last roster, so /players never gaps
// (the dashboard polls it every 5s anyway).
let statusTick = 0
const statusTimer = setInterval(() => {
  statusTick++
  const withPlayers = statusTick === 1 || statusTick % 3 === 1
  parentPort.postMessage({ type: 'status', workerId, status: farm.status(withPlayers) })
}, Math.max(1000, config.statusIntervalMs || 2000))
if (statusTimer.unref) statusTimer.unref()

parentPort.on('message', msg => {
  switch (msg.type) {
    case 'order':        // { order: {...} | null, protectees: [...], trusted: [...] }
      if (Array.isArray(msg.protectees)) farm.protectees = msg.protectees
      if (Array.isArray(msg.trusted)) farm.trusted = msg.trusted
      farm.broadcast(msg.order || null)
      break
    case 'trust':        // whitelist changed: re-sync who is off-limits
      if (Array.isArray(msg.trusted)) farm.trusted = msg.trusted
      break
    case 'aggro':        // !aggression toggle: flip idle rampage live
      farm.aggroOverride = msg.aggroOverride || null
      break
    case 'ai':           // leader's !ai line: this shard answers with ONE bot
      farm.ai(msg.prompt, msg.who)
      break
    case 'brain':        // !brain / dashboard toggle: flip the hive brain live
      farm.brainToggle(msg.enabled)
      break
    case 'say':          // exactly one shard is asked to speak per reply
      farm.say(msg.message)
      break
    case 'sayFrom':      // speak AS a specific named bot
      farm.sayFrom(msg.name, msg.message)
      break
    case 'sayAll': {       // staggered broadcast from every bot on this shard
      const n = farm.sayAll(msg.message, msg.opts)
      // Report the REAL count back so the API can total it across shards
      // instead of guessing.
      if (msg.key) parentPort.postMessage({ type: 'fanoutResult', workerId, key: msg.key, count: n })
      break
    }
    case 'command':      // run a /server command as one named bot
      parentPort.postMessage({ type: 'commandResult', workerId, key: msg.key, result: farm.commandFrom(msg.name, msg.command) })
      break
    case 'commandAll': {   // run a /server command from every bot on this shard
      const n = farm.commandAll(msg.command, msg.opts)
      if (msg.key) parentPort.postMessage({ type: 'fanoutResult', workerId, key: msg.key, count: n })
      break
    }
    case 'grow':         // coordinator discovered the server has spare slots
      farm.grow(msg.names || [], msg.staggerMs || 4000)
      break
    case 'drop':         // we overshot: pull a few bots back out
      for (const n of (msg.names || [])) farm.drop(n)
      break
    case 'shutdown':
      flushLogs() // don't drop the last window of lines on the floor
      try { clearInterval(statusTimer) } catch (_) {}
      farm.disconnectAll()
      farm.proxyPool.close().catch(() => {})
      setTimeout(() => process.exit(0), 400)
      break
  }
})

// Stagger shard start-up: with N workers all firing their first join at t=0
// the server sees an N-connection burst and throttles it ("Connection
// throttled!"). Spreading shard starts keeps Aternos happy while the whole
// swarm still fills in parallel.
const startDelay = (workerId * 4000) + Math.floor(Math.random() * 2000)
setTimeout(() => farm.start(), startDelay)
parentPort.postMessage({ type: 'ready', workerId, count: names.length })