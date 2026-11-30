'use strict'

// ---------------------------------------------------------------------------
// sweep-pool.mjs — persistent health state for the verified proxy pool.
//
// Problem this solves: the sweep used to REPLACE proxies_verified.txt with
// only the current cycle's passes. Free relays churn in minutes, so the pool
// sawtoothed (494 -> 282 between consecutive cycles) no matter how large the
// raw supply grew. A relay that passed 5 minutes ago is still the single best
// predictor of a pass now (measured: 12-50% re-pass minutes later, vs 0.4-6%
// for untested candidates), so the pool deserves a MEMORY:
//
//   - every pass is recorded in proxies_state.json with its measured latency;
//   - each cycle RE-TESTS the current pool (the "carry" slice) plus fresh
//     quality/bulk candidates;
//   - a carried relay is only evicted after MAX_FAIL consecutive failures or
//     KEEP_MS without a pass — it gets several lives, not one;
//   - the file handed to the farm is every surviving entry, sorted by its
//     last measured latency (fastest first — ProxyPool.assign draws the head).
//
// The pool therefore ACCUMULATES toward a steady state several times larger
// than any single cycle's fresh finds, which is what lets the farm run many
// more bots at once.
//
// State shape (proxies_state.json):
//   { version: 1, entries: { "http://1.2.3.4:8080":
//       { ms: 312, ok: 7, fail: 0, ts: 1760000000000 } } }
//   ms  = last measured handshake latency (file sort key)
//   ok  = lifetime pass count (observability only)
//   fail = CONSECUTIVE failures since the last pass (resets to 0 on a pass)
//   ts  = timestamp of the last PASS (expiry clock)
// ---------------------------------------------------------------------------

import fs from 'node:fs'

const KEEP_MS = 2 * 60 * 60 * 1000 // a relay must pass at least this often to stay
const MAX_FAIL = 5 // consecutive failed cycles before eviction
const FILE_CAP = 5000 // never hand the farm a file bigger than this
const DEFAULT_MS = 5000 // assumed latency for relays seeded from a file w/o state

function emptyState () {
  return { version: 1, entries: {} }
}

// Load state from `statePath`; when absent but a previously verified file
// exists, seed the state from it (so an upgrade doesn't lose the live pool).
function loadState (statePath, verifiedPath = null) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (s && s.entries && typeof s.entries === 'object') {
      s.version = 1
      return s
    }
  } catch (_) {}
  const seeded = emptyState()
  if (verifiedPath) {
    try {
      const now = Date.now()
      for (const l of fs.readFileSync(verifiedPath, 'utf8').split(/\r?\n/)) {
        const url = l.trim()
        if (!url || url.startsWith('#')) continue
        // Unknown latency -> DEFAULT_MS (sorts to the tail until re-measured).
        seeded.entries[url] = { ms: DEFAULT_MS, ok: 1, fail: 0, ts: now }
      }
    } catch (_) {}
  }
  return seeded
}

function saveState (statePath, state) {
  // Bounded: prune before serialising so the file can't grow without limit.
  prune(state, Date.now())
  fs.writeFileSync(statePath, JSON.stringify(state))
}

// Drop entries that ran out of lives (fail >= MAX_FAIL) or went stale
// (no pass within KEEP_MS). Returns the evicted urls.
function prune (state, now) {
  const evicted = []
  for (const [url, e] of Object.entries(state.entries)) {
    if (e.fail >= MAX_FAIL || now - e.ts > KEEP_MS) {
      delete state.entries[url]
      evicted.push(url)
    }
  }
  return evicted
}

// The "carry" slice: pool entries worth re-testing this cycle — alive by the
// rules above, fastest first.
function carryLines (state, carryCap, now = Date.now()) {
  return Object.entries(state.entries)
    .filter(([, e]) => e.fail < MAX_FAIL && now - e.ts <= KEEP_MS)
    .sort((a, b) => a[1].ms - b[1].ms)
    .slice(0, carryCap)
    .map(([url]) => url)
}

// Fold a cycle's results into the state.
//   passes  — [{ ms, url }] measured passes of this cycle
//   failedCarry — urls from the carry slice that FAILED this cycle
// Returns { added, revived } counts for logging.
function applyResults (state, passes, failedCarry, now = Date.now()) {
  let added = 0
  let revived = 0
  for (const p of passes) {
    const e = state.entries[p.url]
    if (e) {
      if (e.fail >= MAX_FAIL) revived++ // theoretically pruned already, be safe
      e.ms = p.ms
      e.fail = 0
      e.ts = now
      e.ok = (e.ok || 0) + 1
    } else {
      state.entries[p.url] = { ms: p.ms, ok: 1, fail: 0, ts: now }
      added++
    }
  }
  for (const url of failedCarry) {
    const e = state.entries[url]
    if (e) e.fail = (e.fail || 0) + 1 // ts unchanged: expiry keys off last PASS
  }
  return { added, revived }
}

// The pool file for the farm: every surviving entry, capped.
//
// Sort = STABILITY first, then latency. The farm's ProxyPool draws the FILE
// HEAD as its fast pool, so what sits at the top is what the bots actually
// use. Sorting by latency alone filled that head with fast-but-ephemeral
// relays that die mid-session (every drop we saw live was a dead relay, not
// a server kick) — a bot that joins through a relay which survives 40s just
// churns. `ok` counts LIFETIME passes across re-test cycles (~6.5 min apart),
// so a high-ok relay is one that has provably stayed alive for the better
// part of an hour. Capped at 8 so an old-but-fasted relay can always be
// outranked by a fresh fast one at equal survival.
function poolLines (state, now = Date.now()) {
  prune(state, now)
  return Object.entries(state.entries)
    .sort((a, b) => {
      const sa = Math.min(a[1].ok || 0, 8)
      const sb = Math.min(b[1].ok || 0, 8)
      if (sa !== sb) return sb - sa
      return a[1].ms - b[1].ms
    })
    .slice(0, FILE_CAP)
    .map(([url]) => url)
}

export {
  KEEP_MS,
  MAX_FAIL,
  FILE_CAP,
  DEFAULT_MS,
  emptyState,
  loadState,
  saveState,
  prune,
  carryLines,
  applyResults,
  poolLines
}
