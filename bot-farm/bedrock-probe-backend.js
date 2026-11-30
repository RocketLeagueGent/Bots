// Minimal RakNet handshake probe across backends, to isolate connect vs ping.
const bedrock = require('bedrock-protocol')

const host = process.env.BHOST || 'Opencode.aternos.me'
const port = Number(process.env.BPORT || 19132)
const backend = process.env.BACKEND || 'jsp-raknet'
const version = process.env.BVER || '1.21.80'

console.log(`probe backend=${backend} host=${host}:${port} version=${version}`)

const client = bedrock.createClient({
  host,
  port,
  username: 'PROBE1',
  offline: true,
  version,
  raknetBackend: backend,
  connectTimeout: 25000,
  skipPing: false
})

let done = false
function finish (msg) {
  if (done) return
  done = true
  console.log('RESULT', msg)
  try { client.close() } catch {}
  setTimeout(() => process.exit(0), 300)
}

client.on('connect', () => console.log('EVENT connect (raknet up)'))
client.on('spawn', () => { console.log('EVENT spawn'); finish('SPAWNED') })
client.on('join', () => console.log('EVENT join'))
client.on('text', (p) => console.log('TEXT', p?.source_name, String(p?.message).slice(0, 120)))
client.on('kick', (p) => finish('KICKED ' + JSON.stringify(p).slice(0, 200)))
client.on('error', (e) => { console.log('EVENT error', e?.message); finish('ERROR ' + e?.message) })
client.on('close', () => { console.log('EVENT close'); finish('CLOSED') })

setTimeout(() => finish('TIMEOUT_35s'), 35000)
