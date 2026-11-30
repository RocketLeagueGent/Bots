// test-supervisor.js — offline suite for stack-supervisor.mjs.
//
// Builds a sandbox dir containing the real supervisor next to FAKE
// guard/sweep/watchdog scripts, then proves: all three start, a killed child
// is restarted, oversized logs rotate, the status endpoint answers, and the
// port lock stops a second supervisor. No network, no real daemons.
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PORT = 18767
const checks = []
const check = (name, ok, extra) => {
  checks.push({ name, ok, extra })
  console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${name}${extra ? '  ' + JSON.stringify(extra) : ''}`)
}

// ---- sandbox ----------------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-test-'))
fs.copyFileSync(path.join(HERE, 'stack-supervisor.mjs'), path.join(dir, 'stack-supervisor.mjs'))

// Fake daemons: each appends to its own log (ownLogs path) and prints to
// stdout (pipeLogs path). FAKE_EXIT_AFTER kills one on purpose so the
// restart path can be observed.
for (const name of ['aternos-guard.mjs', 'sweep-loop.mjs', 'watchdog.mjs']) {
  fs.writeFileSync(path.join(dir, name), `
import fs from 'node:fs'
const tag = ${JSON.stringify(name.replace('.mjs', ''))}
const line = tag + ' alive pid ' + process.pid + ' n=' + (process.env.FAKE_N || '0') + '\\n'
fs.appendFileSync(tag + '-self.log', line)
console.log('pipe:' + tag)
// keep the pipe flowing so the supervisor's rotation cap gets exercised
setInterval(() => console.log('pipe:' + tag + ' heartbeat ' + Date.now()), 200)
`)
}

const env = {
  ...process.env,
  SUP_PORT: String(PORT),
  SUP_BOOT_MS: '400',
  SUP_CHECK_MS: '300',
  SUP_LOG_CAP: '200', // tiny cap so rotation fires fast
  // The fakes serve no farm API, so point the hung-detector at the
  // supervisor's OWN status port (always 200) — the detector must stay quiet
  // here; step 8 proves it fires when the probe really dies.
  SUP_FARM_API: `http://127.0.0.1:${PORT}/`
}
const sup = spawn(process.execPath, ['stack-supervisor.mjs'], { cwd: dir, env, stdio: 'ignore' })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const alive = pid => {
  try { process.kill(pid, 0); return true } catch (_) { return false }
}

let failed = false
let sup2 = null
try {
  await sleep(2500)

  // 1. all three fakes came up — proven via their own-log pids (immune to
  //    whatever else runs on the machine, e.g. the LIVE farm stack)
  const fakePids = {}
  for (const tag of ['aternos-guard', 'sweep-loop', 'watchdog']) {
    for (let i = 0; i < 20; i++) {
      try {
        const m = /alive pid (\d+)/.exec(fs.readFileSync(path.join(dir, tag + '-self.log'), 'utf8'))
        if (m) { fakePids[tag] = Number(m[1]); break }
      } catch (_) {}
      await sleep(200)
    }
  }
  check('all 3 fake daemons came up (own-log pids)',
    Object.keys(fakePids).length === 3, { fakePids })

  // 2. both log channels filled: the child appends its own log (ownLogs) and
  //    the supervisor captures stdout (pipeLogs). The pipe file rotates fast
  //    at this cap, so accept either the current or the aged file.
  const selfLog = fs.readFileSync(path.join(dir, 'aternos-guard-self.log'), 'utf8')
  check('child own-log written (ownLogs path)', selfLog.includes('alive pid'))
  const pipeSeen = f => {
    for (const n of [f, f + '.1.log']) {
      try { if (fs.readFileSync(path.join(dir, n), 'utf8').includes('pipe:aternos-guard')) return true } catch (_) {}
    }
    return false
  }
  check('supervisor captured child stdout (pipeLogs path)', pipeSeen('guard.out'))
  const farmSeen = f => {
    for (const n of [f, f + '.1.log']) {
      try { if (fs.readFileSync(path.join(dir, n), 'utf8').includes('pipe:watchdog')) return true } catch (_) {}
    }
    return false
  }
  check('farm.log captured watchdog stdout', farmSeen('farm.log'))

  // 3. status endpoint answers with the child table
  const status = JSON.parse(execFileSync('curl.exe', ['-s', '--max-time', '5',
    `http://127.0.0.1:${PORT}/`], { encoding: 'utf8' }))
  check('status endpoint returns 3 alive children',
    status.children && status.children.length === 3 &&
    status.children.every(c => c.alive && c.pid),
    { children: status.children && status.children.map(c => `${c.name}:${c.alive ? 'up' : 'down'}`) })

  // 4. killing a child brings it back (restart counter moves)
  const victim = status.children.find(c => c.name === 'sweep')
  execFileSync('taskkill', ['/PID', String(victim.pid), '/T', '/F'], { stdio: 'ignore' })
  await sleep(3000)
  const after = JSON.parse(execFileSync('curl.exe', ['-s', '--max-time', '5',
    `http://127.0.0.1:${PORT}/`], { encoding: 'utf8' }))
  const sweep2 = after.children.find(c => c.name === 'sweep')
  check('killed child is restarted automatically',
    sweep2.alive && sweep2.pid !== victim.pid && sweep2.restarts >= 1,
    { oldPid: victim.pid, newPid: sweep2.pid, restarts: sweep2.restarts })

  // 5. log rotation: fakes append past the 200-byte cap; check files were aged
  for (let i = 0; i < 20 && !fs.existsSync(path.join(dir, 'guard.out.1.log')); i++) await sleep(300)
  check('oversized pipe log rotated to .1.log',
    fs.existsSync(path.join(dir, 'guard.out.1.log')))
  check('rotated log is a real archive (has content)',
    fs.statSync(path.join(dir, 'guard.out.1.log')).size > 0)

  // 6. second supervisor instance refuses to start (port lock)
  const second = spawn(process.execPath, ['stack-supervisor.mjs'], { cwd: dir, env, stdio: 'ignore' })
  const secondExit = await new Promise(resolve => {
    second.on('exit', code => resolve(code))
    setTimeout(() => resolve('timeout'), 5000)
  })
  check('second supervisor exits on port lock (no double swarm)', secondExit === 0,
    { secondExit })

  // 7. controlled shutdown takes the children with it (no orphans)
  //    (plain sup.kill() on Windows is TerminateProcess — exit hooks never
  //    run; the shutdown endpoint exits through the exit hook on purpose)
  //    Re-read pids first: step 4 restarted the sweep fake with a new pid.
  const lastPidOf = tag => {
    const m = [...fs.readFileSync(path.join(dir, tag + '-self.log'), 'utf8')
      .matchAll(/alive pid (\d+)/g)]
    return m.length ? Number(m[m.length - 1][1]) : null
  }
  const liveFakes = {
    'aternos-guard': lastPidOf('aternos-guard'),
    'sweep-loop': lastPidOf('sweep-loop'),
    watchdog: lastPidOf('watchdog')
  }
  execFileSync('curl.exe', ['-s', '--max-time', '5', '-X', 'POST',
    `http://127.0.0.1:${PORT}/shutdown`], { encoding: 'utf8' })
  await sleep(2500)
  const stillAlive = Object.entries(liveFakes).filter(([, pid]) => pid && alive(pid))
  check('supervisor exit kills children (no orphans holding ports)',
    stillAlive.length === 0, { survivors: stillAlive.map(([n]) => n) })

  // 8. hung-farm detector: supervisor restarts with the probe aimed at a DEAD
  //    port; the alive-but-wedged farm must be killed and restarted.
  const hungEnv = { ...env, SUP_FARM_API: 'http://127.0.0.1:9/' } // discard port, always refused
  sup2 = spawn(process.execPath, ['stack-supervisor.mjs'], { cwd: dir, env: hungEnv, stdio: 'ignore' })
  await sleep(2500) // boot delay 400ms + 8 failed probes x 300ms
  let hungOk = false
  let hungInfo = {}
  for (let i = 0; i < 20 && !hungOk; i++) {
    await sleep(500)
    try {
      const s3 = JSON.parse(execFileSync('curl.exe', ['-s', '--max-time', '5',
        `http://127.0.0.1:${PORT}/`], { encoding: 'utf8' }))
      const f = s3.children.find(c => c.name === 'farm')
      hungInfo = { restarts: f && f.restarts, alive: f && f.alive }
      hungOk = Boolean(f && f.restarts >= 1 && f.alive)
    } catch (_) {}
  }
  check('alive-but-hung farm is killed and restarted by the probe',
    hungOk, hungInfo)
  execFileSync('curl.exe', ['-s', '--max-time', '5', '-X', 'POST',
    `http://127.0.0.1:${PORT}/shutdown`], { encoding: 'utf8' })
  await sleep(1500)
} catch (e) {
  failed = true
  check('suite crashed', false, { err: (e && e.message || String(e)).slice(0, 160) })
} finally {
  try { execFileSync('taskkill', ['/PID', String(sup.pid), '/T', '/F'], { stdio: 'ignore' }) } catch (_) {}
  if (sup2) { try { execFileSync('taskkill', ['/PID', String(sup2.pid), '/T', '/F'], { stdio: 'ignore' }) } catch (_) {} }
  await sleep(500)
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch (_) {}
}

const bad = checks.filter(c => !c.ok)
console.log(`\nSUPERVISOR TEST ${bad.length === 0 ? 'PASSED' : 'FAILED'} (${checks.length - bad.length}/${checks.length})`)
process.exit(bad.length === 0 && !failed ? 0 : 1)
