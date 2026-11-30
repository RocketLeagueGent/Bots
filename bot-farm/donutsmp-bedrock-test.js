// Isolated DonutSMP Bedrock probe. One bot, offline mode, full event logging.
// Does NOT read or modify bedrock.config.json or config.json (Java farm).
// Env overrides: BHOST, BPORT, BVER, BUSER, BTIMEOUT, BWATCHDOG
const fs = require('fs')
const path = require('path')

const cfgPath = path.join(__dirname, 'donutsmp-bedrock.config.json')
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
const host = process.env.BHOST || cfg.host
const port = Number(process.env.BPORT || cfg.port)
const version = process.env.BVER || cfg.version || null
const username = process.env.BUSER || cfg.username || 'BedProbe01'
const connectTimeout = Number(process.env.BTIMEOUT || cfg.connectTimeout || 20000)
const watchdogMs = Number(process.env.BWATCHDOG || cfg.watchdogMs || 45000)

const logPath = path.resolve(__dirname, cfg.logFile || './donutsmp-bedrock-test.log')
const stream = fs.createWriteStream(logPath, { flags: 'a' })
const t0 = Date.now()
function log(line) {
  const msg = `[+${((Date.now() - t0) / 1000).toFixed(2)}s] ${line}`
  console.log(msg)
  stream.write(msg + '\n')
}

let createClient
try {
  ({ createClient } = require('bedrock-protocol'))
} catch (e) {
  log(`bedrock-protocol missing: ${e.message}`)
  process.exit(1)
}

log(`=== DonutSMP probe: ${username} -> ${host}:${port} offline=true version=${version || 'auto'} timeout=${connectTimeout}ms ===`)

const packets = []
let client
const opts = { host, port, username, offline: true, connectTimeout }
if (version) opts.version = version

try {
  client = createClient(opts)
  log('createClient returned')
} catch (err) {
  log(`createClient THREW: ${err && (err.stack || err.message || err)}`)
  stream.end()
  process.exit(2)
}

const interesting = new Set([
  'disconnect', 'play_status', 'resource_packs_info', 'resource_pack_stack',
  'start_game', 'set_entity_data', 'player_list', 'network_settings',
  'request_network_settings', 'client_cache_status', 'login', 'handshake',
  'server_to_client_handshake', 'client_to_server_handshake'
])

client.on('connect', () => log('event connect (RakNet session up)'))
client.on('session', () => log('event session'))
client.on('join', () => log('event join'))
client.on('spawn', () => log('event SPAWN'))
client.on('kick', (pkt) => log(`event KICK ${safe(pkt)}`))
client.on('error', (err) => log(`event ERROR ${err && (err.stack || err.message || err)}`))
client.on('close', (reason) => log(`event CLOSE ${safe(reason)}`))
client.on('end', (reason) => log(`event END ${safe(reason)}`))
client.on('disconnect', (pkt) => log(`event DISCONNECT ${safe(pkt)}`))
client.on('text', (pkt) => log(`event TEXT ${safe(pkt)}`))

client.on('packet', (pkt) => {
  const name = pkt && (pkt.fullName || pkt.name || pkt.data && pkt.data.name) || 'unknown'
  if (packets.length < 40) packets.push(name)
  if (interesting.has(name)) log(`pkt ${name} ${safe(pkt.data || pkt.params || {})}`)
})

function safe(v) {
  try {
    let s = typeof v === 'string' ? v : JSON.stringify(v)
    if (s && s.length > 400) s = s.slice(0, 400) + '…'
    return s
  } catch (_) { return String(v) }
}

setTimeout(() => {
  log(`watchdog: packets seen (${packets.length}): ${packets.join(', ') || 'NONE'}`)
  log(`watchdog: client status=${client && client.status}`)
  try { client && client.disconnect && client.disconnect() } catch (_) {}
  setTimeout(() => { stream.end(); process.exit(0) }, 500)
}, watchdogMs).unref()

process.on('uncaughtException', (err) => log(`uncaughtException ${err && (err.stack || err.message || err)}`))
process.on('unhandledRejection', (err) => log(`unhandledRejection ${err && (err.stack || err.message || err)}`))
