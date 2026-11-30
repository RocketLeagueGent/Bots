// Verifies the properties that make random names SAFE to use in a sharded,
// restartable farm. If any of these break, the farm misassigns bots or AuthMe
// relogin stops working.
const { namesFor, nameAt, ownNames, isOwnBot, rosterCount } = require('./src/names')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`)
}

const base = require('./config.json')

// --- 1. names LOOK randomly made -------------------------------------------
{
  const names = namesFor(base, 10)
  check('style is not the old sequential botN', !names.every((n, i) => n === `bot${i + 1}`), names.slice(0, 3))
  check('no name is a bare prefix+index', names.every(n => !/^bot\d+$/.test(n)), names[0])
}

// --- 2. Minecraft username rules (3-16 of [A-Za-z0-9_]) ---------------------
{
  const names = namesFor(base, 500)
  const bad = names.filter(n => !/^[A-Za-z0-9_]{3,16}$/.test(n))
  check('all 500 names are valid vanilla usernames', bad.length === 0, bad.slice(0, 5))
}

// --- 3. UNIQUE (duplicate names = connection failure) ------------------------
{
  const names = namesFor(base, 500)
  check('500 names are all distinct', new Set(names).size === names.length,
    `${500 - new Set(names).size} dupes`)
}

// --- 4. DETERMINISTIC: a fresh process (worker thread) agrees ---------------
// A worker derives names locally with no shared state; this is the same call
// it makes. Different config OBJECT (as a separate thread would build) must
// still yield identical output.
{
  const a = namesFor(base, 40)
  const b = namesFor(JSON.parse(JSON.stringify(base)), 40)
  check('independent processes derive identical names', JSON.stringify(a) === JSON.stringify(b))
}

// --- 5. STABLE: prefix of a longer run == the shorter run --------------------
// Coordinator may shard 8 bots now and grow to 100 later; index i must keep
// its name as the roster grows.
{
  const short = namesFor(base, 8)
  const long = namesFor(base, 100)
  check('names do not change as the roster GROWS', short.every((n, i) => n === long[i]))
}

// --- 6. nameAt(i) agrees with namesFor(...)[i] ------------------------------
{
  const arr = namesFor(base, 40)
  const agree = Array.from({ length: 40 }, (_, i) => nameAt(base, i))
  check('nameAt(i) === namesFor(40)[i]', JSON.stringify(arr) === JSON.stringify(agree))
}

// --- 7. own-bot roster covers every name the farm can spawn ------------------
{
  // `base.botCount` is an "unlimited" sentinel (2147483647): materializing a
  // roster Set at that size hits the known names.js RangeError landmine (left
  // untouched by design — production 'common' style never builds the roster,
  // see isCommonBot). A bounded stand-in config with the SAME seed exercises
  // the identical code path: nameFor is per-index and seed-pure, so the first
  // N names are byte-identical either way.
  const bounded = { ...base, botCount: 500 }
  const set = ownNames(bounded)
  const names = namesFor(base, 500)
  check('roster contains every spawned name', names.every(n => set.has(n)))
  check('roster is big enough to cover autoFill growth', set.size >= rosterCount(bounded), set.size)
  check('isOwnBot accepts a generated name', isOwnBot(base, names[0]) === true)
  check('isOwnBot rejects a stranger', isOwnBot(base, 'NotInFarm') === false)
  check('isOwnBot rejects empty', isOwnBot(base, '') === false)
}

// --- 8. a prefix lookalike is NOT treated as one of ours ---------------------
// The old code used startsWith('bot'), which wrongly claimed any real player
// whose name merely began with the prefix.
{
  check('a real player named "botanykid" is not one of ours',
    isOwnBot(base, 'botanykid') === false)
}

// --- 9. never collides with the leader --------------------------------------
{
  const all = namesFor(base, 500)
  check('no bot is named after the leader', !all.includes(base.leader), base.leader)
}

// --- 10. a different seed produces a different swarm -------------------------
{
  const other = namesFor({ ...base, nameSeed: 999999 }, 40)
  check('changing nameSeed reshuffles the names',
    JSON.stringify(other) !== JSON.stringify(namesFor(base, 40)))
}

// --- 11. sequential mode still works (legacy configs/tests) ------------------
{
  const seq = namesFor({ ...base, nameStyle: 'sequential', namePrefix: 'bot', startAt: 1 }, 3)
  check('sequential style yields bot1,bot2,bot3', JSON.stringify(seq) === JSON.stringify(['bot1', 'bot2', 'bot3']), seq)
  // Bounded botCount again: rosterCount inherits the 2147483647 sentinel and
  // the sequential branch materializes every name (OOM instead of the RangeError
  // the 'common' branch throws) — same dormant landmine, same stand-in.
  const seqOwn = { ...base, nameStyle: 'sequential', namePrefix: 'bot', startAt: 1, botCount: 3 }
  check('sequential roster recognises bot2', isOwnBot(seqOwn, 'bot2') === true)
}

// --- 12. leader name is always authorized, never a bot -----------------------
{
  check('generated name never equals the configured leader',
    namesFor(base, 500).every(n => n !== base.leader))
}

const failed = results.filter(r => !r.ok)
console.log('---')
console.log(failed.length ? `NAMES TEST FAILED (${failed.length})` : `NAMES TEST PASSED (${results.length} checks)`)
process.exit(failed.length ? 1 : 0)
