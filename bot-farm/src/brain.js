'use strict'

// ---------------------------------------------------------------------------
// The HIVE BRAIN.
//
// One shared Cloud AI connection speaking for the WHOLE swarm. Running a model
// per bot is impossible (100+ bots = datacenter), so every bot borrows the
// same model: each request carries that bot's persona plus the recent chat
// log, and the answer comes back as that bot's own line. The queue cap, rate
// limiter and circuit breaker exist so a 250-bot swarm can never hammer the
// API into banning the key — and so a slow model only ever delays CHAT, never
// movement or combat (those stay rule-based: an LLM answers in seconds, a
// fight lasts seconds).
//
// The brain does THREE jobs (see Farm for the call sites):
//   1. reply     — react to server chat in a bot's own voice
//   2. ambient   — self-prompted lines: a bot says something on its own
//                  initiative, based on what it is doing right now
//   3. interpret — translate a WHITELISTED player's plain-speech order
//                  ("everyone follow me") into a real `!command`, which is
//                  then replayed through the existing validated command
//                  pipeline. No new privileges: only leader/whitelist can
//                  trigger it, and only known commands can run.
//
// API shape (Cloud AI docs):
//   POST {baseUrl}/chat   header: x-api-key
//   body:   { message, system_prompt, use_data_feed }
//   reply:  { success, answer }
//
// Failures never throw: chat() resolves to null and the caller decides
// (a rare fallback line, or silence).
// ---------------------------------------------------------------------------

// Very short, very human lines used only when the model is briefly
// unavailable mid-conversation — keeps the flow alive without pretending to
// be clever.
const FALLBACK_LINES = [
  'yo', 'hey', 'lol', 'fr', 'true that', 'nice', 'fair', 'bet', 'okok',
  'w', 'gg', 'haha yeah', 'real', 'wdym', 'hmm', 'sure thing'
]

function fallbackLine () {
  return FALLBACK_LINES[Math.floor(Math.random() * FALLBACK_LINES.length)]
}

// Short battle calls used when the model misses a tactical window — fights
// don't wait 6 seconds for an API response. Only ever used at the call
// sites' own rate limits (see Farm.noteTactical).
const TACTICAL_FALLBACK = {
  engage: info => [`pushing ${info.target}!`, `on ${info.target}, cover me`, `going in on ${info.target}`],
  hurt: info => [`falling back, low!`, `need help, ${info.health} hearts!`, `retreating, they hit hard!`],
  kill: info => [`got ${info.target}!`, `${info.target} is down`, `one less - ${info.target} gone`]
}

function tacticalFallback (kind, info) {
  const bank = TACTICAL_FALLBACK[kind]
  if (!bank) return null
  const lines = bank(info || {})
  return lines[Math.floor(Math.random() * lines.length)]
}

// Strip everything that would look wrong in Minecraft chat: markdown, multi-
// line output, stray quotes. Cap at maxChars — Minecraft truncates at 256 but
// short lines read human.
function sanitizeLine (raw, maxChars) {
  if (typeof raw !== 'string') return null
  let s = raw
    .replace(/[*_`~#>|\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^["'\u201C]+/, '')
    .replace(/["'\u201D]+$/, '')
    .trim()
  if (!s) return null
  // Prefer the first sentence when it stands on its own; otherwise hard-cap.
  const first = s.split(/(?<=[.!?]) /)[0].trim()
  if (first.length >= 8 && first.length <= maxChars) s = first
  if (s.length > maxChars) s = s.slice(0, maxChars - 3).trimEnd() + '...'
  return s || null
}

class Brain {
  constructor (config, log = console) {
    const b = config.brain || {}
    this.log = log
    this.baseUrl = String(b.baseUrl || '').replace(/\/+$/, '')
    // Key from config, or from the environment (keeps the secret out of the
    // file entirely — BOT_FARM_BRAIN_KEY wins when set).
    this.apiKey = b.apiKey || process.env.BOT_FARM_BRAIN_KEY || ''
    // The data feed is the OWNER's knowledge base — mixing it into public
    // Minecraft chat would leak private data onto a game server. Off unless
    // explicitly asked for.
    this.useDataFeed = b.useDataFeed === true
    this.replyChance = b.replyChance ?? 0.6
    this.replyGapMs = b.replyGapMs ?? 9000
    this.tacticalGapMs = b.tacticalGapMs ?? 12000
    this.tacticalCooldownMs = b.tacticalCooldownMs ?? 45000
    // Self-prompted speech: one bot says something on its own every ~90s
    // (jittered by the caller), so the swarm feels alive without spam.
    this.ambientEveryMs = b.ambientEveryMs ?? 90000
    // Plain-speech orders from whitelisted players ("everyone follow me").
    this.orchestrate = b.orchestrate !== false
    this.interpGapMs = b.interpGapMs ?? 4000
    this.minIntervalMs = b.minIntervalMs ?? 1200
    this.maxConcurrent = b.maxConcurrent || 2
    this.maxQueue = b.maxQueue || 6
    this.timeoutMs = b.timeoutMs || 6000
    this.failLimit = b.failLimit || 4
    this.coolMs = b.coolMs || 90000
    this.maxAnswerChars = b.maxAnswerChars || 110

    this.enabled = b.enabled !== false && Boolean(this.baseUrl) && Boolean(this.apiKey)
    this.queue = []
    this.active = 0
    this.timer = null
    this.lastAskAt = 0
    this.consecutiveFails = 0
    this.coolUntil = 0
    this.stats = { asked: 0, answered: 0, failed: 0, dropped: 0 }
    this.lastError = this.enabled
      ? null
      : (!this.baseUrl
          ? 'no brain.baseUrl configured'
          : (!this.apiKey
              ? 'no API key (set config brain.apiKey or env BOT_FARM_BRAIN_KEY)'
              : 'disabled'))
  }

  // Ready to take a request right now (on, and not in the breaker's cooldown).
  armed () {
    return this.enabled && Date.now() >= this.coolUntil
  }

  // Ask the model for ONE short chat line. Resolves to a sanitized string or
  // null; never throws; sheds load (null) rather than growing an unbounded
  // queue when the model is slower than the swarm.
  //
  // `persona` shapes a CHAT line; `system` overrides the prompt entirely (used
  // by the order interpreter, which must answer in command syntax, not chat).
  chat ({ message, persona, system }) {
    const systemPrompt = system || (persona
      ? `You are ${persona.name}, a regular player on a Minecraft server. Your personality: ${persona.vibe}. ` +
        'You are chatting in the public server chat. Reply as ONE short chat line (max 14 words). ' +
        'No markdown, no emojis, no quotes around it, never mention being an AI or a bot.'
      : 'You are a regular player on a Minecraft server chatting in public chat. ' +
        'Reply as ONE short chat line (max 14 words). No markdown, no emojis, no AI-speak.')

    return new Promise(resolve => {
      if (!this.armed()) {
        this.stats.dropped++
        resolve(null)
        return
      }
      if (this.queue.length >= this.maxQueue) {
        this.stats.dropped++ // shed load instead of lagging every request
        resolve(null)
        return
      }
      this.stats.asked++
      this.queue.push({ message: String(message || '').slice(0, 1200), systemPrompt, resolve })
      this._drain()
    })
  }

  // Start queued jobs while respecting BOTH the concurrency cap and the
  // global spacing between request starts (minIntervalMs). The timer guard
  // ensures at most one pending wakeup, so spacing can never be violated by
  // several wakeups firing at once.
  _drain () {
    if (this.timer) return
    while (this.active < this.maxConcurrent && this.queue.length) {
      const wait = this.minIntervalMs - (Date.now() - this.lastAskAt)
      if (wait > 0) {
        this.timer = setTimeout(() => { this.timer = null; this._drain() }, wait + 1)
        if (this.timer.unref) this.timer.unref()
        return
      }
      this._run(this.queue.shift())
    }
  }

  async _run (job) {
    this.active++
    this.lastAskAt = Date.now()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await fetch(`${this.baseUrl}/chat`, {
        method: 'POST',
        headers: { 'x-api-key': this.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: job.message,
          system_prompt: job.systemPrompt,
          use_data_feed: this.useDataFeed
        }),
        signal: controller.signal
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || data.success === false || typeof data.answer !== 'string') {
        throw new Error(`http ${res.status}${data.error ? ': ' + data.error : ''}`)
      }
      this.consecutiveFails = 0
      this.stats.answered++
      job.resolve(sanitizeLine(data.answer, this.maxAnswerChars))
    } catch (err) {
      this.stats.failed++
      this.lastError = String((err && err.message) || err).slice(0, 200)
      this.consecutiveFails++
      if (this.consecutiveFails >= this.failLimit) {
        // Circuit breaker: stop even TRYING for a while. Hammering a dead or
        // rate-limited API would only add latency to every queued chat line
        // (and risk a ban on the key).
        this.coolUntil = Date.now() + this.coolMs
        this.log.warn(`[brain] ${this.consecutiveFails} failures in a row (${this.lastError}) — cooling down ${Math.round(this.coolMs / 1000)}s`)
        this.consecutiveFails = 0
      }
      job.resolve(null)
    } finally {
      clearTimeout(timer)
      this.active--
      this._drain()
    }
  }

  // Snapshot for !brain, GET /brain, status(). Never includes the key.
  status () {
    const now = Date.now()
    return {
      enabled: this.enabled,
      state: !this.enabled
        ? 'off'
        : now < this.coolUntil
          ? 'cooling'
          : (this.active ? 'busy' : 'idle'),
      queue: this.queue.length,
      active: this.active,
      asked: this.stats.asked,
      answered: this.stats.answered,
      failed: this.stats.failed,
      dropped: this.stats.dropped,
      lastError: this.lastError,
      keySet: Boolean(this.apiKey) // never the key itself
    }
  }
}

// ---------------------------------------------------------------------------
// Plain-speech ORDER INTERPRETATION.
//
// A whitelisted player shouldn't need to memorise `!` syntax: "everyone
// follow me" should just work. The model translates their line into ONE real
// command — but only from the EXISTING table (see commands.js), and the
// result is replayed through runLeaderCommand, i.e. the same validated
// pipeline a typed `!` command goes through. A hallucinated command name
// simply fails validation and nothing happens. NONE is the default answer:
// most chat is conversation, not an order.
// ---------------------------------------------------------------------------

function orderSystemPrompt (commandNames) {
  return 'You translate ONE line of Minecraft server chat into a single bot command. ' +
    'The speaker is the server owner or a trusted player ordering a bot swarm. ' +
    'Valid commands: ' + commandNames.join(', ') + '. ' +
    'Answer with ONLY the command, starting with "!", using the exact syntax. ' +
    'If the line is NOT an order to the bots (just chat, a question, small talk), answer exactly: NONE'
}

// Pull the real syntax out of the command table so the prompt can never drift
// from what the parser actually accepts. help/brain/perf are operator tools,
// not things a swarm should execute from a spoken line.
function commandUsages (COMMANDS) {
  return COMMANDS
    .filter(c => c.usage && !c.hidden && c.name !== 'help' && c.name !== 'brain' && c.name !== 'perf')
    .map(c => c.usage)
}

// Extract a single `!command ...` from the model's answer, or null.
// Deliberately strict: the answer must START with `!`, name a command the
// table knows, and fit in one line.
function parseCommand (answer, COMMANDS) {
  if (typeof answer !== 'string') return null
  const s = answer.replace(/\s+/g, ' ').replace(/[*_`"]/g, '').trim()
  const m = s.match(/^!([a-zA-Z]+)(\s+.*)?$/)
  if (!m) return null
  const name = m[1].toLowerCase()
  const known = COMMANDS.some(c => c.name === name || (c.aliases || []).includes(name))
  if (!known) return null
  return ('!' + name + (m[2] || '')).slice(0, 200)
}

// Short acknowledgements after a natural-language order is executed — the
// instant, always-works version (the model answers in seconds; an order
// acknowledgement in 5 seconds reads as lag, not manners).
const ACK_LINES = ['on it', 'way', 'doing it now', 'sure, on it', 'already on it', 'okok on it', 'right away']

function ackLine () {
  return ACK_LINES[Math.floor(Math.random() * ACK_LINES.length)]
}

module.exports = { Brain, sanitizeLine, fallbackLine, tacticalFallback, orderSystemPrompt, commandUsages, parseCommand, ackLine }
