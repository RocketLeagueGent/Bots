// watchdog.mjs - keeps the v0 bot-farm (src/index.js) alive no matter what.
// Same supervisor pattern as mindcraft-farm/watchdog.mjs: respawn on any
// exit with a short capped backoff, forever.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENTRY = process.argv[2] || 'src/index.js'
let exits = 0

function boot () {
  console.log(`[watchdog] booting ${ENTRY} (relaunch #${exits})`)
  const startedAt = Date.now()
  const child = spawn(process.execPath, [ENTRY], {
    cwd: HERE,
    stdio: ['ignore', 'inherit', 'inherit']
  })
  // exit AND error can both fire for one child; without a single-fire guard a
  // spawn hiccup would boot a SECOND farm alongside the first (two swarms
  // fighting over one roster and one API port).
  let settled = false
  const died = (why) => {
    if (settled) return
    settled = true
    // A child that lived a healthy stretch resets the backoff, so weeks of
    // uptime don't leave every future restart stuck at the 30s cap (exits
    // used to accumulate forever — ~15 lifetime exits pinned it at max).
    if (Date.now() - startedAt > 60000) exits = 0
    exits++
    const wait = Math.min(30000, 2000 * exits)
    console.log(`[watchdog] farm ${why} - relaunching in ${wait}ms`)
    setTimeout(boot, wait)
  }
  child.on('exit', (code, sig) => died(`exited (code ${code}, sig ${sig})`))
  child.on('error', err => {
    console.error('[watchdog] spawn error:', err)
    died('failed to spawn')
  })
}

boot()
