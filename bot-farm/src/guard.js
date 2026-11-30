'use strict'

// ---------------------------------------------------------------------------
// Process-level crash containment.
//
// A farm runs for DAYS and holds hundreds of live sockets. Two ways that ends
// today, both silent until it's too late:
//
//   * one stray rejected promise anywhere (a mineflayer internal, an unawaited
//     async in a plugin path) kills the ENTIRE process under Node's default
//     unhandledRejection behaviour — every bot disconnects at once;
//   * an uncaught exception corrupts state in ways nobody can diagnose from
//     "Process terminated with code 1".
//
// So: unhandledRejection is logged and counted (rate-limited so a chatty
// library can't drown the log) and the farm keeps running — a single bot's
// failed promise must not cost 250 connections. uncaughtException still
// exits (state can't be trusted after one) but only AFTER printing the full
// stack, so the crash is diagnosable.
//
// Installed only from the ENTRY POINTS (index.js, worker.js) — never from the
// Farm constructor, so tests that construct farms don't silently swallow
// their own bugs.
// ---------------------------------------------------------------------------

let rejections = 0
let uncaught = 0

function installCrashGuards (label, log, opts = {}) {
  process.on('unhandledRejection', err => {
    rejections++
    const msg = err && err.message ? err.message : String(err)
    // First ten always logged; after that a summary every 50th.
    if (rejections <= 10 || rejections % 50 === 0) {
      log.warn(`[${label}] unhandled rejection #${rejections}: ${msg}`)
    }
  })

  process.on('uncaughtException', err => {
    uncaught++
    const text = err && err.stack ? err.stack : String(err)
    log.error(`[${label}] uncaught exception #${uncaught}: ${text}`)
    if (opts.exitOnUncaught !== false) {
      log.error(`[${label}] process state may be corrupt — exiting so a restart comes up clean`)
      process.exit(1)
    }
  })
}

// Counters for !perf / /perf. Zero when no entry point installed guards
// (e.g. an offline test harness).
function crashStats () {
  return { rejections, uncaught }
}

module.exports = { installCrashGuards, crashStats }
