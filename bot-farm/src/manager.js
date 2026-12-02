'use strict'

const mineflayer = require('mineflayer')
const { pathfinder, Movements } = require('mineflayer-pathfinder')
const behavior = require('./behavior')
const { runLeaderCommand, isAuthorized, COMMANDS } = require('./commands')
const { prepareOrder, STRUCTURE_NAMES } = require('./build')
const { crashStats } = require('./guard')
const { Brain, fallbackLine, tacticalFallback, orderSystemPrompt, commandUsages, parseCommand, ackLine } = require('./brain')
const { ProxyPool } = require('./tunnel')
const { AuthStore, matchAuthPrompt, matchRegistrationCap } = require('./auth')
const { namesFor, isOwnBot } = require('./names')
const { TrustStore } = require('./trust')

class Farm {
  constructor (config, log = console, opts = {}) {
    this.config = config
    this.log = log
    // Sharding: when opts.names is set this Farm only owns that subset of
    // bots (one worker thread = one core = one shard). Otherwise it owns all.
    this.shardNames = Array.isArray(opts.names) ? opts.names : null
    this.workerId = opts.workerId ?? null
    // When set (worker mode) leader "!" commands are forwarded to the
    // coordinator instead of being executed locally, so only ONE authority
    // answers the leader and orders fan out to every shard exactly once.
    this.onLeaderCommand = opts.onLeaderCommand || null
    this.bots = new Map()      // name -> mineflayer bot instance
    this.pathfinding = new Set() // bots currently holding a pathfinder goal
    this.globalOrder = null    // { mode, targets, coords } applied to every bot
    // Friendly players the swarm must never attack: the leader(s) plus anyone
    // currently under bodyguard protection.
    this.leaders = [config.leader, ...(config.leaders || [])].filter(Boolean)
    this.protectees = []
    // Authorized players pushed down from the coordinator in worker mode (the
    // coordinator owns the TrustStore; a shard only needs to know WHO is
    // off-limits to idle-rampage bots). Null = consult the trust store instead.
    this.trusted = null
    // Persistent whitelist of extra players allowed to drive the farm. In
    // worker mode the COORDINATOR owns the store (single authority) and this
    // Farm just forwards commands upward, so it has none.
    this.trust = this.onLeaderCommand
      ? null
      : new TrustStore(opts.trustFile || (config.trustFile || './whitelist.json'), this.leaders, log)
    // protectee name -> { attacker, at }: who last hurt a bodyguarded player.
    // Populated from the `entityHurt` event (damage_event gives us the SOURCE),
    // which is what lets bodyguards retaliate against a specific player —
    // including the leader, whom nearestHostile would otherwise never flag.
    this.vipThreats = new Map()
    this.pfWindowStart = 0     // A* rate limiter window (see behavior.js)
    this.pfCount = 0
    // Perf counters (see perf() / !perf / /perf): EMA of the synchronous
    // cost of one tick slice, plus lifetime join/kick tallies.
    this._tickEmaMs = 0
    this._tickLastBots = 0
    this.stats = { joins: 0, kicks: 0 }
    // The hive brain: ONE shared Cloud AI connection speaking for this shard's
    // bots (see brain.js). Plus the chat bookkeeping around it.
    this.brain = new Brain(this.config, this.log)
    this._chatLog = []        // recent chat lines, for the model's context
    this._botAiAt = new Map() // bot name -> last time it spoke via the brain
    this._lastAiAt = 0        // swarm-wide spacing between chat replies
    this._lastTacticalAt = 0  // swarm-wide spacing between battle shouts
    this._lastChatSeen = null // dedup: every bot sees every chat line
    // Auth matcher results are a pure function of the text, and every bot on
    // this shard receives the same line — a small ring of recent results turns
    // 20 identical regex passes per chat line into ~1 (see the 'message'
    // handler; this is the farm's highest-frequency event on busy servers).
    this._authRing = []
    // Roster-change version + cached name->index map for `circle` orders
    // (behavior.ringSlot) — rebuilt only when this counter changes.
    this._botsVersion = 0
    this._ringMap = null
    this._ringMapV = -1
    // Shared build-plan Sets: broadcast() applies the SAME order object to
    // every bot, so plan/ground -> Set conversion happens once, not 120×.
    this._buildSets = new WeakMap()
    this._lastInterpAt = 0    // spacing between plain-speech order attempts
    this._nextAmbientAt = Date.now() + 30000 + Math.random() * (this.brain.ambientEveryMs || 90000)
    // Interpreter prompt, built ONCE from the real command table so it can
    // never drift from what the parser accepts.
    this._interpPrompt = orderSystemPrompt(commandUsages(COMMANDS))
    this.running = true
    this.startedAt = Date.now()
    // Reconnect bookkeeping: roster of names this shard is responsible for,
    // plus guards so a retry storm can't double-connect the same bot.
    this.roster = []
    this.spawning = new Set()    // names currently connecting
    this.attempts = new Map()    // name -> consecutive failed attempts
    this.nextAttemptAt = new Map() // name -> earliest next retry (ms)
    this._throttleUntil = new Map() // name -> ms timestamp; server asked us to slow down
    this.spawnedOnce = new Set() // names that have joined at least once
    this.onCapacity = opts.onCapacity || null // fired when the server says "full"
    this.proxyPool = new ProxyPool(config, log)
    // Stable per-bot passwords for AuthMe-style /register + /login.
    // Each shard writes its OWN file so parallel workers never clobber each
    // other (the coordinator merges them for the /passwords endpoint).
    // config.auth.password pins ONE password for the whole fleet; without it
    // each bot gets its own random secret stored in the password file.
    this.auth = new AuthStore(opts.authFile || config.auth?.file || './passwords.json', log, config.auth?.password)

    // One shared brain loop for the whole shard.
    //
    // Rather than ticking every bot in a single 200 ms burst, we tick a small
    // slice of them every tickIntervalMs. With 4 buckets at 50 ms each bot is
    // still visited once per 200 ms (unchanged responsiveness), but the CPU
    // work is spread across 4 slices instead of one spike — that's the
    // difference between a smooth event loop and the stuttering that shows up
    // as 1-bar ping on the server.
    this.tickBuckets = Math.max(1, Math.min(config.tickBuckets || 4, 10))
    this._tickPhase = 0
    const tickIntervalMs = Math.max(20, Math.floor((config.tickEveryMs || 200) / this.tickBuckets))
    this.tickTimer = setInterval(() => this.tickAll(), tickIntervalMs)
    if (this.tickTimer.unref) this.tickTimer.unref()
  }

  tickAll () {
    // Stagger across the interval instead of hammering every bot in one burst.
    // With 250 bots, doing them all in the same 200 ms slice produces a CPU
    // spike (and a GC spike) 5x/second — exactly the "everything feels laggy"
    // symptom. Each bot keeps its own 200 ms cadence, but their phases are
    // spread evenly across the window, so any given slice only touches the
    // slice of bots whose turn it is.
    const t0 = Date.now()
    const bucketCount = this.tickBuckets || 1
    const bucket = this._tickPhase = (this._tickPhase + 1) % bucketCount
    let i = 0
    let ticked = 0
    for (const bot of this.bots.values()) {
      if ((i++ % bucketCount) !== bucket) continue
      if (!bot.entity) continue
      const st = bot._farm
      if (st && st._ticking) continue // previous async tick still running; avoid overlap
      if (st) st._ticking = true
      ticked++
      behavior.tick(this, bot).catch(err => {
        const nowE = Date.now()
        // Rate-limit identical failures: a persistently throwing tick would
        // otherwise emit one line per bot per 200ms slice — a log storm that
        // blocks the very thread serving status/dashboard during an incident.
        if (st && nowE - (st._tickErrAt || 0) < 5000) return
        if (st) st._tickErrAt = nowE
        this.log.warn(`[tick] ${st ? st.name : '?'}: ${err.message}`)
      }).finally(() => { if (st) st._ticking = false })
    }

    // Prune finished/idle goals from the set. Iterate without copying the Set
    // (the old [...this.pathfinding] allocated a fresh array every tick).
    for (const bot of this.pathfinding) {
      const s = bot._farm
      if (!s || !bot.entity || s.mode === 'idle' || !bot.pathfinder.isMoving()) {
        if (s && s.mode === 'idle') { s.moving = false; s.goalSig = null }
        this.pathfinding.delete(bot)
      }
    }

    // Measure the SYNCHRONOUS cost of the slice (dispatch + pruning): that is
    // what this loop occupies the event loop with. Exponential moving average
    // so one slow slice (GC) doesn't spike the reading, and !perf can answer
    // "is the farm CPU-bound?" without attaching a profiler.
    const dt = Date.now() - t0
    this._tickEmaMs = this._tickEmaMs ? this._tickEmaMs * 0.9 + dt * 0.1 : dt
    this._tickLastBots = ticked

    // SELF-PROMPTED SPEECH: every ~ambientEveryMs one bot says something on
    // its own initiative (see _ambientSpeak). A cheap Date compare here; the
    // model call itself is fire-and-forget.
    if (this.brain.enabled && Date.now() >= this._nextAmbientAt) {
      this._nextAmbientAt = Date.now() + this.brain.ambientEveryMs * (0.7 + Math.random() * 0.6)
      this._ambientSpeak().catch(() => {})
    }
  }

  names () {
    if (this.shardNames) return this.shardNames.slice() // worker thread: own slice only
    return namesFor(this.config, this.config.botCount)
  }

  onlineCount () {
    let n = 0
    for (const b of this.bots.values()) if (b.entity) n++
    return n
  }

  // -------------------------------------------------------------------------
  // Spawning / reconnecting
  // -------------------------------------------------------------------------

  async start () {
    const names = this.names()
    this.roster = names
    this.log.info(`[farm] spawning ${names.length} bots -> ${this.config.host}:${this.config.port} (protocol ${this.config.version || 'auto'})`)
    for (let i = 0; i < names.length; i++) {
      this.queueSpawn(names[i], 0, i * this.config.joinDelayMs)
    }

    // Top-up loop: keeps pushing toward the FULL roster. Servers like Aternos
    // often accept ~60 connections then throttle/kick the rest; without this
    // the farm would sit at 60 forever instead of climbing back to 100.
    const topUpMs = this.config.reconnect.topUpMs ?? 15000
    this.topUpTimer = setInterval(() => this.topUp(), topUpMs)
    if (this.topUpTimer.unref) this.topUpTimer.unref()
  }

  // Single funnel for every (re)connect. The name stays marked "in flight"
  // (this.spawning) for the ENTIRE delay window, so start(), topUp() and
  // scheduleRespawn() can never race and open two connections for one bot.
  queueSpawn (name, attempt, delay) {
    if (!this.running) return false
    if (this.bots.has(name) || this.spawning.has(name)) return false
    this.spawning.add(name)
    this.nextAttemptAt.set(name, Date.now() + delay)
    setTimeout(() => {
      if (!this.running) { this.spawning.delete(name); return }
      this.spawn(name, attempt).catch(err => {
        // A rejection outside spawn()'s normal leave-paths would strand the
        // name in `spawning` forever (queueSpawn refuses to re-queue it) —
        // that slot would silently never come back. Free it and requeue with
        // the usual backoff; queueSpawn's in-flight guard prevents doubles.
        this.log.warn(`[spawn] ${name}: ${err && err.message}`)
        this.spawning.delete(name)
        this.scheduleRespawn(name, attempt + 1)
      })
    }, delay)
    return true
  }

  // Fill any roster slot that isn't currently occupied by a live or
  // connecting bot, respecting each bot's own backoff window.
  topUp () {
    if (!this.running) return
    if (this.config.reconnect && this.config.reconnect.enabled === false) return
    // Resource guard: under memory pressure, skip spawning to avoid OOM/crash loops.
    const mem = process.memoryUsage()
    const heapLimit = Math.max(256 * 1024 * 1024, (this.config.maxHeapMB || 1536) * 1024 * 1024)
    if (mem.heapUsed > heapLimit * 0.9) {
      this.log.warn(`[topup] skipped: heap ${(mem.heapUsed/1048576).toFixed(0)}MB > 90% of ${Math.round(heapLimit/1048576)}MB limit`)
      return
    }
    const maxQueued = this.config.reconnect.maxConcurrentJoins ?? 6
    let queued = 0
    for (const name of this.roster) {
      if (queued >= maxQueued) break
      // Randomise so a wave of retries doesn't re-trigger the throttle.
      if (this.queueSpawn(name, this.attempts.get(name) || 0, Math.floor(Math.random() * 3000))) {
        queued++
      }
    }
    if (queued > 0) {
      this.log.info(`[topup] re-queued ${queued} bot(s); online ${this.onlineCount()}/${this.roster.length}`)
    }
  }

  // Add MORE names to this shard's roster at runtime ("unlimited bots until
  // the server is full"). Jittered so growth never looks like a burst.
  grow (names, staggerMs = 4000) {
    let added = 0
    for (const name of names) {
      if (this.roster.includes(name)) continue
      this.roster.push(name)
      this.queueSpawn(name, 0, added * staggerMs + Math.floor(Math.random() * staggerMs))
      added++
    }
    if (added) this.log.info(`[grow] roster now ${this.roster.length} (+${added})`)
    return added
  }

  // Drop a name from the roster entirely (stop retrying it).
  drop (name) {
    const i = this.roster.indexOf(name)
    if (i >= 0) this.roster.splice(i, 1)
    const bot = this.bots.get(name)
    if (bot) { try { bot.quit() } catch (_) {} this.bots.delete(name) }
    this.spawning.delete(name)
    // Retired names must not leave bookkeeping behind: attempts/nextAttemptAt/
    // spawnedOnce/_botAiAt were previously only cleared on a SUCCESSFUL spawn,
    // so grow/drop churn accumulated entries for every name ever used.
    this._botsVersion++
    this.attempts.delete(name)
    this.nextAttemptAt.delete(name)
    this._throttleUntil.delete(name)
    this.spawnedOnce.delete(name)
    this._botAiAt.delete(name)
  }

  scheduleRespawn (name, attempt) {
    if (!this.running || !this.config.reconnect.enabled) return
    const { initialDelayMs, maxDelayMs } = this.config.reconnect
    // Cap the exponent hard: a bot must always be able to catch up, so a
    // failed bot retries every ~10s..80s, never minutes.
    const growth = Math.pow(2, Math.min(attempt, 3))
    const jitter = Math.floor(Math.random() * initialDelayMs * 0.5)
    let delay = Math.min(initialDelayMs * growth, maxDelayMs) + jitter
    const throttleUntil = this._throttleUntil.get(name) || 0
    if (throttleUntil > Date.now()) {
      delay = Math.max(delay, throttleUntil - Date.now() + Math.floor(Math.random() * 1500))
    }
    // 'end' already fired, so this name is offline and safe to re-queue.
    this.spawning.delete(name)
    this.queueSpawn(name, attempt, delay)
  }

  async spawn (name, attempt) {
    if (!this.running) return

    // --- pick a proxy (or direct connection) --------------------------------
    let proxy = null
    let tunnel = null
    try {
      proxy = this.proxyPool.assign(name, attempt)
      // Public proxy lists are mostly dead entries, and the local tunnel
      // resolves even when the upstream proxy is dead - so a bot could loop
      // on the same broken proxy forever while the catch below never fires.
      // After 3 proxy-side connection failures, give the bot an honest
      // direct attempt (works up to the same-IP wall) instead.
      if (proxy && this.config.proxies.fallbackToDirect && attempt >= 3) proxy = null
      if (proxy) tunnel = await this.proxyPool.tunnelFor(proxy)
    } catch (err) {
      this.log.warn(`[proxy] ${name}: ${err.message}`)
      if (!this.config.proxies.fallbackToDirect) {
        this.scheduleRespawn(name, attempt + 1)
        this.spawning.delete(name)
        return
      }
      proxy = null
      tunnel = null
    }

    // --- create the bot -----------------------------------------------------
    // "No Direct": with proxies enabled, an empty/missing proxy pool (or any
    // other path that leaves us without a tunnel) must never degrade into a
    // direct connection from our own IP - the bot just requeues instead.
    if (this.config.proxies.enabled && !tunnel) {
      this.log.warn(`[proxy] ${name}: no proxy tunnel available - requeueing (no direct connections allowed)`)
      this.spawning.delete(name)
      this.scheduleRespawn(name, attempt + 1)
      return
    }
    let bot
    try {
      bot = mineflayer.createBot({
        host: tunnel ? '127.0.0.1' : this.config.host,
        port: tunnel ? tunnel.port : this.config.port,
        username: name,
        auth: 'offline',                      // "cracked": no Mojang auth, just a username
        version: this.config.version || undefined,
        viewDistance: this.config.viewDistance ?? 6, // keep chunk load tiny: 100 bots x 10-chunk views melt Aternos
        hideErrors: true,
        checkTimeoutInterval: 30000
      })
    } catch (err) {
      this.log.warn(`[spawn] ${name}: ${err.message}`)
      this.scheduleRespawn(name, attempt + 1)
      this.spawning.delete(name)
      return
    }

    bot._farm = {
      name,
      mode: 'idle',
      target: null,
      coords: null,
      build: null, // !build job state (behavior.js doBuild); null = no job
      moving: false,
      goalSig: null,
      nextAttackAt: 0,
      nextStrafeAt: 0,
      strafeLeft: false,
      nextLookAt: 0, // faceTarget() rate limit (20Hz, see behavior.js)
      // Humanized aim state (behavior.js faceTarget): the eased aim point,
      // which target it belongs to, and the hand-wobble offset it chases.
      aimPt: null,
      aimFor: null,
      wobAt: 0,
      wob: null,
      // Line-of-sight cache: `losOk === false` means a wall is between this
      // bot and its target, so swinging is suppressed (100ms freshness).
      losAt: 0,
      losOk: null,
      nextEquipCheckAt: 0,
      blocked: false,
      lastPos: null,
      lastCheckAt: 0,
      // --- unstuck watchdog state (behavior.js) -----------------------------
      forwardIntent: false,   // we are TRYING to move (watchdog cares)
      jumpHeld: false,        // WE are holding jump (vs the pathfinder)
      strafeHeld: false,      // WE are holding a strafe
      unstuckLevel: 0,        // 0 = free, 1 = hop, 2 = strafe-hop, 3 = shuffle
      unstuckSince: 0,        // when the bot first stopped making progress
      unstuckPos: null,       // last sampled position
      unstuckAt: 0,           // when we last sampled
      unstuckRecoverUntil: 0, // keep jumping/strafing until then
      unstuckStrafe: false,   // which side we shuffle to
      unstuckYaw: 0,          // heading for the level-3 shuffle
      unstuckHopAt: 0,        // level-3 jump pulse timer
      unstuckHopUntil: 0,
      proxy: proxy ? proxy.raw : 'direct',
      // --- autonomous brain state (behavior.js) -----------------------------
      persona: this.personaOverride || behavior.personaFor(name), // guard | wanderer | scout | hunter
      ai: null,                            // current AI goal { kind, ... }
      threat: null,                        // username we're defending against
      threatUntil: 0,                      // self-defense window (ms)
      targets: null,                       // list of players in the current order
      vip: null,                           // bodyguard: who we're assigned to
      guardTarget: null,                   // bodyguard: who we're currently engaging
      until: 0,                            // timed emote expiry (!jump / !dance)
      personaType: null,
      authLastAt: 0,                       // auth-prompt answer rate limit
      nextThinkAt: Date.now() + Math.random() * 4000, // stagger first decisions
      lastHealth: 20,
      goalInFlight: false, // our own path-state flag (pathfinder.goal doesn't exist)
      goalSetAt: 0
    }
    this.bots.set(name, bot)
    this._botsVersion++ // ringSlot index cache sees the new insertion order
    this.spawning.delete(name) // registered: topUp now sees it as occupied
    bot.loadPlugin(pathfinder)

    bot.once('spawn', () => {
      this.attempts.delete(name) // successful join resets the backoff
      this.nextAttemptAt.delete(name)
      this._throttleUntil.delete(name)
      this.spawnedOnce.add(name)
      this.log.info(`[join] ${name} joined (via ${bot._farm.proxy})`)
      this.stats.joins++
      try {
        const mov = new Movements(bot)
        mov.canDig = Boolean(this.config.allowDigging)
        mov.allowSprinting = true
        mov.allowParkour = true
        mov.allowEntityDetection = true // path around other bots/entities
        // With canDig on, the A* may cut a shortcut through anything
        // diggable — including blocks an active !build has planned.
        // exclusionAreasBreak entries add cost, and safeToBreak (movements.js)
        // refuses to break a block whose cost is >= 100. findSource/placement
        // still dig and stand on their own terms; this only constrains
        // PATHFINDER digging while a build plan is live.
        mov.exclusionAreasBreak.push(block => {
          const planned = bot._farm && bot._farm.build && bot._farm.build.planned
          if (!planned) return 0
          const pos = block.position
          return planned.has(pos.x + ',' + pos.y + ',' + pos.z) ? 100 : 0
        })
        bot.pathfinder.setMovements(mov)
        // A* runs synchronously per bot; tiny time slices + hard search caps
        // keep 100 bots from freezing the event loop (the "1 bar of lag").
        bot.pathfinder.thinkTimeout = this.config.pathfinderThinkTimeoutMs ?? 1500
        bot.pathfinder.tickTimeout = this.config.pathfinderTickTimeoutMs ?? 5
        bot.pathfinder.searchRadius = this.config.pathfinderSearchRadius ?? 32
      } catch (_) {}
      this.authenticate(bot, name) // satisfy AuthMe-style /register + /login
      this.applyOrder(bot) // catch up with any running order
    })

    bot.on('chat', (username, message) => this.onChat(bot, username, message))

    // AUTHME: answer the plugin when it ASKS in chat, rather than only firing
    // blindly after a delay. `message` (unlike `chat`) also carries system and
    // plugin output, which is where /login and /register prompts usually live.
    bot.on('message', msg => {
      let text
      try { text = msg.toString() } catch (_) { return }
      if (!text) return

      // Both matchers are pure functions of `text` and every bot on this shard
      // sees the same line — memoize a small ring of recent lines so one busy
      // chat line costs ONE regex pass instead of 20 (join/leave spam makes
      // this the highest-frequency handler in the whole farm). The matchers'
      // results are never mutated by their consumers, so sharing the objects
      // across bots is safe; per-bot side effects below still run per bot.
      let hit = null
      const ring = this._authRing
      for (let i = 0; i < ring.length; i++) {
        if (ring[i].text === text) { hit = ring[i]; break }
      }
      let cap
      let prompt
      if (hit) {
        cap = hit.cap
        prompt = hit.prompt
      } else {
        // AuthMe is refusing to CREATE this account because our IP already hit
        // its `maxRegPerIp` quota. Checked first: it is a hard refusal, so
        // answering it as if it were a normal prompt (or retrying) is pointless.
        cap = matchRegistrationCap(text)
        prompt = cap ? null : matchAuthPrompt(text) // cap short-circuits, as before
        ring.push({ text, cap, prompt })
        if (ring.length > 8) ring.shift()
      }
      if (cap) {
        this.noteRegistrationCap(name, cap, text)
        return
      }
      if (!prompt) return
      this.answerAuthPrompt(bot, name, prompt)
    })

    // Keep the farm's own path-state tracking in sync with the pathfinder.
    bot.on('path_update', r => behavior.onPathResult(this, bot, r))
    bot.on('goal_reached', () => behavior.onGoalReached(this, bot))

    // Self-defense: when a bot loses health, remember who to fight back
    // against for a few seconds (behavior.js reads _farm.threat/threatUntil).
    bot.on('health', () => {
      const s = bot._farm
      if (!s) return
      const now = bot.health
      if (typeof now === 'number' && now < s.lastHealth) {
        const foe = behavior.nearestHostile(this, bot, 6)
        if (foe && foe.username) {
          s.threat = foe.username
          s.threatUntil = Date.now() + ((this.config.autonomous && this.config.autonomous.defendSeconds) || 12) * 1000
        }
      }
      if (typeof now === 'number') s.lastHealth = now
    })

    // BODYGUARD: the server tells us not just that an entity was hurt but WHO
    // hurt it (damage_event carries SourceCauseId). When a protected player is
    // attacked, remember the attacker so the bodyguards can hunt them down —
    // even if that attacker is the leader, whom the normal hostile scan skips.
    bot.on('entityHurt', (entity, source) => {
      if (!this.protectees.length) return
      if (!entity || !entity.username) return
      if (!this.protectees.includes(entity.username)) return
      if (!source || !source.username) return
      if (source.username === entity.username) return
      if (isOwnBot(this.config, source.username)) return // our own bots
      this.vipThreats.set(entity.username, { attacker: source.username, at: Date.now() })
      this.log.info(`[bodyguard] ${entity.username} was attacked by ${source.username}`)
    })

    bot.on('death', () => {
      this.log.info(`[death] ${name}`)
      setTimeout(() => { try { bot.respawn() } catch (_) {} }, this.config.respawnDelayMs)
    })

    bot.on('kicked', reason => {
      const text = typeof reason === 'string' ? reason : JSON.stringify(reason)
      this.log.warn(`[kick] ${name}: ${text}`)
      this.stats.kicks++
      // Connection-throttle / rate-limit: server is asking us to slow down, not "full".
      // Keep retrying with a longer jittered cooldown; never treat as capacity/full.
      if (/throttl|too many connections|connection.*limit|please wait|rate.?limit|try again later/i.test(text)) {
        const base = Math.max(5000, this.config.reconnect?.throttleDelayMs ?? 20000)
        const jitter = Math.floor(Math.random() * base * 0.5)
        this._throttleUntil.set(name, Date.now() + base + jitter)
        this.log.info(`[throttle] ${name}: backing off ${Math.round((base + jitter) / 1000)}s`)
        return
      }
      // Aternos/Paper refuse extra players with a "server is full" style
      // message. That's the signal to STOP growing the roster.
      if (this.onCapacity && /full|too many players|maximum| slots/i.test(text)) {
        this.onCapacity(name, text)
      }
    })

    bot.on('error', err => {
      const msg = String(err && err.message)
      if (msg.includes('ECONNRESET') || msg.includes('ECONNREFUSED')) return // noisy, 'end' handles it
      this.log.warn(`[error] ${name}: ${msg}`)
    })

    bot.on('end', reason => {
      this.log.warn(`[left] ${name}: ${reason || 'connection closed'}`)
      this.pathfinding.delete(bot)
      if (this.bots.get(name) === bot) { this.bots.delete(name); this._botsVersion++ }
      this.spawning.delete(name)
      const attempt2 = (this.attempts.get(name) || 0) + 1
      this.attempts.set(name, attempt2)
      this.scheduleRespawn(name, attempt2)
    })
  }

  // Satisfy AuthMe-style plugins. Each bot keeps one stable password (stored
  // in passwords.json). First join -> /register <pw> <pw>; any later join ->
  // /login <pw> with the same password. Sent a few seconds after spawn so the
  // server has finished loading the player and is actually listening.
  //
  // This is the PROACTIVE path (fire and forget). The REACTIVE path below
  // answers the plugin when it actually speaks up in chat, and is what handles
  // servers whose /register wants only ONE argument (no confirmation field).
  authenticate (bot, name) {
    if (!this.config.auth?.enabled) return
    // Check existence BEFORE get(): get() persists on first-ever join.
    const alreadyRegistered = Object.prototype.hasOwnProperty.call(this.auth.all(), name)
    const pw = this.auth.get(name) // creates + persists on first ever join
    const {
      registerCommand = 'register',
      loginCommand = 'login',
      sendDelayMs = 4000,
      registerConfirm = true
    } = this.config.auth
    setTimeout(() => {
      if (bot._client?.closed) return
      try {
        if (alreadyRegistered) {
          bot.chat(`/${loginCommand} ${pw}`)
          this.log.info(`[auth] ${name} -> /${loginCommand}`)
        } else {
          // Most AuthMe builds want the password twice; `registerConfirm:false`
          // in config.json switches to the single-argument form.
          bot.chat(registerConfirm
            ? `/${registerCommand} ${pw} ${pw}`
            : `/${registerCommand} ${pw}`)
          this.log.info(`[auth] ${name} -> /${registerCommand}${registerConfirm ? ' (x2)' : ''}`)
        }
      } catch (err) {
        this.log.warn(`[auth] ${name}: ${err.message}`)
      }
    }, sendDelayMs)
  }

  // React to an in-chat AuthMe prompt. `prompt` comes from matchAuthPrompt and
  // says BOTH which command to send and whether the plugin wants the password
  // repeated (a confirmation field) or supplied exactly once — so we answer the
  // shape the server actually asked for instead of guessing.
  answerAuthPrompt (bot, name, prompt) {
    if (!this.config.auth?.enabled) return
    const s = bot._farm
    if (!s) return
    const now = Date.now()
    // Rate-limit. Plugins often repeat their prompt across several chat lines,
    // and 100 bots answering a broadcast prompt at once is a chat flood.
    if (s.authLastAt && now - s.authLastAt < (this.config.auth.minAnswerGapMs || 4000)) return
    s.authLastAt = now

    const pw = this.auth.get(name) // same stable password as the proactive path
    const {
      registerCommand = 'register',
      loginCommand = 'login',
      registerConfirm = true
    } = this.config.auth

    // `registerConfirm` is the operator's explicit choice and WINS over what
    // the prompt appeared to ask for: true -> always send the password twice
    // (password + confirmation), false -> always once. The prompt detection
    // still decides WHETHER to answer and register-vs-login; it no longer
    // decides the arity, so a server whose prompt is worded oddly can't make
    // the bots send the wrong shape.
    let line
    if (prompt.type === 'login') {
      line = `/${loginCommand} ${pw}`
    } else {
      line = registerConfirm
        ? `/${registerCommand} ${pw} ${pw}` // password + confirmation
        : `/${registerCommand} ${pw}` // single argument
    }

    try {
      bot.chat(line)
      this.log.info(`[auth] ${name} answered ${prompt.type} prompt (${prompt.type === 'login' || !registerConfirm ? 'pw' : 'pw pw'})`)
    } catch (err) {
      this.log.warn(`[auth] ${name}: ${err.message}`)
    }
  }

  // AuthMe refused a /register because this IP already used up its
  // `maxRegPerIp` quota (the plugin prints the tally itself, e.g. "2/2").
  // Nothing we send can fix that, so the job here is to (a) name the real
  // remedy exactly once instead of letting every bot churn through join ->
  // fail -> login-timeout kick forever, and (b) tell the coordinator to stop
  // growing a roster that can never be created.
  noteRegistrationCap (name, cap, text) {
    this.regCap = cap
    try { this.onCapacity && this.onCapacity(name, text) } catch (_) {}
    if (this.regCapLogged) return
    this.regCapLogged = true
    const tally = cap && cap.limit != null
      ? ` (${cap.used}/${cap.limit} accounts used)`
      : ''
    this.log.warn(
      `[auth] REGISTRATION CAPPED${tally} — ${name} cannot register: this server's ` +
      'AuthMe maxRegPerIp refuses new accounts from our IP. ' +
      'Fix on the server: set "maxRegPerIp: 0" in plugins/AuthMe/config.yml ' +
      '(0 = unlimited), then /authme reload. Until then only already-registered ' +
      'accounts can join, via /login.'
    )
  }

  disconnectAll () {
    this.running = false
    try { clearInterval(this.topUpTimer) } catch (_) {}
    // Also stop the tick slice: disconnectAll is not always followed by a
    // process exit (tests, worker reuse), and a dead Farm must not keep a
    // 50ms interval burning CPU forever.
    try { clearInterval(this.tickTimer) } catch (_) {}
    this.spawning.clear()
    this.attempts.clear()
    this.nextAttemptAt.clear()
    this._throttleUntil.clear()
    this.vipThreats.clear()
    for (const [name, bot] of this.bots) {
      try { bot.quit() } catch (_) { this.log.warn(`[quit] ${name} failed`) }
    }
    this.bots.clear()
    this.pathfinding.clear()
  }

  // -------------------------------------------------------------------------
  // Orders (applied to every bot)
  // -------------------------------------------------------------------------

  applyOrder (bot, order) {
    const s = bot._farm
    const ord = order !== undefined ? order : this.globalOrder
    if (!ord) {
      s.mode = 'idle'
      s.target = null
      s.targets = null
      s.vip = null // clear bodyguard assignment
      s.coords = null
      s.build = null // the job is cancelled with every other order field
      if (s.moving || this.pathfinding.has(bot)) {
        try { bot.pathfinder.stop() } catch (_) {}
        try { bot.clearControlStates() } catch (_) {}
        this.pathfinding.delete(bot)
        s.moving = false
        s.goalSig = null
      }
      return
    }
    s.mode = ord.mode
    // Orders may name ONE player (`target`) or MANY (`targets`).
    s.targets = Array.isArray(ord.targets) && ord.targets.length
      ? ord.targets.slice()
      : (ord.target ? [ord.target] : null)
    s.target = s.targets ? s.targets[0] : null
    s.coords = ord.coords || null
    s.until = ord.until || 0        // timed emotes (!jump / !dance) expire here
    // !persona is a SETTING, not an order: swap the personality in place and
    // leave whatever the bot was doing (an active !attack) untouched.
    if (ord.persona) s.persona = ord.persona
    s.vip = null // re-pick our protectee on a fresh bodyguard order
    s.goalSig = null // force re-evaluation on the next tick
    // !build carries the full plan plus this bot's slice of it. Any other
    // order drops the job: s.build = null winds doBuild down on next tick.
    if (ord.mode === 'build' && Array.isArray(ord.plan)) {
      const mine = (ord.assign && ord.assign[s.name]) || []
      // The SAME order object is applied to all bots (broadcast) — build the
      // Sets ONCE and share them. Both are only ever read (findSource's
      // exclude.has / standFor's groundCols.has), so sharing is safe and cuts
      // a 500-cell plan from 120× string/Set duplication to 1×.
      let sets = this._buildSets.get(ord)
      if (!sets) {
        sets = {
          groundSet: new Set(ord.ground || []),
          planned: new Set(ord.plan.map(c => c.x + ',' + c.y + ',' + c.z)) // never dig our own work
        }
        this._buildSets.set(ord, sets)
      }
      s.build = {
        plan: ord.plan,
        mine,
        cursor: 0,
        phase: 'work',
        origin: ord.origin,
        groundSet: sets.groundSet,
        planned: sets.planned,
        source: null,
        drop: null,
        digAt: 0,
        pickAt: 0,
        gAt: 0,
        digging: false,
        placing: false,
        fails: 0,
        noSupAt: 0,
        progressAt: Date.now()
      }
    } else {
      s.build = null
    }
  }

  broadcast (order) {
    this.globalOrder = order
    let affected = 0
    for (const bot of this.bots.values()) {
      this.applyOrder(bot, order)
      affected++
    }
    return affected
  }

  // Orders accept ONE or MANY players. A protected player is never treated as
  // hostile by anyone, so bodyguard targets can't be shot by our own bots.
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

  // NEW: guard one or more players. Bots orbit them and attack anyone who
  // gets close. Clears whenever the protected list changes.
  bodyguard (...players) {
    const targets = players.flat().filter(Boolean)
    this.log.info(`[order] bodyguard ${targets.join(', ')}`)
    this.protectees = targets.slice()
    return this.broadcast({ mode: 'bodyguard', targets })
  }

  // !build <structure> / POST /build: plan the structure at the commander's
  // feet, split it round-robin across every online bot and broadcast the
  // job. Returns the bot count on success, or { ok: false, error } for the
  // command/HTTP layer to report to the user.
  build (structure, origin) {
    const name = String(structure || '').toLowerCase()
    if (!STRUCTURE_NAMES.includes(name)) {
      return { ok: false, error: `unknown structure — try ${STRUCTURE_NAMES.join(', ')}` }
    }
    const at = origin && Number.isFinite(origin.x) && Number.isFinite(origin.y) && Number.isFinite(origin.z)
      ? origin
      : this.leaderOrigin()
    if (!at) return { ok: false, error: 'leader is not in view — stand where you want it built' }
    const names = [...this.bots.values()].filter(b => b.entity).map(b => b.name)
    const prep = prepareOrder(name, at, names)
    if (!prep.ok) return prep
    this.log.info(`[order] build ${name}: ${prep.blocks} blocks across ${prep.bots} bots at ${prep.order.origin.x},${prep.order.origin.y},${prep.order.origin.z}`)
    return this.broadcast(prep.order)
  }

  // The configured leader's feet — the build origin when none was given.
  leaderOrigin () {
    for (const bot of this.bots.values()) {
      if (!bot.entity) continue
      const e = behavior.getPlayerEntity(bot, this.config.leader)
      if (e) {
        return { x: Math.floor(e.position.x), y: Math.floor(e.position.y), z: Math.floor(e.position.z) }
      }
    }
    return null
  }

  goto (x, y, z) {
    this.log.info(`[order] goto ${x} ${y} ${z}`)
    return this.broadcast({ mode: 'goto', coords: { x, y, z } })
  }

  // ---- formation / fun orders (see behavior.js) ----------------------------

  // Everyone converges on the leader's own position. The coords are resolved
  // per-BOT at tick time (each bot looks the leader up itself), so this works
  // in sharded mode too where the Farm never sees the leader's entity.
  come () {
    this.log.info('[order] come')
    return this.broadcast({ mode: 'come' })
  }

  // Run outward from the leader and spread out.
  scatter (dist) {
    const d = Number.isFinite(dist) ? Math.max(2, Math.min(64, dist)) : 12
    this.log.info(`[order] scatter ${d}`)
    return this.broadcast({ mode: 'scatter', dist: d })
  }

  // Form a ring around the leader.
  circle (radius) {
    const r = Number.isFinite(radius) ? Math.max(2, Math.min(32, radius)) : 5
    this.log.info(`[order] circle r=${r}`)
    return this.broadcast({ mode: 'circle', radius: r })
  }

  // Freeze in place.
  hold () {
    this.log.info('[order] hold')
    return this.broadcast({ mode: 'hold' })
  }

  // Hop / dance on the spot for N seconds, then go back to idle.
  timedAction (mode, seconds) {
    const secs = Math.max(1, Math.min(120, Number.isFinite(seconds) ? seconds : 8))
    this.log.info(`[order] ${mode} ${secs}s`)
    return this.broadcast({ mode, until: Date.now() + secs * 1000 })
  }

  jump (seconds) { return this.timedAction('jump', seconds) }
  dance (seconds) { return this.timedAction('dance', seconds) }

  // Set the idle personality for every bot. Applied to the Farm so newly
  // spawned bots pick it up too, then broadcast so live bots switch at once.
  persona (type) {
    this.personaOverride = type
    this.log.info(`[order] persona ${type}`)
    return this.broadcast({ mode: 'persona', persona: type })
  }

  // Flip IDLE RAMPAGE on/off, or set the detection radius. Deliberately NOT an
  // order: it changes what bots do when they have nothing else to do, so it is
  // per-shard state that behavior.aggroFor() re-reads on every decision.
  // Returns a description string for 'status', otherwise the bot count applied.
  // Effective idle-rampage settings: config defaults merged with the live
  // override !aggression writes. Single source of truth for the command, the
  // HTTP route and status() — three readers that must never disagree.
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
    this.aggroOverride = { enabled: next.on, radius: next.radius, maxPursueMs: next.maxPursueMs }
    this.log.info(`[order] aggression ${mode}${Number.isFinite(radius) && radius > 0 ? ` r=${next.radius}` : ''}`)
    return this.who().length
  }

  // ---- introspection -------------------------------------------------------

  who () {
    const out = []
    for (const [name, bot] of this.bots) if (bot.entity) out.push(name)
    return out
  }

  // One-line summary of where the swarm is: centroid + how spread out it is.
  where () {
    const pts = []
    for (const [, bot] of this.bots) if (bot.entity) pts.push(bot.entity.position)
    if (!pts.length) return 'no bots online'
    const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length
    const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length
    const cz = pts.reduce((a, p) => a + p.z, 0) / pts.length
    let spread = 0
    for (const p of pts) spread = Math.max(spread, Math.hypot(p.x - cx, p.z - cz))
    return `${pts.length} bots centred at ${cx.toFixed(0)} ${cy.toFixed(0)} ${cz.toFixed(0)} (~${spread.toFixed(0)} blocks out)`
  }

  // ---- whitelist (who may issue commands) ----------------------------------

  isLeader (name) { return Boolean(name) && this.leaders.includes(name) }
  isTrusted (name) { return this.trust ? this.trust.isTrusted(name) : this.isLeader(name) }

  whitelistAdd (name) { return this.trust ? this.trust.add(name) : false }
  whitelistRemove (name) { return this.trust ? this.trust.remove(name) : false }
  whitelistList () { return this.trust ? this.trust.list() : this.leaders.slice() }

  // Drop protection for some players (or everyone when none named).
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
    this.protectees = [] // nobody is protected anymore
    return this.broadcast(null)
  }

  currentOrderLabel () {
    return this.globalOrder ? this.globalOrder.mode : 'idle'
  }

  // -------------------------------------------------------------------------
  // In-game chat shortcuts (!attack Steve, !stop, ...) from the configured
  // leader only, so the farm is usable even without the Fabric mod.
  // -------------------------------------------------------------------------

  say (message) {
    for (const bot of this.bots.values()) {
      if (!bot.entity) continue
      try { bot.chat(message) } catch (_) {}
      return // one bot replies, not all 100
    }
  }

  // Say something from ONE bot, chosen by name. Falls back to the first
  // online bot if the requested one is offline.
  sayFrom (name, message) {
    const text = String(message || '').slice(0, 256).trim()
    if (!text) return 0
    let bot = this.bots.get(name)
    if (!bot || !bot.entity) {
      for (const b of this.bots.values()) { if (b.entity) { bot = b; break } }
    }
    if (!bot || !bot.entity) return 0
    try { bot.chat(text); return 1 } catch (_) { return 0 }
  }

  // Say something from ALL online bots.
  //
  // This is a genuine flood risk: 100 chat packets in the same tick is enough
  // for most servers to drop the connection (and Aternos bans the IP). So we
  // stagger sends by `staggerMs` and cap the burst.
  sayAll (message, opts = {}) {
    const text = String(message || '').slice(0, 256).trim()
    if (!text) return 0
    const staggerMs = Number.isFinite(opts.staggerMs) ? opts.staggerMs : 250
    const max = Number.isFinite(opts.max) ? opts.max : 20
    let sent = 0
    for (const bot of this.bots.values()) {
      if (!bot.entity) continue
      if (sent >= max) break
      const delay = sent * staggerMs
      setTimeout(() => {
        try { if (bot.entity) bot.chat(text) } catch (_) {}
      }, delay)
      sent++
    }
    return sent
  }

  // Run a SERVER COMMAND (starts with "/") from one bot, by name.
  //
  // Unlike chat, commands are never echoed to everyone — the reply usually
  // comes back as a system message, which we already listen for (auth
  // prompts), so this is safe to fire and forget.
  commandFrom (name, command) {
    let cmd = String(command || '').trim()
    if (!cmd) return { ok: false, error: 'empty command' }
    if (!cmd.startsWith('/')) cmd = '/' + cmd
    // 256 is the vanilla chat limit; commands share it.
    if (cmd.length > 256) return { ok: false, error: 'command too long' }

    let bot = this.bots.get(name)
    let used = name
    if (!bot || !bot.entity) {
      used = null
      for (const b of this.bots.values()) { if (b.entity) { bot = b; used = b._farm?.name; break } }
    }
    if (!bot || !bot.entity) return { ok: false, error: 'no bot online' }

    try { bot.chat(cmd) } catch (err) { return { ok: false, error: err.message } }
    this.log.info(`[cmd] ${used} -> ${cmd}`)
    return { ok: true, by: used, command: cmd }
  }

  // Run the SAME command from every online bot (e.g. /login after a restart).
  // Staggered for the same flood reasons as sayAll.
  commandAll (command, opts = {}) {
    let cmd = String(command || '').trim()
    if (!cmd) return 0
    if (!cmd.startsWith('/')) cmd = '/' + cmd
    const staggerMs = Number.isFinite(opts.staggerMs) ? opts.staggerMs : 400
    const max = Number.isFinite(opts.max) ? opts.max : 20
    let sent = 0
    for (const bot of this.bots.values()) {
      if (!bot.entity) continue
      if (sent >= max) break
      const delay = sent * staggerMs
      setTimeout(() => {
        try { if (bot.entity) bot.chat(cmd) } catch (_) {}
      }, delay)
      sent++
    }
    return sent
  }

  // -------------------------------------------------------------------------
  // The HIVE BRAIN: AI chat, battle calls, and the leader's !ai command.
  //
  // All of it is fire-and-forget: the model answers in seconds, so nothing
  // here may ever block a tick, a fight or a path. Rate limits live in three
  // places on purpose — brain.js spaces the API calls, this class spaces the
  // SPOKEN lines (per bot and swarm-wide), and the call sites decide whether
  // a situation is even worth a line.
  // -------------------------------------------------------------------------

  // Stable persona for the brain, derived from the same name hash the
  // behaviour system uses, so a bot always sounds like itself.
  _brainPersona (name) {
    const vibes = {
      guard: 'loyal, protective, terse, watches over the crew',
      wanderer: 'chill, curious, easygoing, jokes around',
      scout: 'alert, quick, types short and often',
      hunter: 'aggressive, cocky, competitive, loves a fight'
    }
    return { name, vibe: vibes[behavior.personaFor(name)] || vibes.wanderer }
  }

  // A random ONLINE bot to speak next, preferring one that hasn't used the
  // brain recently so the same mouth never does all the talking.
  _pickSpeaker () {
    const online = []
    for (const bot of this.bots.values()) if (bot.entity) online.push(bot)
    if (!online.length) return null
    const now = Date.now()
    const fresh = online.filter(b => now - (this._botAiAt.get(b._farm && b._farm.name) || 0) > 60000)
    const pool = fresh.length ? fresh : online
    return pool[Math.floor(Math.random() * pool.length)]
  }

  // Record every chat line and, sometimes, have a bot answer it.
  //
  // Called from onChat for EVERY chat event: every bot on the shard receives
  // every line, so the first job is to record it exactly ONCE.
  noteChat (username, message) {
    const text = String(message || '').trim()
    if (!text) return
    const now = Date.now()
    // Compared field by field instead of building a `${user}|${text}` key per
    // bot per line — Minecraft usernames cannot contain '|', so this is
    // equivalent, and it skips the pre-dedup string concat this design meant
    // to avoid (20 bots × every chat line).
    const last = this._lastChatSeen
    if (last && last.user === username && last.msg === text && now - last.at < 3000) return
    this._lastChatSeen = { user: username, msg: text, at: now }

    this._chatLog.push({ who: String(username).slice(0, 16), msg: text.slice(0, 160), at: now })
    if (this._chatLog.length > 12) this._chatLog.shift()

    const prefix = this.config.chatCommandPrefix || '!'
    if (text.startsWith(prefix)) return          // orders, not conversation
    if (isOwnBot(this.config, username)) return  // never answer our own bots
    if (!this.brain.enabled) return               // brain off: stay silent

    // PLAIN-SPEECH ORDERS: an authorized player (leader or whitelist) should
    // not need `!` syntax — "everyone follow me" is attempted as an order.
    // It flows through the same validated command pipeline as typed `!`
    // commands, so this adds NO privileges: unauthorized speakers never get
    // here, and only commands the table already knows can run. Every shard
    // attempts it, but the coordinator's 3s dedup collapses the copies into
    // one fan-out (exactly like the `!` command each shard also hears).
    if (this.brain.orchestrate && isAuthorized(this, username) &&
        Date.now() - this._lastInterpAt >= this.brain.interpGapMs) {
      this._lastInterpAt = Date.now()
      this._interpret(text, username).catch(() => {})
    }

    if (now - this._lastAiAt < this.brain.replyGapMs) return
    // Not every message gets an answer — real chat has silence between lines.
    if (Math.random() > this.brain.replyChance) return
    this._lastAiAt = now
    this._replyToChat(text).catch(() => {})
  }

  // Translate a whitelisted player's plain speech into a real command and run
  // it through the SAME pipeline a typed `!` command uses, then acknowledge
  // with a short LOCAL line (an order ack in 5 model-seconds reads as lag).
  async _interpret (text, who) {
    const speaker = this._pickSpeaker()
    const name = speaker && speaker._farm ? speaker._farm.name : null
    const answer = await this.brain.chat({
      message: `Player "${who}" said in the server chat: "${text.slice(0, 200)}"`,
      system: this._interpPrompt
    })
    const cmd = parseCommand(answer, COMMANDS)
    if (!cmd) return false
    const ok = this._dispatchLeader(cmd, who)
    if (ok) {
      if (name) this.sayFrom(name, ackLine())
      this.log.info(`[brain] ${who} said "${text.slice(0, 80)}" -> ${cmd}`)
    }
    return ok
  }

  // One command message, two destinations: in worker mode the single
  // coordinator fans it out to every shard exactly once (deduping the copies
  // each shard hears); standalone, run it locally.
  _dispatchLeader (message, who) {
    if (this.onLeaderCommand) { this.onLeaderCommand(message, who); return true }
    return runLeaderCommand(this, message, who)
  }

  // A bot speaks on its OWN initiative: it looks at what it is doing right
  // now (order, recent chat) and the model decides whether that is worth
  // saying to the server. This is what makes the swarm feel alive instead of
  // purely reactive. Answering NONE (nothing worth saying) is common and
  // respected — ambient chatter must never become spam.
  async _ambientSpeak () {
    const bot = this._pickSpeaker()
    if (!bot || !bot.entity) return
    const s = bot._farm
    const name = s.name
    this._botAiAt.set(name, Date.now())
    const doing = s.mode === 'attack' && s.target
      ? `chasing/fighting ${s.target}`
      : s.mode === 'follow' && s.target
        ? `following ${s.target}`
        : s.mode === 'bodyguard'
          ? 'on bodyguard duty, watching for threats'
          : s.mode === 'build'
            ? 'helping build a structure'
            : 'wandering around with nothing to do'
    const transcript = this._chatLog.map(l => `${l.who}: ${l.msg}`).join('\n')
    const line = await this.brain.chat({
      persona: this._brainPersona(name),
      message: `You are ${name}, currently ${doing} on the server.${transcript ? `\nRecent chat:\n${transcript}` : ''}\nIf anything about that is worth mentioning to the server, say ONE short line now. If not, answer with exactly: NONE`
    })
    if (!line || /^none/i.test(line.trim())) return
    this.sayFrom(name, line)
  }

  async _replyToChat (lastMsg) {
    const bot = this._pickSpeaker()
    if (!bot || !bot.entity) return
    const name = bot._farm.name
    this._botAiAt.set(name, Date.now())
    const transcript = this._chatLog.map(l => `${l.who}: ${l.msg}`).join('\n')
    const line = await this.brain.chat({
      persona: this._brainPersona(name),
      message: `Public server chat so far:\n${transcript}\n\n${name} answers the last message ("${lastMsg.slice(0, 120)}") with one short chat line:`
    })
    if (line) { this.sayFrom(name, line); return }
    // Model briefly unavailable: keep the conversation alive with a rare,
    // very short line. Never when the brain is deliberately off or cooling —
    // templates flooding chat would be worse than silence.
    if (this.brain.armed() && Math.random() < 0.35) this.sayFrom(name, fallbackLine())
  }

  // A battle event worth shouting about (see behavior.doEngage). Rate-limited
  // twice: one line per bot per tacticalCooldownMs, and one line per swarm
  // per tacticalGapMs — battle spam is how farms get muted.
  noteTactical (bot, kind, info = {}) {
    if (!this.brain.enabled || !bot.entity) return
    const name = bot._farm && bot._farm.name
    if (!name) return
    const now = Date.now()
    if (now - (this._botAiAt.get(name) || 0) < this.brain.tacticalCooldownMs) return
    if (now - this._lastTacticalAt < this.brain.tacticalGapMs) return
    this._lastTacticalAt = now
    this._botAiAt.set(name, now)
    this._shout(kind, bot, info).catch(() => {})
  }

  async _shout (kind, bot, info) {
    const name = bot._farm.name
    const situations = {
      engage: `You just spotted enemy player "${info.target}" and are charging in (you have ${info.health} hearts). Shout a short battle call to your crew.`,
      hurt: `An enemy just hit you hard — you are down to ${info.health} hearts and falling back. Shout a short warning.`,
      kill: `You just defeated enemy player "${info.target}" in a fight. Shout a short battle cry.`
    }
    const line = await this.brain.chat({
      persona: this._brainPersona(name),
      message: `${situations[kind] || situations.engage} One short chat line only.`
    })
    // Fights don't wait for the cloud: on a miss, a short local call keeps
    // the moment (rate limits already applied by the caller).
    const say = line || (this.brain.armed() ? tacticalFallback(kind, info) : null)
    if (say && bot.entity) this.sayFrom(name, say)
  }

  // !ai <prompt>: the leader writes a line, ONE bot delivers it in its own
  // words. Returns immediately; the line lands a few seconds later, like a
  // player typing.
  ai (prompt, who) {
    const text = String(prompt || '').trim().slice(0, 200)
    if (!text) return { ok: false, error: 'usage: !ai <what the bot should say>' }
    if (!this.brain.enabled) return { ok: false, error: 'brain is off (no API key or disabled)' }
    this._askAi(text, who).catch(() => {})
    return 1
  }

  async _askAi (prompt, who) {
    const bot = this._pickSpeaker()
    if (!bot || !bot.entity) return
    const name = bot._farm.name
    this._botAiAt.set(name, Date.now())
    const line = await this.brain.chat({
      persona: this._brainPersona(name),
      message: `The server owner${who ? ` (${who})` : ''} wants you to say something in the public chat: "${prompt}"\nWrite it as YOUR own one-line chat message: first person, casual, short.`
    })
    if (line) this.sayFrom(name, line)
    else this.say('[bots] the brain did not answer (see !brain status)')
  }

  // Dashboard / !brain on|off. Turning it back ON also clears the breaker's
  // cooldown, so an operator can retry immediately after fixing the API.
  brainToggle (on) {
    if (!on) { this.brain.enabled = false; return 1 }
    if (!this.brain.baseUrl || !this.brain.apiKey) {
      return { ok: false, error: 'no brain API key configured (config brain.apiKey or env BOT_FARM_BRAIN_KEY)' }
    }
    this.brain.enabled = true
    this.brain.coolUntil = 0
    return 1
  }

  // Brain snapshot for !brain, GET /brain and status().
  brainInfo () {
    return this.brain.status()
  }

  onChat (bot, username, message) {
    // Feed the hive brain FIRST: bots react to ANYONE's chat, not just the
    // leader's — the command gate below is for orders only.
    this.noteChat(username, message)
    // Any AUTHORIZED player may issue orders: the configured leader(s) plus
    // everyone on the whitelist. (This gate used to reject anyone who wasn't
    // the leader, which made !whitelist impossible to use from chat.)
    if (!isAuthorized(this, username)) return
    // Every bot receives that chat; only the first one reacts. Field-wise
    // comparison again — no template concat per bot per line (equivalent:
    // usernames cannot contain '|').
    const now = Date.now()
    const lastL = this._lastLeaderMsg
    if (lastL && lastL.user === username && lastL.msg === message && now - lastL.at < 3000) return
    this._lastLeaderMsg = { user: username, msg: message, at: now }
    const prefix = this.config.chatCommandPrefix || '!'
    if (!message.startsWith(prefix)) return
    // Worker mode: forward to the single coordinator, which fans orders out
    // to every shard exactly once (and answers the caller only once). The
    // speaker's name travels with it so whitelist edits stay leader-only.
    this._dispatchLeader(message, username)
  }

  // -------------------------------------------------------------------------
  // Status for the HTTP API
  // -------------------------------------------------------------------------

  // One glance at the engine room: tick cost, A* pressure, memory, lifetime
  // join/kick tallies. Surfaced by !perf, GET /perf and status().perf.
  perf () {
    const mem = process.memoryUsage()
    let moving = 0
    for (const b of this.pathfinding) {
      try { if (b.pathfinder && b.pathfinder.isMoving()) moving++ } catch (_) {}
    }
    return {
      tickAvgMs: Math.round(this._tickEmaMs * 100) / 100,
      tickBots: this._tickLastBots,
      tickEveryMs: this.config.tickEveryMs || 200,
      tickBuckets: this.tickBuckets,
      // A* pressure: how close the farm is to its global pathfinding budget.
      // Persistent max = bots stuck walking straight (raise maxPathfindsPerSecond).
      pathfindBudget: this.config.maxPathfindsPerSecond || 40,
      pathfindsThisSec: (Date.now() - this.pfWindowStart < 1000) ? this.pfCount : 0,
      pathfindingNow: moving,
      online: this.onlineCount(),
      wanted: this.config.botCount,
      joins: this.stats.joins,
      kicks: this.stats.kicks,
      retriesPending: this.nextAttemptAt.size,
      heapMB: Math.round(mem.heapUsed / 1048576),
      rssMB: Math.round(mem.rss / 1048576),
      rejections: crashStats().rejections,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000)
    }
  }

  // `withPlayers=false` omits the roster: worker.js only asks for it on tick 1
  // and every 3rd push (the coordinator retains the last one). Every other
  // caller gets the full snapshot, unchanged.
  status (withPlayers = true) {
    const bots = []
    for (const [name, bot] of this.bots) {
      const s = bot._farm
      const pos = bot.entity ? bot.entity.position : null
      bots.push({
        name,
        online: Boolean(bot.entity),
        mode: s ? s.mode : 'unknown',
        target: s ? s.target : null,
        health: bot.health !== undefined ? bot.health : null,
        pos: pos ? { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) } : null,
        ping: bot.player ? bot.player.ping : null,
        proxy: s ? s.proxy : 'direct'
      })
    }
    return {
      server: `${this.config.host}:${this.config.port}`,
      // Lean projection: status consumers (dashboard, control API) only read
      // mode/target/…, while a live build order carries its full plan
      // (plan/assign/ground, tens of KB) that must not ride every 1s push.
      order: leanOrder(this.globalOrder),
      wanted: this.config.botCount,
      online: this.onlineCount(),
      // Idle-rampage state (see aggressionState) — present on BOTH the
      // coordinator and a standalone farm so the dashboard works either way.
      aggression: this.aggressionState(),
      // Engine-room snapshot (tick cost, A* pressure, memory) for !perf, the
      // /perf route and the dashboard's Perf stat.
      perf: this.perf(),
      // Hive-brain state for !brain, GET /brain and the dashboard card.
      brain: this.brainInfo(),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      // Every player this shard can SEE (its bots' render distance), not just
      // its own bots. Pushed up on the slow status cadence so the coordinator
      // can merge a whole-server roster without extra IPC. Omitted on most
      // pushes (withPlayers=false) — the coordinator keeps the last roster.
      ...(withPlayers ? { players: this.playersSeen().players } : {}),
      bots
    }
  }

  // Every player currently VISIBLE to at least one bot.
  //
  // The server-list ping only returns a SAMPLE (capped around 12 by vanilla),
  // so it can never enumerate a full server. The bots can: each one tracks the
  // players inside its own render distance. Union those across the swarm and
  // you get the real roster.
  //
  // This deliberately INCLUDES our own bots — the caller can split them using
  // isOwnBot, which is more flexible than dropping them here.
  playersSeen () {
    const map = new Map() // name -> { name, pos, health, ping, isBot, firstSeenBy }
    const now = Date.now()

    for (const [botName, bot] of this.bots) {
      if (!bot.entity) continue
      // bot.players covers everyone the client has been told about.
      for (const name in bot.players) {
        const info = bot.players[name]
        const ent = info && info.entity
        if (!ent) continue // known by name but not yet spawned in view
        const prev = map.get(name)
        if (prev) {
          prev.seenBy++
          // Track whichever observation is most recent for position/health.
          // Mutated in place: identical outcome (last observation wins) with
          // zero allocation — this loop runs 20 bots × ~120 players per
          // status tick per worker, and the old code allocated (and threw
          // away) one object per observation.
          prev.pos.x = Math.round(ent.position.x)
          prev.pos.y = Math.round(ent.position.y)
          prev.pos.z = Math.round(ent.position.z)
          if (ent.username === name) prev.ping = info.ping ?? prev.ping
          continue
        }
        map.set(name, {
          name,
          pos: { x: Math.round(ent.position.x), y: Math.round(ent.position.y), z: Math.round(ent.position.z) },
          health: ent.health !== undefined ? ent.health : null,
          ping: info && info.ping !== undefined ? info.ping : null,
          isBot: isOwnBot(this.config, name),
          seenBy: 1,
          firstSeenBy: botName
        })
      }
    }

    const all = [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
    // One counting pass instead of two throwaway filter() arrays per call
    // (this runs every status tick on every worker).
    let humans = 0
    let botsN = 0
    for (const p of all) { if (p.isBot) botsN++; else humans++ }
    return {
      at: now,
      total: all.length,
      humans,
      bots: botsN,
      players: all
    }
  }
}

// Lean projection of an order for status/reporting paths: the dashboard and
// control API only ever read mode/target/…, while a live build order carries
// its full plan (plan/assign/ground, tens of KB) that must not ride every 1s
// status push across the worker boundary or into /status JSON.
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

module.exports = { Farm, leanOrder }
