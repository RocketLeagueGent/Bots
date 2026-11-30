'use strict'

// ---------------------------------------------------------------------------
// Bot names.
//
// Names that read as REAL PLAYERS, not as generated bot accounts. A fleet all
// called "FrostWolf42 / NeonTiger771" is one glance from being obvious, so the
// generator draws on the handful of shapes actual Minecraft usernames take:
// first-name + hobby ("MikeCraft"), the classic "xX_Shadow_Xx" handle,
// underscore tags ("Shadow_YT"), lowercase jams ("shadowninja"), light
// leetspeak ("Sn1per42"), and so on.
//
// Three hard constraints still have to hold at once, and they are the reason
// this is a generator rather than a hand-written list:
//
//  1. DETERMINISTIC ACROSS PROCESSES. The coordinator hands name #i to worker
//     i % N. Every worker must derive the identical name for index i with no
//     shared state and no IPC — so the name is a pure function of (seed, i).
//
//  2. STABLE ACROSS RESTARTS. A name is the KEY into passwords.json, which is
//     how AuthMe lets a bot rejoin with /login. If a restart renamed the
//     fleet, every bot would look like a brand new account and need
//     /register again — burning slots and confusing the plugin.
//
//  3. UNIQUE. Two bots connecting on the same username is a hard failure.
//
// So "random" here means: a seeded PRNG whose output is a pure function of
// (seed, index), plus a collision probe that every side replays in the same
// order (0, 1, 2, ...) and therefore lands on the same answer everywhere.
//
// Names stay inside the vanilla username rules: 3-16 chars of [A-Za-z0-9_].
//
// NOTE: because the name IS the password-store key, changing the word lists
// or the styles retires every existing account. Run reset-passwords.js after
// any change here, and expect the fleet to /register fresh.
// ---------------------------------------------------------------------------

// Short first names, so hobby/number suffixes still fit inside 16 characters.
// Kept LONG on purpose: with only ~40 of these, a 250-bot fleet repeats each
// one six times and starts to look like one template.
const FIRST = [
  'aaron', 'alex', 'amy', 'andy', 'ben', 'beth', 'blake', 'brian', 'carl',
  'cass', 'chloe', 'chris', 'daisy', 'dana', 'dave', 'dylan', 'emma', 'eric',
  'ethan', 'eve', 'finn', 'gabe', 'gary', 'grace', 'hannah', 'harry', 'hugh',
  'ian', 'iris', 'jack', 'jake', 'jane', 'jay', 'jess', 'jim', 'john',
  'katie', 'kevin', 'kim', 'kyle', 'lana', 'laura', 'leo', 'liam', 'lily',
  'luke', 'mark', 'matt', 'max', 'mia', 'mike', 'nate', 'nick', 'nora',
  'olly', 'oscar', 'paul', 'pete', 'rosa', 'ryan', 'sam', 'sara', 'sean',
  'seth', 'tara', 'tim', 'tom', 'tyler', 'vlad', 'will', 'zoe'
]

// Minecraft-flavoured hobby words.
const HOBBY = [
  'craft', 'mine', 'build', 'dig', 'pvp', 'tnt', 'redstone', 'creeper',
  'ender', 'nether', 'bedrock', 'obsidian', 'diamond', 'emerald', 'pickaxe',
  'sword', 'farm', 'cave', 'sky', 'storm', 'blaze', 'wither', 'ghast',
  'piglin', 'steve', 'block', 'chunk', 'realm', 'vault', 'spade', 'torch',
  'beacon', 'elytra', 'shulker', 'slime', 'arrow', 'shield', 'axe', 'boat'
]

// Gamer-style handle words.
const HANDLE = [
  'shadow', 'ninja', 'sniper', 'slayer', 'dark', 'ice', 'fire', 'frost',
  'ghost', 'wolf', 'hawk', 'viper', 'raven', 'blaze', 'neon', 'cyber',
  'epic', 'pro', 'n00b', 'noob', 'lazer', 'zephyr', 'crimson', 'azure',
  'storm', 'pixel', 'quartz', 'onyx', 'cinder', 'moss', 'venom', 'lunar',
  'solar', 'royal', 'savage', 'stealth', 'winter', 'thunder', 'glacier',
  'eclipse'
]

// Trailing tags real players append. Split in two because they are cased
// differently in the wild: abbreviations are shouted ("Shadow_YT", "KatieMC",
// "Shadow_SMP"), whole words are not ("MikePlays", "Ninja_kid").
const SUFFIX_ABBR = ['yt', 'mc', 'tv', 'gg', 'hd', 'op', 'mlg', 'lol', 'pvp', 'smp', 'hq', 'mcpe']
const SUFFIX_WORD = [
  'plays', 'gaming', 'live', 'pro', 'king', 'queen', 'boss', 'kid', 'boy',
  'girl', 'crafts', 'digs', 'noob', 'real', 'official'
]

// Birth-year tags are everywhere on real offline servers ("Shadow_2013").
const YEARS = [
  '2007', '2008', '2009', '2010', '2011', '2012', '2013', '2014', '2015',
  '2016', '2017', '2018', '2019', '2020', '2021', '2022', '2023', '2024'
]

const LEET = { a: '4', e: '3', i: '1', o: '0', s: '5', t: '7' }

function leet (w) {
  let out = ''
  for (const ch of w) out += LEET[ch] || ch
  return out
}

// Each style is a pure function of the PRNG. Candidates that overflow the
// 16-character limit are simply skipped by the probe loop below, which is what
// keeps two-word combinations safe without hand-tuning the lists.
//
// Twenty shapes rather than three or four: at 250 bots, a small style set makes
// the fleet look like copies of each other ("MikeCraft, SaraMine, TimBuild" is
// one template worn three times).
const STYLES = [
  // MikeCraft / SaraMine — the single most common real pattern.
  r => cap(pick(r, FIRST)) + cap(pick(r, HOBBY)),
  // MikeCraft42
  r => cap(pick(r, FIRST)) + cap(pick(r, HOBBY)) + num(r),
  // xX_Shadow_Xx — the classic "sweaty" handle.
  r => 'xX_' + cap(pick(r, HANDLE)) + '_Xx',
  // Shadow_YT / Ninja_MLG / Shadow_SMP
  r => cap(pick(r, HANDLE)) + '_' + pickAbbr(r),
  // Shadow_plays / Ninja_kid
  r => cap(pick(r, HANDLE)) + '_' + pickWord(r),
  // shadowninja — lowercase jam, extremely common on offline servers.
  r => pick(r, HANDLE) + pick(r, HOBBY),
  // Sn1per42 — light leetspeak.
  r => cap(leet(pick(r, HANDLE))) + num(r),
  // Mike_Craft
  r => cap(pick(r, FIRST)) + '_' + pick(r, HOBBY),
  // KatieMC / MikeYT
  r => cap(pick(r, FIRST)) + pickAbbr(r),
  // MikePlays / SaraGaming
  r => cap(pick(r, FIRST)) + cap(pickWord(r)),
  // Shadow420
  r => cap(pick(r, HANDLE)) + num(r),
  // Shadow_2013 / Mike_2009 — year tags
  r => cap(pick(r, HANDLE)) + '_' + year(r),
  r => cap(pick(r, FIRST)) + '_' + year(r),
  // ItsMike / JustMike / RealShadow
  r => 'Its' + cap(pick(r, FIRST)),
  r => 'Just' + cap(pick(r, FIRST)),
  r => 'Real' + cap(pick(r, HANDLE)),
  // Mike_ — the bare trailing underscore is very common and reads human
  r => cap(pick(r, FIRST)) + '_',
  // xShadow — the single leading x
  r => 'x' + cap(pick(r, HANDLE)),
  // MikeN00b
  r => cap(pick(r, FIRST)) + cap(pick(r, HANDLE)),
  // Shadow_42
  r => cap(pick(r, HANDLE)) + '_' + num(r)
]

// "nameStyle": "common" - deliberately ORDINARY names: the shapes you see on
// any small offline server (MikeCraft, KatieMC, Mike_2009, mike42). No xX_
// sweaty handles, no leetspeak, no RealZephyr drama - just plain players.
const COMMON_STYLES = [
  // MikeCraft / SaraMine - the single most common real pattern.
  r => cap(pick(r, FIRST)) + cap(pick(r, HOBBY)),
  // MikeCraft42
  r => cap(pick(r, FIRST)) + cap(pick(r, HOBBY)) + num(r),
  // Mike_Craft
  r => cap(pick(r, FIRST)) + '_' + pick(r, HOBBY),
  // KatieMC / MikeYT
  r => cap(pick(r, FIRST)) + pickAbbr(r),
  // MikePlays / SaraGaming
  r => cap(pick(r, FIRST)) + cap(pickWord(r)),
  // Mike_2009 / Katie_2013 - year tags, but on first names
  r => cap(pick(r, FIRST)) + '_' + year(r),
  // Mike42
  r => cap(pick(r, FIRST)) + num(r),
  // mike42 / katie77 - the lowercase-and-number crowd
  r => pick(r, FIRST) + num(r),
  // Mike / Katie - plain first names
  r => cap(pick(r, FIRST)),
  // Mike_ - bare trailing underscore
  r => cap(pick(r, FIRST)) + '_'
]

// mulberry32: tiny, fast, well-distributed 32-bit PRNG.
function mulberry32 (a) {
  return function () {
    a |= 0
    a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Fold the configured seed, the index and the collision-attempt counter into
// one 32-bit value. Same inputs -> same hash on every worker.
function hashSeed (seed, i, attempt) {
  let h = (2166136261 ^ Math.imul(i + 1, 374761393)) >>> 0
  h = Math.imul(h ^ (attempt + 1), 16777619) >>> 0
  const s = String(seed)
  for (let k = 0; k < s.length; k++) {
    h = Math.imul(h ^ s.charCodeAt(k), 16777619) >>> 0
  }
  return h >>> 0
}

function cap (w) { return w.charAt(0).toUpperCase() + w.slice(1) }

// Exactly one rnd() call each, so every style consumes the stream the same way
// and the whole candidate stays a pure function of (seed, i, attempt).
function pick (rnd, arr) { return arr[Math.floor(rnd() * arr.length)] }
function num (rnd) { return 10 + Math.floor(rnd() * 990) } // 10..999 -> 2-3 digits
function pickAbbr (rnd) { return pick(rnd, SUFFIX_ABBR).toUpperCase() } // YT, MC, MLG
function pickWord (rnd) { return pick(rnd, SUFFIX_WORD) }               // plays, kid
function year (rnd) { return pick(rnd, YEARS) }                         // 2007..2024

// "common" name generator - HUMANE GAMER names with the roster number glued
// to the end so the ordinal is always visible: DaveCraft001 (1st bot),
// Shadow007 (7th), MiaYT012... Shapes cover the everyday gamer patterns
// (First+craft, plain handle, First+YT, shadowcraft jam, First+plays, plain
// first name). Shared by nameFor AND isCommonBot - one source of truth, so
// recognition can never drift from what was generated. Deterministic per
// (seed, index, attempt): identical output everywhere.
function commonName (rnd, i) {
  const shape = Math.floor(rnd() * 6)
  let base
  if (shape === 0) base = cap(pick(rnd, FIRST)) + cap(pick(rnd, HOBBY))       // DaveCraft001
  else if (shape === 1) base = cap(pick(rnd, HANDLE))                          // Ninja001
  else if (shape === 2) base = cap(pick(rnd, FIRST)) + pickAbbr(rnd)           // MiaYT001
  else if (shape === 3) base = pick(rnd, HANDLE) + pick(rnd, HOBBY)            // shadowcraft001
  else if (shape === 4) base = cap(pick(rnd, FIRST)) + cap(pickWord(rnd))      // MiaPlays001
  else base = cap(pick(rnd, FIRST))                                            // Dave001
  // No digits inside the base (the handle list has 'n00b') - the trailing
  // ordinal must stay the only digit run, or index parsing gets ambiguous.
  base = base.replace(/\d/g, '')
  const tag = String(i + 1).padStart(3, '0')
  return (i % 3 === 2 ? base.toLowerCase() : base) + tag
}

// One candidate name for index `i`, retrying with a different attempt number
// until it is not already claimed by an earlier index (or by a leader).
function nameFor (config, i, taken) {
  const seed = config.nameSeed !== undefined ? config.nameSeed : 'opencode'

  for (let attempt = 0; attempt < 64; attempt++) {
    const rnd = mulberry32(hashSeed(seed, i, attempt))

    // Draw the shape from the shared generator (see commonName above).
    if (config.nameStyle === 'common') {
      const name = commonName(rnd, i)
      if (name.length >= 3 && name.length <= 16 && !taken.has(name)) return name
      continue
    }

    // Style is drawn from the same stream, so a given (seed, i) always picks
    // the same shape AND the same words — while the fleet as a whole ends up
    // looking like a crowd of different people rather than one template.
    const pool = config.nameStyle === 'common' ? COMMON_STYLES : STYLES
    const style = pool[Math.floor(rnd() * pool.length)]
    const name = style(rnd)
    // Two-word combinations can overflow the 16-char cap; skipping is safe
    // because the next attempt is still a pure function of the same inputs.
    if (name.length < 3 || name.length > 16) continue
    if (!taken.has(name)) return name
  }

  // Deterministic last resort (never uses Math.random): still a pure function
  // of the index, so every process lands here at the same time too.
  let n = `${config.namePrefix || 'Bot'}${i}`
  let bump = 0
  while (taken.has(n)) n = `${config.namePrefix || 'Bot'}${i}_${++bump}`
  return n
}

// How many names to reserve. Growth can push past botCount, so account for
// the auto-fill ceiling too — otherwise a grown bot would fall outside the
// roster and stop being recognised as one of ours.
function rosterCount (config) {
  const auto = config.autoFill || {}
  return Math.max(
    config.botCount || 0,
    auto.maxBots || 0,
    auto.startBots || 0,
    1
  )
}

function isSequential (config) {
  return config.nameStyle === 'sequential'
}

// Per-config memo: { byCount: Map<count, names[]>, roster: Set|null }.
const cache = new WeakMap()

function memoFor (config) {
  let m = cache.get(config)
  if (!m) { m = { byCount: new Map(), roster: null }; cache.set(config, m) }
  return m
}

// The first `count` names, in index order. Names are generated in one pass so
// uniqueness probing is replayed identically wherever this runs.
function namesFor (config, count) {
  if (isSequential(config)) {
    const out = []
    for (let i = 0; i < count; i++) out.push(`${config.namePrefix}${config.startAt + i}`)
    return out
  }

  const memo = memoFor(config)
  const hit = memo.byCount.get(count)
  if (hit) return hit

  // Claimed up front so no bot can ever be handed the leader's own name.
  const taken = new Set(
    [config.leader, ...(config.leaders || [])].filter(Boolean)
  )

  const out = []
  for (let i = 0; i < count; i++) {
    const n = nameFor(config, i, taken)
    taken.add(n)
    out.push(n)
  }
  memo.byCount.set(count, out)
  return out
}

// Single name by index — must agree with namesFor(config, i + 1)[i].
function nameAt (config, i) {
  return namesFor(config, i + 1)[i]
}

// Full roster as a Set: "is this username one of our own bots?"
function ownNames (config) {
  const memo = memoFor(config)
  if (!memo.roster) memo.roster = new Set(namesFor(config, rosterCount(config)))
  return memo.roster
}

// Membership test that replaced the old `startsWith(namePrefix)` heuristic.
// A prefix test can never work with random names, and it also mis-fires on an
// unrelated player whose name happens to start with "bot".
function isOwnBot (config, name) {
  if (!name) return false
  if (config.nameStyle === 'common') return isCommonBot(config, name)
  return ownNames(config).has(name)
}

// O(1) membership for "common" names: Ben007 -> roster index 6 -> regenerate
// the expected name for that index and compare. This never materializes the
// roster, so autoFill.maxBots can sit at the signed-integer limit (or any
// other absurd number) without ever allocating a matching Set.
function isCommonBot (config, name) {
  const m = /^([A-Za-z]+)(\d{3,})$/.exec(name)
  if (!m) return false
  const i = Number(m[2]) - 1
  if (!Number.isSafeInteger(i) || i < 0) return false
  // Hot path: isFriendly() asks this for EVERY entity of EVERY scan (per bot
  // per tick) and playersSeen() per visible player per status tick — so the
  // verdict is memoized per (config, name). The old code ran a regex + built
  // a fresh leaders Set + replayed up to 64 PRNG rounds on every single call,
  // for an answer that never changes. (`taken` is a shared, never-mutated
  // view of the leader names — nameFor's own call sites keep their own sets.)
  const memo = memoFor(config)
  if (!memo.byCommon) memo.byCommon = new Map()
  const hitHit = memo.byCommon.get(name)
  if (hitHit !== undefined) return hitHit
  const seed = config.nameSeed !== undefined ? config.nameSeed : 'opencode'
  if (!memo.leaderNames) {
    memo.leaderNames = new Set([config.leader, ...(config.leaders || [])].filter(Boolean))
  }
  const taken = memo.leaderNames
  // Replay nameFor's attempt loop exactly: length-cap rejections mean the
  // stored name came from a later attempt with a different shape.
  let result = false
  for (let attempt = 0; attempt < 64; attempt++) {
    const rnd = mulberry32(hashSeed(seed, i, attempt))
    const cand = commonName(rnd, i)
    if (cand.length >= 3 && cand.length <= 16 && !taken.has(cand)) { result = cand === name; break }
  }
  if (memo.byCommon.size > 8192) memo.byCommon.clear()
  memo.byCommon.set(name, result)
  return result
}

module.exports = {
  namesFor,
  nameAt,
  ownNames,
  isOwnBot,
  rosterCount
}
