// stack-supervisor.mjs — ONE process that keeps the whole bot-farm stack alive.
//
// Failure this exists for: a reboot (or crash) killed guard, sweep and the
// farm simultaneously and nothing brought them back — the swarm stayed down
// for hours until a human noticed. This supervisor is registered as a logon
// task (schtasks /TN BotFarmStack), spawns the three daemons as its children,
// restarts any that die (capped backoff, like watchdog.mjs), and rotates every
// log file before it can eat the disk.
//
//   guard   aternos-guard.mjs  keeps the Aternos server from hibernating
//                               (and boots it itself when it reads Offline)
//   sweep   sweep-loop.mjs     proxy supply pipeline (persistent pool state)
//   farm    watchdog.mjs -> src/index.js   the bots (watchdog already
//                               relaunches the farm; we relaunch the watchdog)
//
// Children log into two kinds of files:
//   - ownLogs: the child itself appendFileSync()s (opens per line, so the
//     supervisor can rename the file out from under it and the next line
//     lands in the fresh file)
//   - pipeLogs: written by the supervisor through its own file handle
//     (watchdog farms everything through inherited stdio); the supervisor
//     closes, renames and reopens the handle to rotate.
//
// Status: GET http://127.0.0.1:8767/ returns the child table. Binding that
// port is also the single-instance lock — a second supervisor exits at once,
// so a logon task racing a manual start can never produce two swarms.
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
// Env overrides exist for the offline test suite (test-supervisor.js): the
// production values below are what a logon boot needs.
const STATUS_PORT = Number(process.env.SUP_PORT) || 8767
const CHECK_MS = Number(process.env.SUP_CHECK_MS) || 15000
const LOG_CAP = Number(process.env.SUP_LOG_CAP) || 8 * 1024 * 1024 // 8MB
const BOOT_DELAY_MS = Number(process.env.SUP_BOOT_MS) || 20000 // let networking settle
const SELF_LOG = path.join(ROOT, 'stack-supervisor.log')

const CHILDREN = [
  {
    name: 'guard',
    script: 'aternos-guard.mjs',
    ownLogs: ['aternos-guard.log'],
    pipeLogs: { out: 'guard.out', err: 'guard.err' }
  },
  {
    name: 'sweep',
    script: 'sweep-loop.mjs',
    ownLogs: ['sweep-loop.log'],
    pipeLogs: { out: 'sweep.out', err: 'sweep.err' }
  },
  // watchdog relaunches src/index.js itself; we only owe it a living parent.
  // Everything it prints (farm.log) flows through our pipes -> we own rotation.
  {
    name: 'farm',
    script: 'watchdog.mjs',
    ownLogs: [],
    pipeLogs: { out: 'farm.log', err: 'farm-err.log' }
  }
]

function selfLog (msg) {
  const line = `[sup ${new Date().toISOString().slice(11, 19)}] ${msg}`
  console.log(line)
  try { fs.appendFileSync(SELF_LOG, line + '\n') } catch (_) {}
}

// ---- log rotation -----------------------------------------------------------
function rotate (file) {
  try {
    if (fs.statSync(file).size <= LOG_CAP) return false
    const aged = file + '.1.log'
    try { fs.rmSync(aged, { force: true }) } catch (_) {}
    fs.renameSync(file, aged)
    selfLog(`rotated ${path.basename(file)} -> ${path.basename(aged)}`)
    return true
  } catch (_) {
    return false // never let a rotation hiccup kill the supervisor
  }
}

// A write end the supervisor owns: holds its handle, rotates by close+rename
// +reopen so the offset never leaves a zero-hole in the fresh file.
class Sink {
  constructor (file) {
    this.file = file
    this.fd = fs.openSync(file, 'a')
  }

  write (chunk) {
    try { fs.writeSync(this.fd, Buffer.from(chunk, 'latin1')) } catch (_) {}
  }

  rotate () {
    if (!rotate(this.file)) return
    try { fs.closeSync(this.fd) } catch (_) {}
    this.fd = fs.openSync(this.file, 'a')
  }
}

// ---- child lifecycle --------------------------------------------------------
const state = CHILDREN.map(spec => ({
  spec,
  child: null,
  startedAt: 0,
  exits: 0,
  restarts: 0,
  sinks: {} // per-child pipe sinks, kept across restarts (rotation owns them)
}))

function start (st) {
  const { spec } = st
  const file = name => path.join(ROOT, name)
  for (const n of spec.pipeLogs.out ? [spec.pipeLogs.out, spec.pipeLogs.err] : []) {
    if (!st.sinks[n]) st.sinks[n] = new Sink(file(n))
  }
  selfLog(`starting ${spec.name}: node ${spec.script}`)
  const child = spawn(process.execPath, [path.join(ROOT, spec.script)], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', d => st.sinks[spec.pipeLogs.out].write(d))
  child.stderr.on('data', d => st.sinks[spec.pipeLogs.err].write(d))
  child.on('error', err => selfLog(`${spec.name} spawn error: ${err.message}`))
  child.on('exit', (code, sig) => {
    // exit AND error can fire for one death; only the first pass restarts.
    if (st.child !== child) return
    st.child = null
    if (Date.now() - st.startedAt > 60000) st.exits = 0 // healthy stretch resets
    st.exits++
    st.restarts++
    const wait = Math.min(30000, 2000 * st.exits)
    selfLog(`${spec.name} died (code ${code}, sig ${sig}) - restart in ${wait}ms`)
    setTimeout(() => start(st), wait)
  })
  st.child = child
  st.startedAt = Date.now()
}

function killTree (pid) {
  // taskkill /T takes the whole spawn chain (watchdog -> farm, sweep -> e2e),
  // which plain child.kill would leave orphaned holding ports 8765/8767.
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
  } catch (_) {
    try { process.kill(pid) } catch (_) {}
  }
}

// ---- single instance + status endpoint --------------------------------------
const server = net.createServer(sock => {
  let head = ''
  sock.on('data', d => {
    head += d.toString('latin1')
    const nl = head.indexOf('\r\n')
    const line = nl === -1 ? head : head.slice(0, nl)
    const [method, url] = line.split(' ')
    // Controlled stop: Windows child.kill() is TerminateProcess (exit hooks
    // never run -> children orphaned holding :8765/:8767). POST /shutdown
    // exits through process.exit so the exit hook takes the tree down.
    if (method === 'POST' && url === '/shutdown') {
      sock.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
      selfLog('shutdown requested via status port')
      setTimeout(() => process.exit(0), 100)
      return
    }
    const payload = JSON.stringify({
      supervisor: process.pid,
      uptimeSec: Math.round(process.uptime()),
      children: state.map(st => ({
        name: st.spec.name,
        pid: st.child && st.child.pid,
        alive: Boolean(st.child && st.child.exitCode === null),
        restarts: st.restarts,
        uptimeSec: st.child ? Math.round((Date.now() - st.startedAt) / 1000) : 0
      }))
    })
    sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`)
  })
  sock.on('error', () => {})
})

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.log(`[sup] another supervisor already owns port ${STATUS_PORT} - exiting`)
    process.exit(0)
  }
  console.error('[sup] status port error:', err)
})

// ---- main -------------------------------------------------------------------
process.on('exit', () => {
  // Graceful-or-not, take the children with us: orphaned daemons would race
  // the next supervisor start over ports 8765/8767.
  for (const st of state) if (st.child) killTree(st.child.pid)
})

server.listen(STATUS_PORT, '127.0.0.1', () => {
  selfLog(`stack supervisor up (pid ${process.pid}), status on :${STATUS_PORT}`)
  setTimeout(() => {
    for (const st of state) start(st)
    setInterval(tick, CHECK_MS)
  }, BOOT_DELAY_MS)
})

let lastHeartbeat = 0
function tick () {
  const now = Date.now()
  for (const st of state) {
    for (const f of st.spec.ownLogs) rotate(path.join(ROOT, f))
    for (const n of Object.keys(st.sinks)) st.sinks[n].rotate()
  }
  probeFarm()
  if (now - lastHeartbeat > 300000) {
    lastHeartbeat = now
    const brief = state.map(st =>
      `${st.spec.name}=${st.child ? Math.round((now - st.startedAt) / 1000) + 's' : 'DOWN'}`).join(' ')
    selfLog(`alive ${brief}`)
  }
}

// Hung-farm detector: a process that is alive but wedged (event loop stuck,
// worker threads deadlocked, API never answering) would otherwise sit there
// looking healthy forever. The farm is the only child with an HTTP surface
// (/status on apiPort), so it is the only one we can probe; a restart storm
// is prevented by requiring MANY consecutive failures — the farm needs a few
// seconds to bind its API after boot, and 8 x 15s = 2 minutes of grace.
// SUP_FARM_API exists for test-supervisor.mjs (which points it elsewhere).
const FARM_API = process.env.SUP_FARM_API || 'http://127.0.0.1:8765/status'
let farmFails = 0
let farmProbing = false

async function probeFarm (now) {
  const farm = state.find(st => st.spec.name === 'farm')
  if (!farm || !farm.child || farmProbing) return
  farmProbing = true
  try {
    const res = await fetch(FARM_API, { signal: AbortSignal.timeout(5000) })
    if (res.ok) { farmFails = 0; return }
    farmFails++
  } catch (_) {
    farmFails++
  } finally {
    farmProbing = false
  }
  if (farmFails === 8) {
    selfLog(`farm hung: ${FARM_API} dead for ~2min with pid ${farm.child.pid} alive - killing tree`)
    killTree(farm.child.pid) // watchdog 'exit' hook in supervisor restarts it
    farmFails = 0
  }
}
