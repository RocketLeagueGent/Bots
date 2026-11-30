'use strict'
// Verbose single-bot probe: capture the REAL disconnect reason at login.
const mineflayer = require('mineflayer')

const HOST = 'mc.sarris.dev'
const PORT = 25565
const VERSION = '26.1'

console.log(`Probing ${HOST}:${PORT} as protocol ${VERSION} ...\n`)

const bot = mineflayer.createBot({
  host: HOST,
  port: PORT,
  username: 'BotProbe' + Math.floor(Math.random() * 10000),
  auth: 'offline',
  version: VERSION,
  hideErrors: false,          // do NOT swallow the real error
  checkTimeoutInterval: 15000
})

bot.on('login', () => console.log('[event] login (got past handshake + encryption)'))
bot.on('spawn', () => { console.log('[event] SPAWNED - join succeeded!'); process.exit(0) })
bot.on('health', () => console.log('[event] health (in-world)'))

bot.on('kick_before_login', reason => {
  console.log('[kick_before_login]', typeof reason === 'string' ? reason : JSON.stringify(reason, null, 2))
})
bot.on('kicked', reason => {
  console.log('[kicked]', typeof reason === 'string' ? reason : JSON.stringify(reason, null, 2))
})
bot.on('error', err => {
  console.log('[error]', err.code || '', err.message || err)
})
bot.on('end', reason => {
  console.log('[end]', reason || '(no reason given)')
  process.exit(0)
})
// Log raw login-state packets to see exactly where it dies
bot._client.on('packet', (data, meta) => {
  if (['disconnect', 'login_disconnect', 'kick_disconnect', 'game_profile', 'compress', 'encryption_begin', 'set_compression'].includes(meta.name)) {
    console.log('[packet]', meta.name, JSON.stringify(data).slice(0, 400))
  }
})

setTimeout(() => { console.log('\n[timer] no resolution after 20s'); process.exit(0) }, 20000)
