// aternos-boot.mjs v2 — start the Aternos server via the panel ajax API.
// Transport = curl.exe (Node's fetch draws a 403 from the panel's bot check;
// curl with browser headers sails through). Session cookie comes from the
// local Firefox profile (extract-aternos-cookies.js).
//
// Flow:  GET /server/ -> var lastStatus + AJAX_TOKEN
//        status 0 (offline) -> GET /ajax/server/start?headstart=false&access-credits=false&SEC=..&TOKEN=..
//        confirm loop while status==10 (queue) -> /ajax/server/confirm?...
//        exit when status==1 (Online), printing the dial address.
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const LOG = path.join(ROOT, 'aternos-boot.log')
const TEMP = process.env.TEMP
const SESSION = fs.readFileSync(path.join(TEMP, 'aternos_ATERNOS_SESSION.txt'), 'utf8').trim()
let SERVER_ID = process.env.ATERNOS_SERVER_ID || ''
if (!SERVER_ID) {
  try { SERVER_ID = fs.readFileSync(path.join(TEMP, 'aternos_ATERNOS_SERVER.txt'), 'utf8').trim() } catch (_) {}
}

const STATUS = { 0: 'Offline', 1: 'Online', 2: 'Starting', 3: 'Stopping', 5: 'Saving', 6: 'Loading', 10: 'Queue/Preparing' }
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const BASE = 'https://aternos.org'
const HDR_FILE = path.join(TEMP, 'at_boot_hdr.txt')
const BODY_FILE = path.join(TEMP, 'at_boot_body.txt')

function log (line) {
  const l = `[${new Date().toISOString().slice(11, 19)}] ${line}`
  console.log(l)
  try { fs.appendFileSync(LOG, l + '\n') } catch (_) {}
}

let sec = null
function genSec () {
  const rnd = () => {
    const cs = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
    let s = ''; for (let i = 0; i < 11; i++) s += cs[Math.floor(Math.random() * cs.length)]
    return s + '00000'
  }
  sec = { key: rnd(), value: rnd() }
}

function curl (url, { ajax = false, follow = false } = {}) {
  const cookie = [
    'ATERNOS_SESSION=' + SESSION,
    SERVER_ID ? 'ATERNOS_SERVER=' + SERVER_ID : null,
    'ATERNOS_LANGUAGE=en',
    'ATERNOS_STYLE=dark',
    sec ? `ATERNOS_SEC_${sec.key}=${sec.value}` : null
  ].filter(Boolean).join('; ')
  const args = ['-s', '-D', HDR_FILE, '-o', BODY_FILE, '--max-time', '25', '-A', UA,
    '-H', 'Accept: ' + (ajax ? '*/*' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'),
    '-H', 'Accept-Language: en-US,en;q=0.9',
    '-H', 'Cookie: ' + cookie]
  if (ajax) args.push('-H', 'Referer: ' + BASE + '/server/', '-H', 'X-Requested-With: XMLHttpRequest')
  if (follow) args.push('-L')
  args.push(url)
  // Panel calls can transiently fail (slow edge, reset). Retry transport
  // errors — a failed start just means the server stays offline, and this
  // script is the thing that has to be dependable.
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      execFileSync('curl.exe', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 })
      lastErr = null
      break
    } catch (e) {
      lastErr = e
      log(`curl transport error (attempt ${attempt + 1}/3): ${(e.message || '').slice(0, 80)}`)
      const sab = new Int32Array(new SharedArrayBuffer(4))
      Atomics.wait(sab, 0, 0, 3000) // sync 3s backoff
    }
  }
  if (lastErr) throw new Error('curl failed after 3 attempts: ' + (lastErr.message || lastErr))
  const hdr = fs.readFileSync(HDR_FILE, 'utf8')
  const body = fs.readFileSync(BODY_FILE, 'utf8')
  const codes = [...hdr.matchAll(/HTTP\/\d(?:\.\d)?\s+(\d{3})/g)].map(m => Number(m[1]))
  const status = codes.length ? codes[codes.length - 1] : 0
  const loc = [...hdr.matchAll(/^location:\s*(.+)$/gim)].map(m => m[1].trim()).pop() || null
  return { status, loc, body, hdr }
}

function extractToken (html) {
  const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1])
  for (const raw of scripts) {
    if (!raw.includes('AJAX_TOKEN')) continue
    try {
      const windowStub = { document: {}, setTimeout: () => {}, setInterval: () => {}, clearTimeout: () => {}, clearInterval: () => {}, Map }
      const ctx = vm.createContext({ window: windowStub, atob, setTimeout: () => {}, setInterval: () => {}, clearTimeout: () => {}, clearInterval: () => {}, Map })
      const v = vm.runInContext(raw.trim() + "\n;window['AJAX_TOKEN'];", ctx, { timeout: 3000 })
      if (typeof v === 'string' && v.length > 4) return v
    } catch (e) { log('token vm eval failed: ' + e.message) }
    const around = raw.slice(Math.max(0, raw.indexOf('AJAX_TOKEN') - 120), raw.indexOf('AJAX_TOKEN') + 200).replace(/\s+/g, ' ')
    log('token context: ' + around)
    const m = raw.match(/AJAX_TOKEN['"]?\]?\s*=\s*(?:atob\(\s*['"]([^'"]+)['"]\s*\)|['"]([^'"]+)['"])/)
    if (m) return m[1] ? Buffer.from(m[1], 'base64').toString() : m[2]
    return null
  }
  return null
}

function extractStatus (html) {
  const m = html.match(/var\s+lastStatus\s*=\s*(\{[\s\S]*?\})\s*;/)
  if (!m) return null
  try { return JSON.parse(m[1]) } catch (_) { return null }
}

let token = null
function serverInfo () {
  const r = curl(BASE + '/server/', { follow: true })
  if (r.status !== 200) {
    log(`GET /server/ -> HTTP ${r.status} loc=${r.loc || '-'}`)
    throw new Error('unexpected HTTP ' + r.status)
  }
  const info = extractStatus(r.body)
  if (!info) { log('no lastStatus. head: ' + r.body.slice(0, 200).replace(/\s+/g, ' ')); throw new Error('no lastStatus') }
  token = extractToken(r.body)
  if (!token) throw new Error('no AJAX_TOKEN')
  genSec()
  return info
}

function ajax (pathName) {
  const p = pathName.startsWith('/') ? pathName : '/' + pathName
  const sep = p.includes('?') ? '&' : '?'
  const url = BASE + p +
    `${sep}SEC=${encodeURIComponent(sec.key + ':' + sec.value)}&TOKEN=${encodeURIComponent(token)}`
  const r = curl(url, { ajax: true })
  if (r.status !== 200) throw new Error(`${pathName} -> HTTP ${r.status}: ${r.body.slice(0, 200)}`)
  try { return JSON.parse(r.body) } catch (_) { return { raw: r.body.slice(0, 300) } }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function main () {
  log(`aternos-boot v2 (curl); session=${SESSION.length}c server=${SERVER_ID || '(default)'}`)
  let info = serverInfo()
  let st = info.status
  log(`status=${st} (${STATUS[st] || '?'}) name=${info.name} port=${info.port} slots=${info.slots} label="${info.label || ''}" queue=${JSON.stringify(info.queue || {})}`)

  if (st === 1) { log('already ONLINE'); return report(info) }
  if (st === 0) {
    log('requesting START...')
    const r = ajax('ajax/server/start?headstart=false&access-credits=false')
    log('start response: ' + JSON.stringify(r))
    if (r.success === false) throw new Error('start refused: ' + JSON.stringify(r))
  } else {
    log('already queued/starting - confirm loop directly')
  }

  const deadline = Date.now() + 50 * 60 * 1000
  let last = st
  while (Date.now() < deadline) {
    await sleep(8000)
    try {
      info = serverInfo()
      st = info.status
      if (st !== last) { log(`status=${st} (${STATUS[st] || '?'}) label="${info.label || ''}" queue=${JSON.stringify(info.queue || {})}`); last = st }
      if (st === 1) return report(info)
      if (st === 10) {
        const r = ajax('ajax/server/confirm?headstart=false&access-credits=false')
        if (r.success === false) log('confirm rejected: ' + JSON.stringify(r))
      }
      if (st === 0 && last !== 0) {
        log('fell back to offline - re-START')
        const r = ajax('ajax/server/start?headstart=false&access-credits=false')
        log('re-start: ' + JSON.stringify(r))
      }
    } catch (e) { log('loop error (retry): ' + e.message) }
  }
  throw new Error('50min timeout waiting for online')
}

function report (info) {
  log(`ONLINE! name=${info.name} host=${info.host || info.ip || '-'} port=${info.port} dynip=${info.dynip || '-'} addr=${info.displayAddress || '-'} dns=${JSON.stringify(info.dns || {})} slots=${info.slots}`)
}

// top-level await in .mjs
let code = 0
try {
  await main()
  log('aternos-boot done')
} catch (e) {
  log('FATAL: ' + e.message)
  code = 1
}
process.exit(code)
