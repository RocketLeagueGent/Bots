'use strict'

// ---------------------------------------------------------------------------
// Main-thread coordinator: spawns the worker shards, keeps one merged view of
// the swarm for the HTTP API/dashboard, and is the SINGLE authority for
// leader "!commands" (workers forward them here so 100 bots don't each answer
// the leader — one answer, fanned out to every shard exactly once).
// ---------------------------------------------------------------------------

const os = require('os')
const path = require('path')
const fs = require('fs')
const { Worker } = require('worker_threads')
const { runLeaderCommand, isAuthorized } = require('./commands')
const { TrustStore } = require('./trust')
const { nameAt: nameAtIndex, namesFor } = require('./names')
const { prepareOrder, STRUCTURE_NAMES } = require('./build')
const { crashStats } = require('./guard')

// Exponential backoff for worker respawns, capped so a crash-loop can't turn
// into a reconnect storm against the game server (Aternos bans floods).
// Exported for the regression test.
function respawnDelayFor (crashes) {
  return Math.min(30000, 1000 * 2 ** Math.min(crashes, 5)) + Math.floor(Math.random() * 500)
}

// Lean projection of an order for status/reporting paths: the dashboard and
// control API only ever read mode/target/…, while a live build order carries
// its full plan (plan/assign/ground, tens of KB) that must not ride every
// /status JSON response. (Same helper as manager.js, kept local so neither
// module imports the other.)
function leanOrder (o) {
  if (!o) return o
  return {
    mode: o.mode,
    target: o.target,
    targets: o.targets,
    coords: o.coords,
    until: o.until,
    persona: o.persona
  }
}

class Coordinator {
  constructor (config, log = console) {
    this.config = config
    this.log = log
    this.workers = new Map()   // workerId -> Worker
    this.shards = new Map()    // workerId -> { names, status }
    this.shardCrashes = new Map() // workerId -> consecutive crash count
    this.workersWanted = 0     // how many shards SHOULD be alive (health)
    this.globalOrder = null    // the one order every shard obeys
    // Friendly players the swarm must never attack: leader(s) + bodyguards.
    this.leaders = [config.leader, ...(config.leaders || [])].filter(Boolean)
    this.protectees = []
    // Whitelist of extra players who may drive the farm. The coordinator is
    // the single authority for commands, so it owns the store.
    this.trust = new TrustStore(config.trustFile || './whitelist.json', this.leaders, log)
    this.startedAt = Date.now()
    this.running = true
    this.saySeq = 0
    // Crash-loop guard for worker respawns: after this many consecutive
    // failures a shard stays down (a crash-loop must not become a reconnect
    // storm against the game server).
    this.maxWorkerRespawns = config.maxWorkerRespawns ?? 5
    this._pendingLeader = null // dedup window for leader commands
  }

  // ---- worker pool ---------------------------------------------------------

  // Creates and wires ONE worker for a shard. Called at start() and again by
  // the crash-respawn path, so both go through identical wiring.
  launchWorker (id, names, workerConfig, authFile) {
    const worker = new Worker(path.join(__dirname, 'worker.js'), {
      workerData: { names, config: workerConfig, workerId: id, authFile }
    })
    worker.on('message', m => this.onWorkerMessage(id, m))
    worker.on('error', err => this.log.error(`[worker ${id}] ${err.message}`))
    worker.on('exit', code => this.onWorkerExit(id, code, () => this.launchWorker(id, names, workerConfig, authFile)))
    this.workers.set(id, worker)
    this.shards.set(id, { names, status: null })
    return worker
  }

  // A worker thread that dies (uncaught error inside the thread, OOM, a bug)
  // used to shrink the swarm PERMANENTLY until someone restarted the farm —
  // the exit was only logged. Now the same shard is relaunched with the same
  // name slice, with exponential backoff, up to maxWorkerRespawns times.
  onWorkerExit (id, code, relaunch) {
    if (!this.running) return // farm is shutting down: no respawn
    // The worker is dead NOW: drop it so fan-outs and orders only wait on LIVE
    // shards (a stale entry made every broadcast eat the full 1s deadline
    // waiting for a reply that could never come), and blank its status so
    // /status, /players and the dashboard stop serving this shard's last
    // snapshot forever. The shards ENTRY is kept — the i%W name math and
    // workerIdFor need it — and launchWorker restores workers/status on relaunch.
    this.workers.delete(id)
    const sh = this.shards.get(id)
    if (sh) sh.status = null
    const crashes = (this.shardCrashes.get(id) || 0) + 1
    this.shardCrashes.set(id, crashes)
    this.log.warn(`[worker ${id}] exited (code ${code}) — crash ${crashes}`)
    if (crashes > this.maxWorkerRespawns) {
      this.log.error(`[worker ${id}] crashed ${crashes} times — leaving this shard down (restart the farm to recover)`)
      return
    }
    const delay = respawnDelayFor(crashes)
    this.log.warn(`[worker ${id}] respawning in ${delay}ms`)
    const t = setTimeout(() => {
      if (!this.running) return
      this.log.info(`[worker ${id}] relaunching shard`)
      relaunch()
    }, delay)
    if (t.unref) t.unref()
  }

  // Names are assigned round-robin by global index: name i -> worker i % N.
  // Keeping this rule stable lets us grow the roster at runtime without
  // reshuffling which worker owns which bot.
  //
  // nameAt is a PURE function of (nameSeed, i) — see src/names.js. Every worker
  // recomputes it locally, so coordinator and workers agree on who owns which
  // bot without any handshake, and the names stay identical across restarts
  // (which is what keeps passwords.json valid for AuthMe relogin).
  nameAt (i) {
    return nameAtIndex(this.config, i)
  }

  shardNames (count) {
    const cap = this.maxBots || this.config.botCount
    const workerCount = this.workerCount(Math.min(count, cap))
    const shards = Array.from({ length: workerCount }, () => [])
    // One namesFor() pass instead of nameAt(i) per index: nameAt(i) regenerates
    // the ENTIRE prefix every call (1+2+…+n generations for n names, plus a
    // memo fill per count), which is O(n²) on every roster ramp. namesFor is
    // prefix-stable, so all[i] is byte-identical to the old nameAt(i).
    const all = namesFor(this.config, count)
    for (let i = 0; i < count; i++) shards[i % workerCount].push(all[i])
    return shards
  }

  workerCount (botTotal) {
    if (this.config.workers > 0) return Math.min(this.config.workers, botTotal)
    // Auto: leave one core free for the main thread + OS/game client.
    return Math.max(1, Math.min(botTotal, (os.cpus().length || 4) - 1))
  }

  // Passwords are PER SERVER.
  //
  // AuthMe credentials from one server are meaningless on another — worse, a
  // bot rejoining a new server with the OLD password sends `/login <pw>`,
  // gets rejected, and can end up locked out. So the file stem carries a tag
  // derived from host:port, keeping each server's credentials separate.
  authBaseFor (cfg = this.config) {
    const base = cfg.auth?.file || './passwords.json'
    const dir = path.dirname(base)
    const stem = path.basename(base, path.extname(base))
    const ext = path.extname(base) || '.json'
    const tag = `${cfg.host}-${cfg.port}`.replace(/[^A-Za-z0-9._-]+/g, '_')
    return path.join(dir, `${stem}.${tag}${ext}`)
  }

  // The pre-switching single-file / flat shard files, kept ONLY for migration:
  // the credentials already collected for the server we started on must not be
  // thrown away just because the naming scheme changed.
  legacyAuthBase () {
    const base = this.config.auth?.file || './passwords.json'
    const dir = path.dirname(base)
    const stem = path.basename(base, path.extname(base))
    const ext = path.extname(base) || '.json'
    return path.join(dir, `${stem}.w0${ext}`)
  }

  // Merge every pre-switching credential file into one map. Read-only helper
  // used purely for migration; it never writes.
  //
  // Precedence matters: passwords.json is the ORIGINAL single-file store, while
  // passwords.wN.json are written by the live workers. The shard files are
  // newer and more authoritative, so they are applied LAST and win any clash.
  readLegacyPasswords () {
    // start() calls this once per shard, but the answer cannot change while it
    // runs (migration only READS; each worker writes its own disjoint
    // passwords.wN.json), so parse the files once instead of 6×(readdirSync +
    // up to 7 readFileSync) re-reading the same bytes.
    if (this._legacyPw !== undefined) return this._legacyPw
    const base = this.config.auth?.file || './passwords.json'
    const dir = path.dirname(base)
    const stem = path.basename(base, path.extname(base))
    const ext = path.extname(base) || '.json'
    const out = {}
    // 1. oldest first: the original single file.
    try {
      if (fs.existsSync(base)) Object.assign(out, JSON.parse(fs.readFileSync(base, 'utf8')))
    } catch (_) {}
    // 2. newest last: the flat shard files, which overwrite on clash.
    try {
      for (const f of fs.readdirSync(dir).sort()) {
        if (!f.startsWith(`${stem}.w`) || !f.endsWith(ext)) continue
        try { Object.assign(out, JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) } catch (_) {}
      }
    } catch (_) {}
    return (this._legacyPw = (Object.keys(out).length ? out : null))
  }

  async start () {
    const auto = this.config.autoFill || {}
    // Start small, then ramp: hammering Aternos with 100 connections at once
    // is what triggered the IP block. We grow a few at a time and stop when
    // the server starts refusing players.
    const rawBotCount = Number(this.config.botCount)
    const botCount = Number.isFinite(rawBotCount) && rawBotCount > 0 ? rawBotCount : 100
    const rawMax = Number(auto.maxBots)
    // Allow large farms (1k+) when explicitly configured, but avoid runaway
    // defaults from sentinel botCount values. Resource guards still apply.
    // Power users on their own hardware can raise BOTFARM_MAX_BOTS_HARD_CAP.
    const hardMaxEnv = Number(process.env.BOTFARM_MAX_BOTS_HARD_CAP)
    const hardMax = Number.isFinite(hardMaxEnv) && hardMaxEnv >= 1 ? Math.floor(hardMaxEnv) : 10000
    const defaultMax = botCount > 10000 ? 1000 : botCount
    this.maxBots = Math.max(1, Math.min(Number.isFinite(rawMax) && rawMax > 0 ? rawMax : defaultMax, hardMax))
    this.targetCount = Math.min(auto.startBots || 8, this.maxBots)
    this.reserveSlots = auto.reserveSlots ?? 2
    this.growthPaused = false
    this.pauseReason = null

    // Free hosts (Aternos) publish their port as a DNS SRV record and rotate
    // it on every restart. Resolve it once here so every worker joins the
    // right port even after the server is restarted.
    const { resolveAddress } = require('./srv')
    const addr = await resolveAddress(this.config.host, this.config.port)
    this._resolved = addr // kept for status/inspection; workers get it directly

    const shards = this.shardNames(this.targetCount)
    const workerCount = shards.length
    const authBase = this.authBaseFor(this.config) // per-server credential store
    const dir = path.dirname(authBase)
    const stem = path.basename(authBase, path.extname(authBase))
    const ext = path.extname(authBase) || '.json'

    shards.forEach((names, id) => {
      // Per-shard password file so parallel workers never clobber each other;
      // /passwords merges them all back together.
      const authFile = path.join(dir, `${stem}.w${id}${ext}`)

      // Migrate credentials from the pre-switching store so bots keep the
      // password they already registered with. Sources, in priority order:
      //   1. the legacy flat shard file  (passwords.w0.json)
      //   2. the original single file    (passwords.json)
      // Without this, every server switch would look like a first join and the
      // bots would send /register again — which AuthMe rejects as "already
      // registered", leaving them stuck.
      try {
        if (!fs.existsSync(authFile)) {
          const legacy = this.readLegacyPasswords()
          if (legacy) {
            const mine = {}
            for (const n of names) if (legacy[n]) mine[n] = legacy[n]
            fs.writeFileSync(authFile, JSON.stringify(mine, null, 2))
          }
        }
      } catch (_) {}

      // Each worker gets its slice of the GLOBAL A* budget — forgetting this
      // would multiply pathfinding load by the worker count and lag harder.
      // host/port are the SRV-RESOLVED ones: workers must never re-resolve,
      // and an explicit port means "connect here directly".
      const workerConfig = {
        ...this.config,
        host: addr.host,
        port: addr.port,
        botCount: names.length,
        maxPathfindsPerSecond: Math.max(
          5,
          Math.round((this.config.maxPathfindsPerSecond || 40) / workerCount)
        )
      }

      // Worker lifecycle (launch + crash respawn) lives in launchWorker so a
      // crashed shard can be relaunched through the exact same wiring.
      this.launchWorker(id, names, workerConfig, authFile)
    })

    this.workersWanted = workerCount
    this.log.info(
      `[farm] starting with ${this.targetCount} of max ${this.maxBots} bots ` +
      `across ${workerCount} shards, join stagger ${this.config.joinDelayMs}ms per shard`
    )

    // Ramp-up loop: add more bots only while the server keeps accepting them.
    if (auto.enabled !== false) {
      const growMs = auto.growEveryMs ?? 30000
      this.growTimer = setInterval(() => this.maybeGrow(), growMs)
      if (this.growTimer.unref) this.growTimer.unref()
    }
  }

  onWorkerMessage (id, m) {
    switch (m.type) {
      case 'ready':
        this.shardCrashes.delete(id) // booted fine: a future crash starts counting fresh
        this.log.info(`[worker ${id}] up (${m.count} bots)`)
        break
      case 'status': {
        const sh = this.shards.get(id)
        if (sh) {
          // Workers push the expensive players roster only on tick 1 and every
          // 3rd tick; retain the last one so merged /players never sees a gap.
          if (m.status && m.status.players) sh.players = m.status.players
          else if (sh.players && m.status) m.status.players = sh.players
          sh.status = m.status
        }
        break
      }
      case 'log':
        this.log[m.level === 'warn' ? 'warn' : m.level === 'error' ? 'error' : 'info'](m.msg)
        break
      case 'logs':
        // Batched lines (one IPC message per ~100ms window instead of one per
        // line): reconnect storms and [tick] bursts used to flood the main
        // thread with messages that each cost a synchronous console.log —
        // exactly when the coordinator can least afford to block.
        for (const l of (m.lines || [])) {
          this.log[l.level === 'warn' ? 'warn' : l.level === 'error' ? 'error' : 'info'](l.msg)
        }
        break
      case 'leader-command':
        this.handleLeaderCommand(m.message, m.username)
        break
      case 'capacity':
        this.onServerFull(m.name, m.reason)
        break
      case 'commandResult': {
        // Resolve the promise created by command(); the shard echoes the key.
        const pending = this._pendingCommand && this._pendingCommand.get(m.key)
        if (pending) {
          clearTimeout(pending.timer)
          this._pendingCommand.delete(m.key)
          pending.resolve(m.result || { ok: false, error: 'empty result' })
        }
        break
      }
      case 'fanoutResult': {
        // One shard reporting how many of its bots actually acted. Feed it to
        // the collector waiting on this key (see _fanout).
        const pf = this._pendingFanout && this._pendingFanout.get(m.key)
        if (pf) pf.onShard(m.count)
        break
      }
    }
  }

  // The server refused a player. Pause growth — but leave a few slots free on
  // purpose so humans (you + Pana) can always get in.
  //
  // Two very different refusals arrive here:
  //   * "server is full"      -> there ARE free slots in principle; evict a few
  //                               of our newest bots so a human can take one.
  //   * "registrations capped"-> AuthMe's maxRegPerIp already refuses to CREATE
  //                               accounts from this IP. Evicting bots would only
  //                               throw away the ones that DO work, so we pause
  //                               growth and leave the roster alone.
  onServerFull (name, reason) {
    const text = String(reason || '')
    const regCap = /maximum\s+number\s+of\s+registrations|registration\s+(?:limit|quota)|too\s+many\s+registrations/i.test(text)
    if (this.growthPaused && this._pausedIsRegCap === regCap) return
    this.growthPaused = true
    this._pausedIsRegCap = regCap

    if (regCap) {
      // Short enough to render in the dashboard's status strip; the full
      // instructions are logged below.
      this.pauseReason = 'AuthMe registration quota reached — set maxRegPerIp: 0'
      this.log.warn(
        `[farm] AuthMe registration quota reached — growth paused at ${this.targetCount} bots. ` +
        'No new accounts can be created from this IP. Set "maxRegPerIp: 0" in ' +
        'plugins/AuthMe/config.yml (0 = unlimited) and /authme reload, then restart the farm.'
      )
      return
    }

    this.pauseReason = 'server is full'
    this.log.warn(`[farm] server is full (${text.slice(0, 60)}) — pausing growth at ${this.targetCount} bots`)

    // Free up `reserveSlots` slots by politely removing the newest bots, so a
    // human can always connect even at maximum fill.
    const reserve = this.reserveSlots || 0
    if (reserve <= 0) return
    this.buildIndexCache() // name -> global index, so "newest" means newest
    const newest = []
    for (const [id, sh] of this.shards) {
      for (const n of sh.names) newest.push({ id, n })
    }
    // Drop from the highest index downward (the most recently added bots).
    newest.sort((a, b) => this.idxOf(b.n) - this.idxOf(a.n))
    const perWorker = {}
    for (const { id, n } of newest.slice(0, reserve)) {
      const shard = this.shards.get(id)
      if (shard) {
        const i = shard.names.indexOf(n)
        if (i >= 0) shard.names.splice(i, 1)
      }
      ;(perWorker[id] = perWorker[id] || []).push(n)
    }
    for (const [id, names] of Object.entries(perWorker)) {
      this.workers.get(Number(id))?.postMessage({ type: 'drop', names })
    }
    this.targetCount = Math.max(0, this.targetCount - reserve)
    this.log.info(`[farm] freed ${reserve} slot(s) for humans; farm now holds ${this.targetCount} bots`)
  }

  // Global roster index for a name, used to drop the NEWEST bots first when
  // freeing slots for humans.
  //
  // This used to scrape digits out of the name (`bot7` -> 7), which produced
  // nonsense once names became random — `PrismPanda162` would sort as 162 and
  // we'd evict an arbitrary bot instead of the most recently added one.
  // Names are generated from their index (see names.js), so recompute it.
  idxOf (name) {
    if (this._idxCache && this._idxCache.has(name)) return this._idxCache.get(name)
    return Number(String(name).replace(/\D+/g, '')) || 0
  }

  // Build name -> global index for the whole roster in one pass. Cheaper and
  // actually correct: shards know their names, and shard s owns indices
  // s, s+W, s+2W, ... so the index is recoverable exactly.
  buildIndexCache () {
    const W = Math.max(1, this.shards.size)
    const cache = new Map()
    let next = 0
    // Walk in shard order, interleaving, mirroring shardNames()'s i % W rule.
    const lists = [...this.shards.values()].map(sh => sh.names)
    const maxLen = Math.max(0, ...lists.map(l => l.length))
    for (let i = 0; i < maxLen; i++) {
      for (let s = 0; s < W; s++) {
        const n = lists[s] && lists[s][i]
        if (n && !cache.has(n)) cache.set(n, next)
        next++
      }
    }
    this._idxCache = cache
    return cache
  }

  // Ramp the roster up a few bots at a time, but ONLY while the server keeps
  // accepting players and there's headroom left.
  maybeGrow () {
    if (!this.running || this.growthPaused) return
    if (this.targetCount >= this.maxBots) return

    const step = this.config.autoFill?.growStep ?? 4
    const next = Math.min(this.targetCount + step, this.maxBots)

    // Round-robin the new names across existing shards.
    //
    // ONE namesFor() pass, then index into it: nameAt(i) inside the loop
    // regenerated the whole 0..i prefix per step (O(n^2) over a growth ramp)
    // and left a memoized array behind for EVERY distinct count. namesFor is
    // prefix-stable (see the shardNames init), so all[i] is byte-identical to
    // the old nameAt(i).
    const workerCount = this.workers.size
    const perWorker = {}
    const all = namesFor(this.config, next)
    for (let i = this.targetCount; i < next; i++) {
      const w = i % workerCount
      ;(perWorker[w] = perWorker[w] || []).push(all[i])
    }

    for (const [id, extra] of Object.entries(perWorker)) {
      const shard = this.shards.get(Number(id))
      if (shard) shard.names.push(...extra)
      this.workers.get(Number(id))?.postMessage({
        type: 'grow',
        names: extra,
        staggerMs: this.config.autoFill?.growStaggerMs ?? 4000
      })
    }

    this.targetCount = next
    this.log.info(`[farm] growing to ${this.targetCount} bots (max ${this.maxBots})`)
    if (this.targetCount >= this.maxBots) {
      this.log.info('[farm] reached configured maximum')
    }
  }

  // ---- leader chat (single authority) --------------------------------------

  // `username` is whoever CHATTED — anyone on the whitelist may drive the
  // farm, not just the configured leader.
  handleLeaderCommand (message, username) {
    // Every shard hears the same chat line; dedup so it runs once.
    const now = Date.now()
    if (this._pendingLeader === message && now - (this._pendingLeaderAt || 0) < 3000) return
    this._pendingLeader = message
    this._pendingLeaderAt = now

    const prefix = this.config.chatCommandPrefix || '!'
    if (!message.startsWith(prefix)) return

    // Enforce the whitelist HERE (single authority) before touching any shard.
    if (!isAuthorized(this, username)) {
      this.log.warn(`[cmd] ignored "${message}" from unauthorized ${username}`)
      return
    }

    runLeaderCommand(this, message, username)
  }

  // ---- runLeaderCommand ctx interface --------------------------------------

  currentOrderLabel () { return this.globalOrder ? this.globalOrder.mode : 'idle' }

  isLeader (name) { return Boolean(name) && this.leaders.includes(name) }
  isTrusted (name) { return this.trust ? this.trust.isTrusted(name) : this.isLeader(name) }

  whitelistAdd (name) { const ok = this.trust ? this.trust.add(name) : false; if (ok) this.pushTrust(); return ok }
  whitelistRemove (name) { const ok = this.trust ? this.trust.remove(name) : false; if (ok) this.pushTrust(); return ok }
  whitelistList () { return this.trust ? this.trust.list() : this.leaders.slice() }

  who () {
    const out = []
    for (const sh of this.shards.values()) {
      const st = sh.status
      if (!st || !Array.isArray(st.bots)) continue
      for (const b of st.bots) if (b.online) out.push(b.name)
    }
    return out
  }

  // The coordinator only sees each shard's merged status, so it summarises the
  // swarm centroid from those positions.
  where () {
    const pts = []
    for (const sh of this.shards.values()) {
      const st = sh.status
      if (!st || !Array.isArray(st.bots)) continue
      for (const b of st.bots) if (b.online && b.pos) pts.push(b.pos)
    }
    if (!pts.length) return 'no bots online'
    const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length
    const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length
    const cz = pts.reduce((a, p) => a + p.z, 0) / pts.length
    let spread = 0
    for (const p of pts) spread = Math.max(spread, Math.hypot(p.x - cx, p.z - cz))
    return `${pts.length} bots centred at ${cx.toFixed(0)} ${cy.toFixed(0)} ${cz.toFixed(0)} (~${spread.toFixed(0)} blocks out)`
  }

  say (message) {
    // Exactly one shard, one bot, replies — round-robin across LIVE shards
    // (a dead worker's entry is removed on exit, so we never "speak" into it).
    const ids = [...this.workers.keys()]
    if (!ids.length) return
    const id = ids[this.saySeq++ % ids.length]
    this.workers.get(id)?.postMessage({ type: 'say', message })
  }

  // Which worker owns this bot name? Names are assigned round-robin by global
  // index (name i -> worker i % N), and every shard knows its own list, so we
  // look it up rather than re-deriving the rule.
  workerIdFor (name) {
    for (const [id, sh] of this.shards) {
      if (sh.names && sh.names.includes(name)) return id
    }
    return null
  }

  // Speak AS a specific named bot. If that bot isn't online we tell the shard
  // to fall back to any online bot, and report which one actually spoke.
  sayFrom (name, message) {
    const id = this.workerIdFor(name)
    const target = id === null ? [...this.shards.keys()][0] : id
    if (target === undefined) return { ok: false, error: 'no shards running' }
    this.workers.get(target)?.postMessage({ type: 'sayFrom', name, message })
    return { ok: true, name }
  }

  // Staggered broadcast from every online bot across every shard.
  //
  // Returns a PROMISE of the real number of bots that were told to speak,
  // summed across shards. The old version returned `opts.max * shards` — a
  // hardcoded guess that reported "40 scheduled" when only one bot was
  // actually online, which made a working feature look broken.
  sayAll (message, opts = {}) {
    return this._fanout('sayAll', { message, opts })
  }

  // Run a /command as one named bot. The shard answers with `commandResult`,
  // so we hand back a promise the API can await.
  command (name, command) {
    const id = this.workerIdFor(name)
    const target = id === null ? [...this.shards.keys()][0] : id
    if (target === undefined) return Promise.resolve({ ok: false, error: 'no shards running' })
    return new Promise(resolve => {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`
      this._pendingCommand = this._pendingCommand || new Map()
      this._pendingCommand.set(key, { resolve, timer: setTimeout(() => {
        this._pendingCommand.delete(key)
        resolve({ ok: false, error: 'no response from shard' })
      }, 5000) })
      this.workers.get(target)?.postMessage({ type: 'command', name, command, key })
    })
  }

  commandAll (command, opts = {}) {
    return this._fanout('commandAll', { command, opts })
  }

  // Fan a message out to every shard and resolve with the TOTAL number of bots
  // that actually acted, summed across all of them.
  //
  // Each shard answers with `fanoutResult` carrying the same correlation key,
  // mirroring how `command()` already collects a single shard's reply.
  //
  // A dead shard must NOT stall the response. Shards answer within a few
  // milliseconds (it's an in-process postMessage), so we resolve as soon as
  // everyone has replied, or at the deadline — whichever comes first. Without
  // the deadline, one wedged worker held up every broadcast for the full
  // timeout, which is exactly what a test caught.
  _fanout (type, payload) {
    // Live workers only: dead shards stay in this.shards (name-index math) but
    // must not be awaited — nothing answers for them, so including them made
    // EVERY order eat the full 1s deadline.
    const shards = [...this.workers.keys()]
    if (!shards.length) return Promise.resolve(0)

    const key = `${type}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    return new Promise(resolve => {
      let remaining = shards.length
      let total = 0
      let done = false

      const finish = () => {
        if (done) return
        done = true
        if (this._pendingFanout && this._pendingFanout.has(key)) {
          clearTimeout(this._pendingFanout.get(key).timer)
          this._pendingFanout.delete(key)
        }
        resolve(total)
      }
      const onShard = (count) => {
        total += Number.isFinite(count) ? count : 0
        if (--remaining <= 0) finish()
      }

      this._pendingFanout = this._pendingFanout || new Map()
      this._pendingFanout.set(key, { onShard, timer: setTimeout(finish, 1000) })

      for (const id of shards) {
        this.workers.get(id)?.postMessage({ type, key, ...payload })
      }
    })
  }

  // ---- orders ---------------------------------------------------------------

  broadcast (order) {
    this.globalOrder = order
    // Ship the protected list alongside every order so each worker's own
    // Farm (and its isFriendly check) stays in sync. `trusted` rides along for
    // the same reason: workers hold no TrustStore, but idle-rampage bots need
    // to know who is off-limits.
    const trusted = this.whitelistList()
    for (const w of this.workers.values()) {
      w.postMessage({ type: 'order', order, protectees: this.protectees, trusted })
    }
    return this.totalBots() // intent: every bot should obey, online or not
  }

  // Push the authorized-player list to every shard WITHOUT waiting for the next
  // order. Needed because a player added to the whitelist becomes protected
  // immediately — a bot mid-chase has to stand down on the spot, not at some
  // later broadcast.
  pushTrust () {
    const trusted = this.whitelistList()
    for (const w of this.workers.values()) {
      w.postMessage({ type: 'trust', trusted })
    }
    return trusted
  }

  // Orders accept ONE or MANY players.
  attack (...players) {
    const targets = players.flat().filter(Boolean)
    this.log.info(`[order] attack ${targets.join(', ')}`)
    return this.broadcast({ mode: 'attack', targets })
  }

  follow (...players) {
    const targets = players.flat().filter(Boolean)
    this.log.info(`[order] follow ${targets.join(', ')}`)
    return this.broadcast({ mode: 'follow', targets })
  }

  // NEW: guard one or more players.
  bodyguard (...players) {
    const targets = players.flat().filter(Boolean)
    this.log.info(`[order] bodyguard ${targets.join(', ')}`)
    this.protectees = targets.slice()
    return this.broadcast({ mode: 'bodyguard', targets })
  }

  // !build <structure> / POST /build — the coordinator plans the structure
  // at the leader's feet (from the merged shard view), slices it round-robin
  // across every online bot and broadcasts the job to all shards. Returns the
  // bot count, or { ok: false, error } for the command/HTTP layer.
  build (structure, origin) {
    const name = String(structure || '').toLowerCase()
    if (!STRUCTURE_NAMES.includes(name)) {
      return { ok: false, error: `unknown structure — try ${STRUCTURE_NAMES.join(', ')}` }
    }
    const at = origin && Number.isFinite(origin.x) && Number.isFinite(origin.y) && Number.isFinite(origin.z)
      ? origin
      : this.leaderOrigin()
    if (!at) return { ok: false, error: 'leader is not in view — stand where you want it built' }
    const prep = prepareOrder(name, at, this.who())
    if (!prep.ok) return prep
    this.log.info(`[order] build ${name}: ${prep.blocks} blocks across ${prep.bots} bots at ${prep.order.origin.x},${prep.order.origin.y},${prep.order.origin.z}`)
    return this.broadcast(prep.order)
  }

  // The configured leader's feet, from the merged player view.
  leaderOrigin () {
    const seen = this.playersSeen()
    for (const p of seen.players) {
      if (p.name !== this.config.leader || p.isBot || !p.pos) continue
      return { x: Math.floor(p.pos.x), y: Math.floor(p.pos.y), z: Math.floor(p.pos.z) }
    }
    return null
  }

  goto (x, y, z) {
    this.log.info(`[order] goto ${x} ${y} ${z}`)
    return this.broadcast({ mode: 'goto', coords: { x, y, z } })
  }

  // ---- formation / fun orders ----------------------------------------------

  come () {
    this.log.info('[order] come')
    return this.broadcast({ mode: 'come' })
  }

  scatter (dist) {
    const d = Number.isFinite(dist) ? Math.max(2, Math.min(64, dist)) : 12
    this.log.info(`[order] scatter ${d}`)
    return this.broadcast({ mode: 'scatter', dist: d })
  }

  circle (radius) {
    const r = Number.isFinite(radius) ? Math.max(2, Math.min(32, radius)) : 5
    this.log.info(`[order] circle r=${r}`)
    return this.broadcast({ mode: 'circle', radius: r })
  }

  hold () {
    this.log.info('[order] hold')
    return this.broadcast({ mode: 'hold' })
  }

  timedAction (mode, seconds) {
    const secs = Math.max(1, Math.min(120, Number.isFinite(seconds) ? seconds : 8))
    this.log.info(`[order] ${mode} ${secs}s`)
    return this.broadcast({ mode, until: Date.now() + secs * 1000 })
  }

  jump (seconds) { return this.timedAction('jump', seconds) }
  dance (seconds) { return this.timedAction('dance', seconds) }

  persona (type) {
    this.personaOverride = type
    this.log.info(`[order] persona ${type}`)
    return this.broadcast({ mode: 'persona', persona: type })
  }

  // Flip IDLE RAMPAGE on/off, or set the detection radius. Same shape as the
  // Farm's version, but pushed to every shard itself rather than riding along
  // with an order — there may BE no order, and a toggle should not have to wait
  // for one to take effect.
  // Effective idle-rampage settings: config defaults merged with the live
  // override !aggression writes. Single source of truth for the command, the
  // HTTP route and status() — three readers that must never disagree about
  // whether the swarm is currently hostile.
  aggressionState () {
    const base = (this.config && this.config.aggression) || {}
    const live = { ...base, ...(this.aggroOverride || {}) }
    return {
      on: live.enabled !== false,
      radius: Number.isFinite(live.radius) ? live.radius : 26,
      maxPursueMs: Number.isFinite(live.maxPursueMs) ? live.maxPursueMs : 25000
    }
  }

  aggression (mode, radius) {
    const cur = this.aggressionState()
    if (mode === 'status') {
      return cur.on
        ? `on, radius ${cur.radius}, re-target every ${Math.round(cur.maxPursueMs / 1000)}s`
        : 'off (bots follow you when idle)'
    }
    const next = { ...cur }
    if (mode === 'off') {
      next.on = false
    } else {
      next.on = true
      // Clamped: a radius bigger than the view distance just wastes CPU on
      // scans that can never find anyone.
      if (Number.isFinite(radius) && radius > 0) next.radius = Math.min(128, radius)
    }
    const override = { enabled: next.on, radius: next.radius, maxPursueMs: next.maxPursueMs }
    this.aggroOverride = override
    this.log.info(`[order] aggression ${mode}${Number.isFinite(radius) && radius > 0 ? ` r=${next.radius}` : ''}`)
    for (const w of this.workers.values()) w.postMessage({ type: 'aggro', aggroOverride: override })
    return this.totalBots()
  }

  unguard (...players) {
    const drop = players.flat().filter(Boolean)
    if (!drop.length) { this.log.info('[order] unguard all'); this.protectees = []; return this.broadcast(null) }
    this.protectees = this.protectees.filter(p => !drop.includes(p))
    this.log.info(`[order] unguard ${drop.join(', ')}`)
    if (!this.protectees.length) return this.broadcast(null)
    return this.broadcast({ mode: 'bodyguard', targets: this.protectees.slice() })
  }

  stop () {
    this.log.info('[order] stop')
    this.protectees = []
    return this.broadcast(null)
  }

  totalBots () {
    let n = 0
    for (const sh of this.shards.values()) n += sh.names.length
    return n
  }

  onlineCount () {
    let n = 0
    for (const sh of this.shards.values()) {
      if (!sh.status) continue
      for (const b of sh.status.bots) if (b.online) n++
    }
    return n
  }

  // ---- merged status for the API / dashboard --------------------------------

  status () {
    const now = Date.now()
    if (this._statusCache && (now - this._statusCacheAt) < 1000) return this._statusCache
    const bots = []
    for (const sh of this.shards.values()) {
      if (sh.status) bots.push(...sh.status.bots)
    }
    const st = {
      server: `${this.config.host}:${this.config.port}`,
      // Aternos and friends publish their real port via DNS SRV and rotate it
      // on every restart, so this often differs from the configured 25565.
      resolved: this._resolved ? `${this._resolved.host}:${this._resolved.port}` : null,
      // Lean projection (see leanOrder): /status consumers only read
      // mode/target; the full build plan must not ride every response.
      order: leanOrder(this.globalOrder),
      wanted: this.targetCount ?? this.maxBots ?? this.config.botCount,
      maxBots: this.maxBots ?? this.config.botCount,
      growthPaused: Boolean(this.growthPaused),
      // Why growth stopped ("server is full" vs AuthMe's registration quota),
      // so the dashboard can say WHICH fix applies instead of a dead pill.
      pauseReason: this.pauseReason || null,
      online: this.onlineCount(),
      shards: this.workers.size,
      // Idle-rampage state, so the dashboard can show it and flip it without
      // parsing the human-readable `!aggression status` string.
      aggression: this.aggressionState(),
      // Engine-room snapshot: merged from every shard's own measurement.
      perf: this.perf(),
      // Hive-brain state, merged across shards.
      brain: this.brainInfo(),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      bots
    }
    this._statusCache = st
    this._statusCacheAt = Date.now()
    return st
  }

  // One glance at the whole engine room: worker health, the worst/average
  // shard tick cost, fleet-wide joins/kicks and the coordinator's own memory.
  // Every field is summed/maxed from the per-shard perf() that rides status.
  perf () {
    const mem = process.memoryUsage()
    let tickSum = 0
    let tickWorst = 0
    let withPerf = 0
    let joins = 0
    let kicks = 0
    let rejections = crashStats().rejections
    let online = 0
    for (const sh of this.shards.values()) {
      const p = sh.status && sh.status.perf
      if (!p) continue
      withPerf++
      tickSum += p.tickAvgMs || 0
      if ((p.tickAvgMs || 0) > tickWorst) tickWorst = p.tickAvgMs
      joins += p.joins || 0
      kicks += p.kicks || 0
      rejections += p.rejections || 0
      online += p.online || 0
    }
    return {
      workers: this.workers.size,
      workersWanted: this.workersWanted,
      shardCrashes: [...this.shardCrashes.values()].reduce((a, b) => a + b, 0),
      online,
      wanted: this.targetCount ?? this.maxBots ?? this.config.botCount,
      tickAvgMs: Math.round((withPerf ? tickSum / withPerf : 0) * 100) / 100,
      tickWorstMs: Math.round(tickWorst * 100) / 100,
      joins,
      kicks,
      rejections,
      heapMB: Math.round(mem.heapUsed / 1048576),
      rssMB: Math.round(mem.rss / 1048576),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000)
    }
  }

  // Merged hive-brain view across shards (workers push their own brain
  // status on the slow cadence).
  brainInfo () {
    let answered = 0
    let failed = 0
    let queue = 0
    let cooling = 0
    let shards = 0
    let enabled = false
    let lastError = null
    for (const sh of this.shards.values()) {
      const b = sh.status && sh.status.brain
      if (!b) continue
      shards++
      if (b.enabled) enabled = true
      answered += b.answered || 0
      failed += b.failed || 0
      queue += b.queue || 0
      if (b.state === 'cooling') cooling++
      if (!lastError && b.lastError) lastError = b.lastError
    }
    return { enabled, shards, cooling, queue, answered, failed, lastError }
  }

  // !ai <prompt>: hand the line to exactly ONE shard (round-robin), so one
  // bot speaks — not one bot per shard.
  ai (prompt, who) {
    const ids = [...this.workers.keys()]
    if (!ids.length) return { ok: false, error: 'no shards online' }
    const id = ids[this.saySeq++ % ids.length]
    this.workers.get(id).postMessage({ type: 'ai', prompt, who })
    return 1
  }

  // !brain / dashboard on|off: flip every shard's hive brain live.
  brainToggle (on) {
    let n = 0
    for (const w of this.workers.values()) {
      w.postMessage({ type: 'brain', enabled: Boolean(on) })
      n++
    }
    return n
  }

  // Whole-server player roster, merged from every shard.
  //
  // The server-list ping only returns a SAMPLE (~12 names), so it can never
  // enumerate a full server. Each shard instead reports the players its own
  // bots can actually see; unioning those gives the real roster.
  playersSeen () {
    const map = new Map()
    for (const sh of this.shards.values()) {
      const list = sh.status && sh.status.players
      if (!Array.isArray(list)) continue
      for (const p of list) {
        if (!p || !p.name) continue
        const prev = map.get(p.name)
        if (prev) {
          // Prefer whichever observation is most recent, and remember that
          // more than one shard had eyes on this player.
          prev.seenBy += p.seenBy || 1
          if (p.pos) prev.pos = p.pos
          continue
        }
        map.set(p.name, { ...p, seenBy: p.seenBy || 1 })
      }
    }
    const all = [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
    // One counting pass instead of a throwaway filter() array — this runs on
    // every /players poll (dashboard hits it every 5s) and on status merges.
    let botCount = 0
    for (const p of all) { if (p.isBot) botCount++ }
    return {
      at: Date.now(),
      total: all.length,
      humans: all.length - botCount,
      bots: botCount,
      players: all
    }
  }

  // Merged AuthMe passwords from every shard file.
  get auth () {
    const base = this.authBaseFor(this.config)
    const dir = path.dirname(base)
    const stem = path.basename(base, path.extname(base))
    const ext = path.extname(base) || '.json'
    const out = {}
    for (let id = 0; id < this.workers.size; id++) {
      try {
        Object.assign(out, JSON.parse(fs.readFileSync(path.join(dir, `${stem}.w${id}${ext}`), 'utf8')))
      } catch (_) {}
    }
    return { all: () => out }
  }

  disconnectAll () {
    this.running = false
    try { clearInterval(this.growTimer) } catch (_) {}
    for (const w of this.workers.values()) {
      try { w.postMessage({ type: 'shutdown' }) } catch (_) {}
    }
    setTimeout(() => {
      for (const w of this.workers.values()) w.terminate().catch(() => {})
    }, 900)
  }

  // -------------------------------------------------------------------------
  // Runtime server switching.
  //
  // Workers receive the server inside `workerData` at spawn time, so a switch
  // can't be a message — the whole pool has to be torn down and rebuilt with
  // fresh config. That also cleanly drops every existing connection, so no bot
  // is ever left hanging onto the old server.
  //
  // Credentials are per-server (see authBaseFor), so switching never leaks the
  // old server's AuthMe password into the new one.
  // -------------------------------------------------------------------------
  async setServer ({ host, port, version } = {}) {
    const h = String(host ?? this.config.host ?? '').trim()
    const p = Number(port ?? this.config.port)

    if (!h) return { ok: false, error: 'host is required' }
    if (!/^[A-Za-z0-9._-]+$/.test(h)) {
      return { ok: false, error: 'host may only contain letters, digits, dot, dash and underscore' }
    }
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      return { ok: false, error: 'port must be an integer between 1 and 65535' }
    }

    const changed = h !== this.config.host || p !== this.config.port ||
      (version !== undefined && version !== this.config.version)
    if (!changed) return { ok: true, unchanged: true, host: h, port: p, version: this.config.version }

    this.log.info(`[farm] switching server -> ${h}:${p} (version ${version || 'auto'})`)

    // 1. Tear the pool down. `running` stays true so the workers we are about
    //    to spawn don't immediately abort, but we stop the growth loop first.
    try { clearInterval(this.growTimer) } catch (_) {}
    for (const w of this.workers.values()) {
      try { w.removeAllListeners('exit'); w.terminate().catch(() => {}) } catch (_) {}
    }
    this.workers.clear()
    this.shards.clear()
    this._idxCache = null
    this.growthPaused = false
    this.pauseReason = null

    // 2. Apply the new target. An empty/undefined version means "let mineflayer
    //    auto-detect", which is the safest default for an unknown server.
    this.config.host = h
    this.config.port = p
    this.config.version = version ? String(version).trim() : null

    // 3. Persist so a restart reconnects to the NEW server, not the old one.
    this.persistServer()

    // 4. Rebuild the pool against the new target.
    this.startedAt = Date.now()
    await this.start()

    return {
      ok: true,
      host: h,
      port: p,
      version: this.config.version || 'auto',
      shards: this.workers.size,
      targetCount: this.targetCount
    }
  }

  // Write host/port/version back into config.json (leaving every other key
  // untouched) so the change survives a restart.
  persistServer () {
    try {
      const file = path.join(__dirname, '..', 'config.json')
      const cur = JSON.parse(fs.readFileSync(file, 'utf8'))
      cur.host = this.config.host
      cur.port = this.config.port
      if (this.config.version !== undefined) cur.version = this.config.version
      fs.writeFileSync(file, JSON.stringify(cur, null, 2) + '\n')
      this.log.info(`[farm] saved ${this.config.host}:${this.config.port} to config.json`)
    } catch (err) {
      this.log.warn(`[farm] could not persist server change: ${err.message}`)
    }
  }
}

module.exports = { Coordinator, respawnDelayFor }
