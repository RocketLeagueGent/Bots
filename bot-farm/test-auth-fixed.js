'use strict'

// Fixed fleet password (config.auth.password) + roster reset.
//
// The properties that matter:
//   * every bot gets the SAME password when one is configured
//   * a file left over from an earlier configuration converges on it
//   * stale entries (names the generator no longer produces) are dropped
//   * WITHOUT a fixed password, behaviour is unchanged: per-bot random, stable
// ---------------------------------------------------------------------------

const fs = require('fs')
const os = require('os')
const path = require('path')
const { AuthStore } = require('./src/auth')
const { namesFor } = require('./src/names')
const config = require('./config.json')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: Boolean(cond) })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond ? '' : '  -> ' + JSON.stringify(extra)}`)
}

const silent = { info: () => {}, warn: () => {}, error: () => {} }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'authfixed-'))
const at = n => path.join(tmp, n)
const read = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (_) { return null } }

const PW = '1234566'
const roster = namesFor(config, 12)
const [a, b, c] = roster

// --- 1. fixed password is handed to every bot --------------------------------
{
  const f = at('fixed.json')
  const store = new AuthStore(f, silent, PW)
  check('every name gets the configured password',
    [a, b, c].every(n => store.get(n) === PW), [store.get(a), store.get(b), store.get(c)])
  const onDisk = read(f)
  check('and it is persisted to disk', onDisk && onDisk[a] === PW && onDisk[c] === PW, onDisk)
}

// --- 2. a store left over from before converges ------------------------------
{
  const f = at('legacy.json')
  fs.writeFileSync(f, JSON.stringify({ OldBot1: 'secretpw1', OldBot2: 'secretpw2' }))
  const store = new AuthStore(f, silent, PW)
  check('pre-existing entries are rewritten to the fixed password',
    Object.values(store.all()).every(v => v === PW), store.all())
  check('a NEW name also gets the fixed password', store.get(a) === PW)
}

// --- 3. reset() prunes to an exact roster ------------------------------------
{
  const f = at('prune.json')
  fs.writeFileSync(f, JSON.stringify({
    [a]: 'old', [b]: 'old', GhostFromBeforeRename: 'old', AnotherDeadOne: 'old'
  }))
  const store = new AuthStore(f, silent, PW)
  const n = store.reset([a, b, c])
  check('reset keeps only the requested roster', n === 3, n)
  check('reset drops names the generator no longer makes',
    store.all().GhostFromBeforeRename === undefined &&
    store.all().AnotherDeadOne === undefined, store.all())
  check('reset pins survivors to the fixed password',
    store.all()[a] === PW && store.all()[c] === PW, store.all())
  check('and the pruned file is what lands on disk',
    read(f) && read(f).GhostFromBeforeRename === undefined, read(f))
}

// --- 4. without a fixed password nothing changes -----------------------------
{
  const f = at('random.json')
  const store = new AuthStore(f, silent)
  const p1 = store.get(a)
  const p2 = store.get(b)
  check('no fixed password -> each bot gets its own', p1 !== p2, [p1, p2])
  check('and it is stable across reads', store.get(a) === p1)
  check('and stable across a reload of the same file',
    new AuthStore(f, silent).get(a) === p1)
}

// --- 5. empty / malformed fixed values are treated as "not set" --------------
{
  const f = at('empty.json')
  check('an empty fixed password is ignored', new AuthStore(f, silent, '').get(a) !== '')
  check('a non-string fixed password is ignored', new AuthStore(f, silent, 1234566).get(a) !== 1234566)
}

// --- 6. the real config pins the password the user asked for -----------------
{
  check('config.auth.password is 1234566', config.auth && config.auth.password === '1234566',
    config.auth && config.auth.password)
}

const failed = results.filter(r => !r.ok)
console.log('---')
console.log(failed.length ? `AUTH FIXED TEST FAILED (${failed.length})` : `AUTH FIXED TEST PASSED (${results.length} checks)`)
process.exit(failed.length ? 1 : 0)
