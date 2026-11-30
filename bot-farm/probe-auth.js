'use strict'

// One-shot diagnostic: join ONE bot, log every line the server sends and
// every auth command we reply with. Answers "what does AuthMe actually say?"
// without opening a connection flood (Aternos IP-bans on floods).
//
//   node probe-auth.js            <- fresh name, no stored password
//   node probe-auth.js known      <- a name that HAS a stored password
//                                   (reproduces the /login-on-fresh-server bug)

const mineflayer = require('mineflayer')
const config = require('./config.json')
const { resolveAddress } = require('./src/srv')
const { matchAuthPrompt, randomPassword } = require('./src/auth')

const KNOWN_NAME = process.argv.includes('known')
const name = KNOWN_NAME ? 'PrismPanda162' : 'Probe' + Math.floor(Math.random() * 9000 + 1000)
const pw = KNOWN_NAME ? '8PZJX0hfay99' : randomPassword(12)

const stamp = () => new Date().toISOString().slice(11, 23)
const log = (...a) => console.log(stamp(), ...a)

async function main () {
  const addr = await resolveAddress(config.host, config.port)
  log(`connecting ${name} -> ${addr.host}:${addr.port} @ ${config.version}`)
  log(`local pw = ${pw}   (${KNOWN_NAME ? 'KNOWN/registered-locally' : 'fresh'})`)

  const bot = mineflayer.createBot({
    host: addr.host,
    port: addr.port,
    username: name,
    auth: 'offline',
    version: config.version,
    viewDistance: 4,
    hideErrors: true
  })

  let joined = false
  bot.on('spawn', () => {
    if (joined) return
    joined = true
    log('*** SPAWNED (fully in game) ***')
    // Same shape as manager.authenticate(): proactive send after sendDelayMs.
    setTimeout(() => {
      if (bot._client?.closed) return
      const line = KNOWN_NAME
        ? `/${config.auth.loginCommand} ${pw}`
        : (config.auth.registerConfirm
            ? `/${config.auth.registerCommand} ${pw} ${pw}`
            : `/${config.auth.registerCommand} ${pw}`)
      log('>> PROACTIVE', line)
      try { bot.chat(line) } catch (e) { log('chat error', e.message) }
    }, config.auth.sendDelayMs)
  })

  const seen = new Set()
  bot.on('message', (json, pos) => {
    let text = ''
    try {
      text = typeof json === 'string' ? json : bot.chatToString(json)
    } catch (_) { text = String(json) }
    if (!text) return
    log(`[chat/${pos}]`, JSON.stringify(text))

    const p = matchAuthPrompt(text)
    if (p) {
      const key = `${p.type}:${text}`
      if (seen.has(key)) return
      seen.add(key)
      const line = p.type === 'login'
        ? `/${config.auth.loginCommand} ${pw}`
        : (config.auth.registerConfirm
            ? `/${config.auth.registerCommand} ${pw} ${pw}`
            : `/${config.auth.registerCommand} ${pw}`)
      log(`>> ANSWERED ${p.type} prompt (confirm=${p.confirm})`, line)
      try { bot.chat(line) } catch (e) { log('chat error', e.message) }
    }
  })

  // Not everyone renders via 'message'; catch the legacy path too.
  bot.on('chat', (username, msg) => { if (username) log(`[chat] <${username}> ${msg}`) })
  bot.on('kicked', d => log('KICKED:', typeof d === 'string' ? d : JSON.stringify(d)))
  bot.on('error', e => log('ERROR:', e.message))
  bot.on('end', r => log('END:', r))

  setTimeout(() => { log('done, quitting'); try { bot.quit() } catch (_) {} ; process.exit(0) }, 45000)
}

main().catch(e => { log('fatal', e.message); process.exit(1) })
