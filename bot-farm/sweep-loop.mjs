// sweep-loop.mjs — continuous proxy supply pipeline for the bot farm.
//
// Every cycle: e2e-sweep a stratified sample against the real MC endpoint
// with a REAL Minecraft status handshake, fold the results into a
// PERSISTENT pool state (sweep-pool.mjs / proxies_state.json), and rewrite
// proxies_verified.txt with every surviving relay, fastest first. The
// running farm hot-reloads that file within ~20s (tunnel.js
// ProxyPool.maybeReload), so dead proxies never pile up in a stale list.
// Every FETCH_EVERY-th cycle: also refresh the raw list from the free APIs
// (public proxies die in minutes; the supply itself must be renewed).
// Runs forever; logs to sweep-loop.log.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as pool from './sweep-pool.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const RAW = path.resolve(ROOT, '..', 'proxies_http.txt')
const VERIFIED = path.join(ROOT, 'proxies_verified.txt')
const STATE = path.join(ROOT, 'proxies_state.json')
const LOG = path.join(ROOT, 'sweep-loop.log')
const CYCLE_MS = 90000
const FETCH_EVERY = 3
const SWEEP_TMP = path.join(ROOT, 'sweep-input.tmp.txt')
// The dial endpoint comes from config.json, not a literal: the farm's target
// moves (Aternos rotates its port every restart; we also switched hosts) and
// a hardcoded target makes the sweep verify against a DEAD server — every
// entry fails, the cycle keeps yesterday's list, and the pool rots.
let CFG = {}
try { CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) } catch (_) {}
const TARGET = [CFG.host || 'Opencode.aternos.me', String(CFG.port || 62877)]

function log (msg) {
  const line = `[${new Date().toISOString().slice(11, 19)}] ${msg}`
  console.log(line)
  try { fs.appendFileSync(LOG, line + '\n') } catch (_) {}
}

function run (script, args, timeout) {
  // 150 parallel sockets instead of test-e2e's 300 default: a sweep burst on
  // top of the farm's ~3.6 busy cores was stealing CPU/network at exactly the
  // wrong moment. Same results, ~2x sweep wall-time (well inside the 300s
  // timeout); SWEEP_PARALLEL env still overrides.
  const env = { ...process.env, SWEEP_PARALLEL: process.env.SWEEP_PARALLEL || '150' }
  return execFileSync('node', [path.join(ROOT, script), ...args],
    // 64MB buffer: a 20k-entry sweep prints ~1.5MB of PASS/FAIL lines and
    // execFileSync's 1MB default aborts the cycle with ENOBUFS.
    { stdio: ['ignore', 'pipe', 'pipe'], timeout, cwd: ROOT, env, maxBuffer: 64 * 1024 * 1024 }).toString('utf8')
}

let cycle = 0
let state = null // persistent pool state, loaded once and evolved in memory
for (;;) {
  cycle++
  try {
    if ((cycle - 1) % FETCH_EVERY === 0) {
      // 420s: worst case is ~33 sources x the script's 30s per-source curl
      // cap if several hosts hang; typical fetch is 40-90s. A shorter cap
      // could kill a slow fetch mid-run and lose the refresh entirely.
      const out = run('fetch-proxies.mjs', [], 420000)
      log('fetch: ' + out.trim().split('\n').pop())
    }
    // Stratified sample of the raw list: with the proxifly + MuRongPIG +
    // openproxylist supply it now runs 300k+ entries, far beyond one sweep's
    // budget. A uniform shuffle would let proxifly's 70k raw SOCKS5 (~0-3%
    // pass) crowd out every high-yield feed, spending ~95% of the budget on
    // entries that almost never work. Instead the raw file's `# source:`
    // markers (written by fetch-proxies.mjs) split entries into quality vs
    // bulk, and three slices share the budget:
    //   carry  — the persistent pool's survivors (sweep-pool.mjs): passed a
    //            few minutes ago, by far the best predictor of a pass now.
    //            Re-testing them each cycle makes the pool ACCUMULATE
    //            (steady growth) instead of sawtoothing back to a small
    //            fresh-find set every cycle.
    //   quality — measured 2-40% pass; shuffle+slice quota (entries that don't
    //            fit rotate in next cycle).
    //   bulk   — measured ~0-4% pass; ROUND-ROBIN per source, so a 200k-entry
    //            dead feed (MuRongPIG) can only cost its equal share.
    // SWEEP_MAX = total cap, SWEEP_QUALITY_QUOTA = quality slice,
    // SWEEP_CARRY = carry slice (0 disables carry-forward).
    const cap = Math.max(100, Number(process.env.SWEEP_MAX || 20000))
    const qCap = Math.max(0, Number(process.env.SWEEP_QUALITY_QUOTA || 7500))
    const carryCap = Math.max(0, Number(process.env.SWEEP_CARRY || 3000))
    const groups = [] // { label, quality, lines }
    let cur = null
    let rawTotal = 0
    for (const raw of fs.readFileSync(RAW, 'utf8').split(/\r?\n/)) {
      const l = raw.trim()
      if (!l) continue
      if (l.startsWith('# source:')) {
        cur = { label: l.slice(9).trim(), quality: /quality\s*$/.test(l), lines: [] }
        groups.push(cur)
        continue
      }
      if (l.startsWith('#')) continue
      if (!cur) { cur = { label: 'unlabelled', quality: false, lines: [] }; groups.push(cur) }
      cur.lines.push(l)
      rawTotal++
    }
    function shuffle (a) {
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        const t = a[i]; a[i] = a[j]; a[j] = t
      }
      return a
    }
    // owner: which slice/source produced each tested line -> per-source yield
    // in the cycle log (ongoing tuning data; the fetch script's quality tags
    // are a static snapshot of one manual probe and need real feedback).
    const owner = new Map()
    const sample = []
    // On the very first run (no state file yet) loadState seeds the pool from
    // the existing proxies_verified.txt, so an upgrade never loses the live set.
    if (!state) state = pool.loadState(STATE, VERIFIED)
    if (carryCap > 0) {
      // Carry = the persistent pool's live entries, fastest first.
      for (const l of pool.carryLines(state, carryCap)) { owner.set(l, 'carry'); sample.push(l) }
    }
    // quality: ONE ARRAY PER SOURCE GROUP — flatten before shuffling
    // (shuffling the group list itself would put arrays, not proxy strings,
    // into the sample and corrupt the sweep input).
    const qLines = groups.filter(g => g.quality).flatMap(g => g.lines)
    shuffle(qLines)
    for (const l of qLines.slice(0, qCap)) {
      if (sample.length >= cap) break
      if (owner.has(l)) continue // already in this cycle's carry slice
      owner.set(l, 'quality')
      sample.push(l)
    }
    // round-robin across bulk sources: one line per group per turn until the
    // remaining budget (or the sources) run out.
    const bulkGroups = groups.filter(g => !g.quality)
    for (const g of bulkGroups) shuffle(g.lines)
    let turn = 0
    while (sample.length < cap) {
      let took = false
      for (const g of bulkGroups) {
        if (sample.length >= cap) break
        if (turn < g.lines.length) {
          const l = g.lines[turn]
          if (!owner.has(l)) { owner.set(l, g.label); sample.push(l) }
          took = true
        }
      }
      if (!took) break
      turn++
    }
    // Invariant: sample must be proxy STRINGS only (a grouping mistake would
    // otherwise serialise whole arrays into one comma-joined junk line).
    if (!sample.every(l => typeof l === 'string')) throw new Error('sample invariant failed: non-string entry')
    // SWEEP_TMP gets proxy lines only: test-e2e.mjs does not skip comments,
    // a marker line would be tested as a (failing) proxy address.
    fs.writeFileSync(SWEEP_TMP, sample.map(l => l + '\n').join(''))
    const t0 = Date.now()
    const out = run('test-e2e.mjs', [SWEEP_TMP, String(sample.length), ...TARGET], 900000)
    const passes = []
    for (const l of out.split('\n')) {
      const m = l.match(/^\s*PASS\s+(\d+)ms\s+(\S+)/)
      if (m) passes.push({ ms: Number(m[1]), url: m[2] })
    }
    if (passes.length > 0) {
      // per-source yield for the log: top 5 slices by pass count
      const bySrc = new Map()
      for (const l of sample) {
        const s = owner.get(l) || '?'
        const st = bySrc.get(s) || { n: 0, p: 0 }
        st.n++; bySrc.set(s, st)
      }
      for (const p of passes) { const st = bySrc.get(owner.get(p.url) || '?'); if (st) st.p++ }
      const top = [...bySrc.entries()].sort((a, b) => b[1].p - a[1].p).slice(0, 5)
        .map(([s, st]) => `${s.split(' ')[0]} ${st.p}/${st.n}`).join(', ')
      // Sort fastest-first: ProxyPool.assign draws from the head of this list
      // (fastPoolSize), so the file's ORDER directly sets how snappy each bot
      // feels in-game. A random 5000ms exit is rubber-banding; a 300ms exit
      // is invisible.
      passes.sort((a, b) => a.ms - b.ms)
      // Fold results into the persistent pool: a pass refreshes the relay's
      // record; a FAILED carry entry loses one of its lives. The FILE handed
      // to the farm is the whole surviving pool (fastest first), not just
      // this cycle's finds — that is what makes the pool accumulate.
      const passSet = new Set(passes.map(p => p.url))
      const failedCarry = []
      for (const l of sample) if (owner.get(l) === 'carry' && !passSet.has(l)) failedCarry.push(l)
      const { added } = pool.applyResults(state, passes, failedCarry)
      const evicted = pool.prune(state, Date.now())
      const lines = pool.poolLines(state)
      fs.writeFileSync(VERIFIED, lines.map(u => u + '\n').join(''))
      pool.saveState(STATE, state)
      log(`cycle ${cycle}: ${passes.length}/${sample.length} passed (+${added} new) in ${((Date.now() - t0) / 1000).toFixed(0)}s (fastest ${passes[0].ms}ms, median ${passes[Math.floor(passes.length / 2)].ms}ms) | pool ${lines.length} (-${evicted.length} evicted) | ${top}`)
    } else {
      // Zero passes across the WHOLE sample almost always means the target
      // server is down, not that every relay died. Leave both the pool file
      // AND the state untouched: a long outage freezes the pool intact
      // instead of executing every living relay for the server's crime.
      log(`cycle ${cycle}: 0/${sample.length} passed - likely target outage; pool untouched`)
    }
  } catch (e) {
    log(`cycle ${cycle} error: ${(e.message || '').slice(0, 120)}`)
  }
  await new Promise(r => setTimeout(r, CYCLE_MS))
}
