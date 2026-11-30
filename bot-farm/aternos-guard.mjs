// aternos-guard.mjs — keeps the Aternos server alive for the farm.
//
// Aternos auto-stops a server ~5 minutes after the last player leaves, which
// would strand the farm (bots can't join an offline server). This loop polls
// the panel via the saved session cookie and:
//   1. clicks the panel's "+1 minute" keep-awake button (via the same AJAX
//      endpoint the panel uses) while the server is online, empty, and the
//      stop countdown is under 60s — this bridges short empty windows
//      (boot -> first bots joining, or every bot dropping at once);
//   2. re-starts the server whenever it reads status=0 (Offline).
// Panel status codes: 0 offline, 1 online, 2 starting, 3 stopping,
// 5 saving, 6 loading, 10 queue/confirm.
// Runs forever; logs to aternos-guard.log.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const LOG = path.join(ROOT, 'aternos-guard.log')
const SERVER_ID = process.env.ATERNOS_SERVER_ID || 'CEDnm49tlmQtcNOl'
const POLL_MS = 90000
// Keep-awake: while the server is online and empty we poll fast so the
// sub-60s "+1" window can't slip past us (Aternos only allows the request
// below 60s). When the window opens we SPAM the endpoint in a rapid burst —
// each accepted press adds ~60s, so burst-pressing stacks as much time as
// the server will take. The burst stops at the first rejection.
const EMPTY_POLL_MS = 10000
const EXTEND_BELOW_S = 60
const EXTEND_BURST = 10 // max presses per window
const EXTEND_BURST_GAP_MS = 400 // gap between presses inside a burst
// Safety valve: never keep an empty server alive forever with extensions
// (also keeps us on the right side of Aternos' rules). Reset whenever the
// server has players again or leaves the online+empty state. Each accepted
// press buys ~60s, so 120 presses ≈ 2h of keep-awake before we let Aternos
// stop (and the guard restart) the empty server.
const MAX_CONSECUTIVE_EXTENDS = 120
const AJAX_TOKEN = process.env.ATERNOS_AJAX_TOKEN || '' // static panel token; set ATERNOS_AJAX_TOKEN in your environment, never commit it

function log (msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`
  console.log(line)
  try { fs.appendFileSync(LOG, line + '\n') } catch (_) {}
}

function panelStatus () {
  const session = fs.readFileSync(path.join(process.env.TEMP, 'aternos_ATERNOS_SESSION.txt'), 'utf8').trim()
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  const hdr = `Cookie: ATERNOS_SESSION=${session}; ATERNOS_SERVER=${SERVER_ID}; ATERNOS_LANGUAGE=en; ATERNOS_STYLE=dark`
  const args = ['-s', '-L', '--max-time', '25', '--compressed', '-A', ua, '-H', hdr, 'https://aternos.org/server/']
  // The panel answers slowly sometimes; a single failed poll must not skip a
  // whole cycle (a skipped cycle right after Aternos auto-stops the server
  // means ~90s+ of downtime for the swarm). Retry like aternos-boot does.
  let lastErr = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const out = execFileSync('curl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).toString('utf8')
      const m = out.match(/var\s+lastStatus\s*=\s*(\{[\s\S]*?\})\s*;/)
      if (!m) throw new Error('no lastStatus in panel response (got ' + out.length + ' bytes)')
      return JSON.parse(m[1])
    } catch (e) {
      lastErr = e
      const code = e && e.status !== undefined ? 'exit=' + e.status : 'killed'
      log(`panel fetch failed (attempt ${attempt}/3 ${code}): ${(e.message || '').slice(0, 100)}`)
      if (attempt < 3) {
        const sab = new Int32Array(new SharedArrayBuffer(4))
        Atomics.wait(sab, 0, 0, 4000) // sync 4s backoff
      }
    }
  }
  throw lastErr
}

const STATUS = { 0: 'Offline', 1: 'Online', 2: 'Starting', 3: 'Stopping', 5: 'Saving', 6: 'Loading', 10: 'Queue' }

// Click the panel's "+1 minute" button programmatically: GET
// /ajax/server/extend-end?TOKEN=<static AJAX_TOKEN>&SEC=<key>:<value>&SERVER=<id>
// with same-origin cookies, where key and value are 16 random [A-Za-z0-9]
// chars and the SEC pair is also sent as the cookie ATERNOS_SEC_<key>=<value>.
// Aternos rejects the call with "This is currently not possible." unless the
// stop countdown is under 60s. Returns {success, error, data} or null.
function extendSession () {
  const session = fs.readFileSync(path.join(process.env.TEMP, 'aternos_ATERNOS_SESSION.txt'), 'utf8').trim()
  const rand = () => {
    const cs = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    let s = ''
    while (s.length < 16) s += cs[crypto.randomInt(cs.length)]
    return s
  }
  const key = rand()
  const value = rand()
  const url = `https://aternos.org/ajax/server/extend-end?TOKEN=${AJAX_TOKEN}&SEC=${key}:${value}&SERVER=${SERVER_ID}`
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  const args = ['-s', '-i', '--max-time', '25', '--compressed', '-A', ua,
    '-H', `Cookie: ATERNOS_SESSION=${session}; ATERNOS_SERVER=${SERVER_ID}; ATERNOS_LANGUAGE=en; ATERNOS_STYLE=dark; ATERNOS_SEC_${key}=${value}`,
    '-H', 'Referer: https://aternos.org/server/',
    '-H', 'Accept: application/json, text/javascript, */*; q=0.01',
    '-H', 'X-Requested-With: XMLHttpRequest',
    '-H', 'Sec-Fetch-Site: same-origin',
    '-H', 'Sec-Fetch-Mode: cors',
    '-H', 'Sec-Fetch-Dest: empty',
    url]
  const out = execFileSync('curl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).toString('utf8')
  const body = out.slice(out.indexOf('\r\n\r\n') + 4).trim()
  const m = body.match(/\{[\s\S]*\}/)
  if (!m) throw new Error('non-JSON extend response: ' + body.slice(0, 80))
  return JSON.parse(m[0])
}

let consecutiveExtends = 0

log(`guard started for server ${SERVER_ID}`)
let nextDelay = POLL_MS
for (;;) {
  try {
    const info = panelStatus()
    if (info.status === 0) {
      log(`server OFFLINE -> starting via boot script`)
      consecutiveExtends = 0
      execFileSync('node', [path.join(ROOT, 'aternos-boot.mjs')],
        { stdio: ['ignore', 'inherit', 'inherit'], timeout: 60 * 60 * 1000, cwd: ROOT,
          env: { ...process.env, ATERNOS_SERVER_ID: SERVER_ID } })
      log('boot script finished')
      nextDelay = POLL_MS
    } else {
      const cd = typeof info.countdown === 'number' ? ` countdown=${info.countdown}s` : ''
      log(`status=${info.status} (${STATUS[info.status] || '?'}) players=${info.players}/${info.slots}${cd}`)
      const empty = info.status === 1 && info.players === 0
      if (empty && typeof info.countdown === 'number' && info.countdown < EXTEND_BELOW_S) {
        if (consecutiveExtends >= MAX_CONSECUTIVE_EXTENDS) {
          if (consecutiveExtends === MAX_CONSECUTIVE_EXTENDS) {
            log(`keep-awake cap reached (${MAX_CONSECUTIVE_EXTENDS} extends) — letting Aternos stop the empty server; guard will restart it`)
            consecutiveExtends++
          }
        } else {
          // Burst-spam the +1 button: press repeatedly until Aternos rejects
          // (it rejects once the countdown is back at/above 60s, or on the
          // first press of a window it deems invalid). Each success adds ~60s.
          let fired = 0
          for (let i = 0; i < EXTEND_BURST; i++) {
            try {
              const r = extendSession()
              fired++
              if (r && r.success) {
                consecutiveExtends++
                log(`keep-awake +1 OK (press ${fired}/${EXTEND_BURST}, extend #${consecutiveExtends}, server says countdown ~${r.data}s)`)
              } else {
                log(`keep-awake burst stop after ${fired} press(es): ${r && r.error ? r.error : JSON.stringify(r)}`)
                break
              }
            } catch (e) {
              log(`keep-awake failed after ${fired} press(es): ${(e.message || '').slice(0, 120)}`)
              break
            }
            if (fired < EXTEND_BURST) await new Promise(r => setTimeout(r, EXTEND_BURST_GAP_MS))
          }
        }
      }
      // Poll faster while the server is empty so the sub-60s window can't be
      // missed; resume the slow poll as soon as someone is on the server.
      nextDelay = empty ? EMPTY_POLL_MS : POLL_MS
      if (!empty) consecutiveExtends = 0
    }
  } catch (e) {
    log(`check error (will retry): ${(e.message || '').slice(0, 120)}`)
    nextDelay = EMPTY_POLL_MS
  }
  await new Promise(r => setTimeout(r, nextDelay))
}
