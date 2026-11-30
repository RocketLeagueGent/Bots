'use strict'

// ---------------------------------------------------------------------------
// Server List Ping.
//
// The "status" exchange is a two-packet handshake that any Minecraft server
// answers WITHOUT joining — so we get player count, max players, the MOTD and
// the advertised version while staying completely offline (no /register, no
// account, no slot consumed).
//
// Handshake -> Status Request -> Status Response (JSON).
//
// VarInt is Minecraft's variable-length integer: 7 data bits per byte, high
// bit set means "another byte follows".
// ---------------------------------------------------------------------------

const net = require('net')

function writeVarInt (value) {
  const bytes = []
  let v = value
  do {
    let temp = v & 0x7f
    v >>>= 7
    if (v !== 0) temp |= 0x80
    bytes.push(temp)
  } while (v !== 0)
  return Buffer.from(bytes)
}

function readVarInt (buf, offset) {
  let numRead = 0
  let result = 0
  let read
  do {
    if (offset + numRead >= buf.length) return null // incomplete
    read = buf[offset + numRead]
    result |= (read & 0x7f) << (7 * numRead)
    numRead++
    if (numRead > 5) return null // varints are at most 5 bytes
  } while ((read & 0x80) !== 0)
  return { value: result >>> 0, size: numRead }
}

function writeString (str) {
  const body = Buffer.from(str, 'utf8')
  return Buffer.concat([writeVarInt(body.length), body])
}

// A packet is: VarInt length, then VarInt packetId, then payload.
function buildPacket (packetId, payload) {
  const body = payload ? Buffer.concat([writeVarInt(packetId), payload]) : writeVarInt(packetId)
  return Buffer.concat([writeVarInt(body.length), body])
}

function ping (host, port, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port })
    let buffer = Buffer.alloc(0)
    let settled = false

    const done = (err, data) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (err) reject(err)
      else resolve(data)
    }

    const timer = setTimeout(() => done(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)

    socket.on('error', err => done(err))
    socket.on('connect', () => {
      // nextState 1 = status (2 would be login).
      const handshake = buildPacket(0x00, Buffer.concat([
        writeVarInt(776),       // protocol version; servers reply to status regardless
        writeString(host),      // server address
        Buffer.concat([Buffer.from([(port >> 8) & 0xff, port & 0xff])]), // port, big-endian u16
        writeVarInt(1)          // next state: status
      ]))
      socket.write(handshake)
      socket.write(buildPacket(0x00)) // status request
    })

    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])

      // Need: VarInt length + VarInt packetId + VarInt jsonLen, then the JSON.
      const len = readVarInt(buffer, 0)
      if (!len) return
      const id = readVarInt(buffer, len.size)
      if (!id) return
      const jsonLen = readVarInt(buffer, len.size + id.size)
      if (!jsonLen) return

      const start = len.size + id.size + jsonLen.size
      if (buffer.length < start + jsonLen.value) return // JSON not complete yet

      const json = buffer.slice(start, start + jsonLen.value).toString('utf8')
      let parsed
      try { parsed = JSON.parse(json) } catch (e) { return done(new Error('bad status JSON')) }
      done(null, parsed)
    })
  })
}

module.exports = { ping }

// Run directly: `node src/ping.js [host] [port]`
if (require.main === module) {
  const cfg = require('../config.json')
  const host = process.argv[2] || cfg.host
  const port = Number(process.argv[3] || cfg.port)

  console.log(`Pinging ${host}:${port} ...\n`)
  ping(host, port)
    .then(s => {
      // MOTD is usually a JSON text component; flatten it to plain text.
      const motd = typeof s.description === 'string'
        ? s.description
        : (s.description && (s.description.text || s.description.extra?.map(e => e.text).join(''))) || ''
      console.log(`  version    : ${s.version ? `${s.version.name} (protocol ${s.version.protocol})` : 'unknown'}`)
      console.log(`  players    : ${s.players ? `${s.players.online} online / ${s.players.max} max` : 'unknown'}`)
      if (s.players && Array.isArray(s.players.sample) && s.players.sample.length) {
        const names = s.players.sample.map(p => p.name)
        console.log(`  sample     : ${names.join(', ')}${s.players.sample.length < s.players.online ? ` …(+${s.players.online - names.length} more)` : ''}`)
      }
      console.log(`  motd      : ${motd.replace(/§./g, '').trim() || '(empty)'}`)
      console.log(`  favicon   : ${s.favicon ? 'yes (embedded server icon)' : 'no'}`)
      process.exit(0)
    })
    .catch(err => {
      console.error(`  FAILED: ${err.message}`)
      console.error('\n  Common causes: server is offline, wrong port, or a')
      console.error('  firewall/proxy is refusing the connection.')
      process.exit(1)
    })
}
