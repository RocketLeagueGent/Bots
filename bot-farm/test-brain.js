'use strict'

// THE HIVE BRAIN: one shared Cloud AI speaking for the swarm. Pinned here:
//
//   1. answer sanitation — one short chat line, no markdown, no quotes
//   2. the order interpreter — whitelisted players' plain speech becomes a
//      REAL command only from the existing table; anything else is NONE
//   3. the API contract — x-api-key header, use_data_feed false, system
//      prompt carries the persona (or the interpreter's rules)
//   4. resilience — timeouts, 5xx, a circuit breaker that stops hammering a
//      dead API, queue shedding instead of unbounded lag
//   5. farm behaviour — chat replies, self-prompted ambient lines, plain-
//      speech orders from the leader (and NEVER from strangers), battle
//      call rate limits, !ai
//   6. coordinator routing — !ai answers from exactly one shard, brain
//      toggle fans out, brainInfo merges shard stats

const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')

const { Brain, sanitizeLine, parseCommand, commandUsages, orderSystemPrompt, ackLine } = require('./src/brain')
const { COMMANDS } = require('./src/commands')
const { Farm } = require('./src/manager')
const { Coordinator } = require('./src/coordinator')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: Boolean(cond) })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`)
}

const silent = { info: () => {}, warn: () => {}, error: () => {} }
const baseCfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-'))
let baseUrl = '' // set once the mock server is listening

async function waitFor (fn, ms = 2000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fn()) return true
    await new Promise(r => setTimeout(r, 20))
  }
  return fn()
}

// --- mock Cloud API ---------------------------------------------------------
const requests = []
let mode = 'ok'      // 'ok' | 'err' | 'slow'
let answer = 'lol yeah totally'
let delayMs = 0

const server = http.createServer((req, res) => {
  let data = ''
  req.on('data', c => { data += c })
  req.on('end', () => {
    let body = {}
    try { body = JSON.parse(data) } catch (_) {}
    requests.push({ url: req.url, key: req.headers['x-api-key'], body })
    const respond = () => {
      if (mode === 'err') {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'boom' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, answer: typeof answer === 'function' ? answer(body) : answer }))
    }
    if (mode === 'slow' || delayMs) setTimeout(respond, delayMs || 300)
    else respond()
  })
})

function brainCfg (over = {}) {
  return {
    enabled: true,
    baseUrl,
    apiKey: 'test-key',
    replyChance: 1, replyGapMs: 0, interpGapMs: 0,
    minIntervalMs: 0, maxConcurrent: 2, maxQueue: 6,
    timeoutMs: 2000, failLimit: 4, coolMs: 30000,
    ambientEveryMs: 50, orchestrate: true,
    ...over
  }
}

function onlineBot (f, name) {
  const said = []
  const bot = {
    username: name,
    health: 20,
    entity: { position: { x: 0, y: 64, z: 0, distanceTo: () => 1, offset: () => null }, height: 1.8, username: name },
    players: {}, entities: {}, inventory: { items: () => [] }, heldItem: null,
    _client: { closed: false },
    pathfinder: { isMoving: () => false, stop () {}, setGoal () {}, setMovements () {} },
    setControlState () {}, clearControlStates () {},
    chat: m => said.push(m),
    _farm: { name, mode: 'idle', persona: 'wanderer' }
  }
  f.bots.set(name, bot)
  return { bot, said }
}

function newFarm (brainOver = {}) {
  return new Farm({ ...baseCfg, brain: brainCfg(brainOver) }, silent, {
    names: [], trustFile: path.join(tmp, `f${Math.random().toString(36).slice(2)}.json`)
  })
}

async function main () {
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  baseUrl = `http://127.0.0.1:${server.address().port}`

  // --- 1. answer sanitation ------------------------------------------------
  {
    check('markdown is stripped', sanitizeLine('**nice** `bro` ~wow~', 110) === 'nice bro wow')
    check('newlines collapse to one line', sanitizeLine('line one\nline two', 110) === 'line one line two')
    check('surrounding quotes are dropped', sanitizeLine('"on my way"', 110) === 'on my way')
    check('first sentence wins when it stands alone',
      sanitizeLine('On my way. Also I saw Steve near spawn.', 110) === 'On my way.')
    check('long single sentence is hard-capped',
      (() => { const s = sanitizeLine('x'.repeat(300), 110); return s.length <= 110 && s.endsWith('...') })())
    check('empty answers become null', sanitizeLine('   ', 110) === null && sanitizeLine(undefined, 110) === null)
  }

  // --- 2. order interpreter parsing ----------------------------------------
  {
    const usages = commandUsages(COMMANDS)
    check('prompt is built from real command syntax',
      usages.length > 10 && usages.every(u => u.startsWith('!')), usages.slice(0, 3))
    check('help/brain/perf are not offered as swarm orders',
      !usages.some(u => /!help|!brain|!perf/.test(u)), usages)
    check('interpreter prompt demands NONE for chatter',
      /NONE/.test(orderSystemPrompt(usages)))

    check('a known command is extracted', parseCommand('!follow me', COMMANDS) === '!follow me')
    check('case is normalised', parseCommand('!Follow me', COMMANDS) === '!follow me')
    check('markdown around a command is stripped', parseCommand('!**come** here', COMMANDS) === '!come here')
    check('a hallucinated command is rejected', parseCommand('!fly to the moon', COMMANDS) === null)
    check('NONE is not a command', parseCommand('NONE', COMMANDS) === null)
    check('an order buried in prose is rejected',
      parseCommand('Sure, doing !come now', COMMANDS) === null)
    check('non-strings are rejected', parseCommand(null, COMMANDS) === null)
    check('acks are short lines', ackLine().length < 20)
  }

  // --- 3. Brain vs the mock API --------------------------------------------
  {
    const b = new Brain({ brain: brainCfg() }, silent)
    requests.length = 0

    const line = await b.chat({ message: 'test', persona: { name: 'TestBot', vibe: 'chill' } })
    check('chat() returns the model answer', line === 'lol yeah totally', line)
    check('request went to /chat', requests[0] && requests[0].url === '/chat')
    check('x-api-key header carries the key', requests[0].key === 'test-key')
    check('use_data_feed is off (private data never enters game chat)',
      requests[0].body.use_data_feed === false, requests[0].body)
    check('system_prompt carries the persona',
      /TestBot/.test(requests[0].body.system_prompt), requests[0].body.system_prompt)
    check('stats count the answer', b.stats.answered === 1 && b.status().state === 'idle', b.status())

    // system override (the interpreter path)
    requests.length = 0
    await b.chat({ message: 'x', system: 'CUSTOM RULES' })
    check('an explicit system prompt overrides the persona one',
      requests[0].body.system_prompt === 'CUSTOM RULES', requests[0].body.system_prompt)

    // disabled brain never touches the network
    const off = new Brain({ brain: { baseUrl, apiKey: '' } }, silent)
    requests.length = 0
    const offLine = await off.chat({ message: 'x' })
    check('a brain without a key is inert (no request)', offLine === null && requests.length === 0)
    check('the inert brain explains itself', /key/i.test(off.status().lastError || ''), off.status())
  }

  // --- 4. resilience: timeout, 5xx, breaker, queue shedding ----------------
  {
    // timeout
    mode = 'slow'
    const tb = new Brain({ brain: brainCfg({ timeoutMs: 100, failLimit: 9 }) }, silent)
    const tl = await tb.chat({ message: 'slow' })
    check('a slow model times out to null, not a hang', tl === null && tb.stats.failed === 1, tb.status())
    mode = 'ok'

    // 5xx + breaker
    mode = 'err'
    const cb = new Brain({ brain: brainCfg({ failLimit: 2, coolMs: 60000 }) }, silent)
    requests.length = 0
    const r1 = await cb.chat({ message: 'a' })
    const r2 = await cb.chat({ message: 'b' })
    check('server errors resolve to null', r1 === null && r2 === null)
    check('consecutive failures open the breaker', cb.status().state === 'cooling', cb.status())
    const r3 = await cb.chat({ message: 'c' })
    check('while cooling, nothing is even sent', r3 === null && requests.length === 2, requests.length)
    mode = 'ok'

    // queue shedding
    mode = 'slow'
    const qs = new Brain({ brain: brainCfg({ maxConcurrent: 1, maxQueue: 1, timeoutMs: 3000, failLimit: 9 }) }, silent)
    const p1 = qs.chat({ message: 'a' })
    const p2 = qs.chat({ message: 'b' })
    const r3b = await qs.chat({ message: 'c' }) // queue full: shed NOW
    check('a full queue sheds load immediately', r3b === null && qs.stats.dropped === 1)
    const [a1, a2] = await Promise.all([p1, p2])
    check('queued jobs still complete', a1 === 'lol yeah totally' && a2 === 'lol yeah totally', [a1, a2])
    mode = 'ok'
  }

  // --- 5. farm behaviour ----------------------------------------------------
  {
    // brainInfo / status / toggle
    const f = newFarm()
    check('Farm.brainInfo() reports the brain', f.brainInfo().enabled === true && f.brainInfo().keySet === true)
    check('status() embeds brain state', f.status().brain && f.status().brain.state !== undefined)
    f.brainToggle(false)
    check('!brain off disables it', f.brain.enabled === false)
    f.brain.coolUntil = Date.now() + 99999
    f.brainToggle(true)
    check('!brain on re-arms it and clears the breaker cooldown',
      f.brain.enabled === true && f.brain.coolUntil === 0)

    // ring buffer + reply flow
    const f2 = newFarm()
    const { said } = onlineBot(f2, 'TestBot')
    requests.length = 0
    f2.noteChat('SomePlayer', 'hey guys whats up')
    check('chat is recorded once (dedup across bots)', f2._chatLog.length === 1, f2._chatLog)
    f2.noteChat('SomePlayer', 'hey guys whats up') // a second bot hears the same line
    check('the duplicate line from another bot is not re-recorded', f2._chatLog.length === 1)
    check('the swarm answers in a bot voice',
      await waitFor(() => said.includes('lol yeah totally')), said)
    check('the reply speaks AS the picked bot', /TestBot/.test(requests[0].body.system_prompt))

    // reply scheduling is skipped while the brain is off
    const f3 = newFarm()
    onlineBot(f3, 'SilentBot')
    f3.brainToggle(false)
    requests.length = 0
    f3.noteChat('SomePlayer', 'anyone there?')
    await new Promise(r => setTimeout(r, 150))
    check('with the brain off, chat gets silence (no requests)', requests.length === 0)

    // plain-speech ORDERS from the leader
    const f4 = newFarm()
    const sp4 = onlineBot(f4, 'HiveBot')
    answer = body => /translate/i.test(body.system_prompt) ? '!come' : 'yo'
    requests.length = 0
    f4.noteChat(baseCfg.leader, 'come here everyone')
    check('a leader order attempt is sent to the translator',
      await waitFor(() => requests.some(r => /translate/i.test(r.body.system_prompt || ''))), requests.length)
    check('the translated command was EXECUTED (its own confirmation was said)',
      await waitFor(() => sp4.said.some(l => /coming to you/.test(l))), sp4.said)
    const ACKS = ['on it', 'way', 'doing it now', 'sure, on it', 'already on it', 'okok on it', 'right away']
    check('a short local ack follows the order',
      sp4.said.some(l => ACKS.includes(l)), sp4.said)

    // strangers get NO interpretation
    const f5 = newFarm({ replyChance: 0 })
    onlineBot(f5, 'HiveBot')
    f5.brain.replyChance = 0
    requests.length = 0
    f5.noteChat('Stranger', 'come here everyone')
    await new Promise(r => setTimeout(r, 150))
    check('a stranger saying the same words triggers no interpreter call', requests.length === 0)

    // !ai
    const f6 = newFarm()
    const sp6 = onlineBot(f6, 'HiveBot')
    answer = 'the owner says hi to the whole server'
    requests.length = 0
    const aiOk = f6.ai('say hi to everyone', baseCfg.leader)
    check('!ai accepts the prompt', aiOk === 1)
    check('!ai delivers an AI-written line from one bot',
      await waitFor(() => sp6.said.includes('the owner says hi to the whole server')), sp6.said)
    f6.brainToggle(false)
    const aiOff = f6.ai('say hi', baseCfg.leader)
    check('!ai refuses politely when the brain is off', aiOff && aiOff.ok === false, aiOff)

    // battle-call rate limits
    const f7 = newFarm()
    const sp7 = onlineBot(f7, 'FightBot')
    answer = 'pushing Enemy!'
    requests.length = 0
    f7.noteTactical(sp7.bot, 'engage', { target: 'Enemy', health: 10 })
    await waitFor(() => requests.length > 0)
    check('a battle event reaches the model', requests.length === 1)
    f7.noteTactical(sp7.bot, 'hurt', { health: 4 }) // same bot, inside cooldown
    await new Promise(r => setTimeout(r, 120))
    check('per-bot tactical cooldown suppresses battle spam', requests.length === 1, requests.length)
    check('the battle call is spoken',
      await waitFor(() => sp7.said.includes('pushing Enemy!')), sp7.said)

    // self-prompted ambient speech (both directions)
    const f8 = newFarm()
    const sp8 = onlineBot(f8, 'HiveBot')
    answer = 'NONE'
    requests.length = 0
    f8._nextAmbientAt = 0
    f8.tickAll()
    await waitFor(() => requests.length > 0)
    check('ambient self-prompting asks about the bot\'s own situation',
      /currently/i.test(requests[0].body.message), requests[0].body.message)
    await new Promise(r => setTimeout(r, 120))
    check('NONE means silence', sp8.said.length === 0, sp8.said)
    answer = 'this place is kinda dead ngl'
    f8._nextAmbientAt = 0
    f8.tickAll()
    check('an ambient line worth saying IS said',
      await waitFor(() => sp8.said.includes('this place is kinda dead ngl')), sp8.said)
    answer = 'lol yeah totally'
  }

  // --- 6. coordinator routing ----------------------------------------------
  {
    const c = new Coordinator({ ...baseCfg, trustFile: path.join(tmp, 'coord.json') }, silent)
    check('!ai without shards fails politely', (() => {
      const r = c.ai('hi', 'x')
      return r && r.ok === false
    })())

    const posted = []
    c.workers.set(0, { postMessage: m => posted.push([0, m]) })
    c.workers.set(1, { postMessage: m => posted.push([1, m]) })
    posted.length = 0
    const r1 = c.ai('say hi', baseCfg.leader)
    const r2 = c.ai('say bye', baseCfg.leader)
    check('!ai is answered by exactly one shard', r1 === 1 && r2 === 1 && posted.length === 2, posted)
    check('shards take turns answering !ai', posted[0][0] !== posted[1][0], posted.map(p => p[0]))
    check('the prompt travels to the worker',
      posted[0][1].type === 'ai' && posted[0][1].prompt === 'say hi', posted[0][1])

    posted.length = 0
    c.brainToggle(false)
    check('brain toggle fans out to every shard',
      posted.length === 2 && posted.every(([, m]) => m.type === 'brain' && m.enabled === false), posted)

    c.shards.set(0, { names: [], status: { bots: [], brain: { enabled: true, answered: 5, failed: 1, queue: 0, state: 'idle' } } })
    c.shards.set(1, { names: [], status: { bots: [], brain: { enabled: true, answered: 7, failed: 0, queue: 2, state: 'cooling', lastError: 'http 500' } } })
    const info = c.brainInfo()
    check('brainInfo merges shard stats', info.answered === 12 && info.failed === 1 && info.queue === 2, info)
    check('brainInfo flags a cooling shard and carries its error',
      info.cooling === 1 && info.lastError === 'http 500', info)
    check('coordinator status() embeds brain', c.status().brain && c.status().brain.answered === 12)
  }

  server.close()
  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(failed.length
    ? `BRAIN TEST FAILED (${failed.length}/${results.length} checks)`
    : `BRAIN TEST PASSED (${results.length} checks)`)
  process.exit(failed.length ? 1 : 0)
}

main().catch(e => { console.error('FAIL', e); process.exit(1) })
