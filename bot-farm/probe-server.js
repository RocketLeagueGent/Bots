'use strict'
// Diagnostic: raw TCP reachability + real mineflayer connect attempt to the
// friend's server. Tells us whether 26.1 bots can join a 26.2 Paper server.
const net = require('net')
const mineflayer = require('mineflayer')

const HOST = 'mc.sarris.dev'
const PORT = 25565

function tcpTest () {
  return new Promise(resolve => {
    const sock = new net.Socket()
    const done = result => { try { sock.destroy() } catch (_) {}; resolve(result) }
    sock.setTimeout(8000, () => done({ ok: false, why: 'TCP timeout (no SYN-ACK)' }))
    sock.once('connect', () => done({ ok: true, why: 'TCP connect OK' }))
    sock.once('error', err => done({ ok: false, why: 'TCP error: ' + (err.code || err.message) }))
    sock.connect(PORT, HOST)
  })
}

function mcConnect (version) {
  return new Promise(resolve => {
    let settled = false
    const finish = result => { if (settled) return; settled = true; try { bot.quit() } catch (_) {}; resolve(result) }
    let bot
    try {
      bot = mineflayer.createBot({
        host: HOST, port: PORT, username: 'BotProbe' + Math.floor(Math.random() * 1000),
        auth: 'offline', version, hideErrors: true, checkTimeoutInterval: 10000
      })
    } catch (e) { return resolve({ ok: false, why: 'createBot threw: ' + e.message }) }
    bot.once('login', () => finish({ ok: true, why: `login OK as protocol ${version}` }))
    bot.once('spawn', () => finish({ ok: true, why: `spawned OK as protocol ${version}` }))
    bot.once('error', err => finish({ ok: false, why: `error(${version}): ` + (err.message || err) }))
    bot.once('kicked', reason => finish({ ok: false, why: `kicked(${version}): ` + (typeof reason === 'string' ? reason : JSON.stringify(reason)) }))
    setTimeout(() => finish({ ok: false, why: `no login/spawn within 12s (protocol ${version})` }), 12000)
  })
}

;(async () => {
  console.log('== TCP reachability ==')
  const tcp = await tcpTest()
  console.log(`  ${HOST}:${PORT} ->`, tcp.why)
  if (!tcp.ok) { console.log('\nPort unreachable, skipping MC connect.'); process.exit(0) }

  console.log('\n== mineflayer connect (version 26.1, newest the stack supports) ==')
  const r = await mcConnect('26.1')
  console.log('  ->', r.why)
  process.exit(0)
})()
