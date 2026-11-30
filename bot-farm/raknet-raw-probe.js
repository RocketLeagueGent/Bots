// Raw UDP RakNet probe: distinguishes "ping works but connect-request dropped"
// from "whole UDP path broken". No bedrock-protocol involvement.
const dgram = require('dgram')
const crypto = require('crypto')

const HOST = process.env.BHOST || 'Opencode.aternos.me'
const PORT = Number(process.env.BPORT || 19132)
const MAGIC = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex')

function log (...a) { console.log(new Date().toISOString().slice(11, 19), ...a) }

function unconnectedPing () {
  const b = Buffer.alloc(1 + 8 + 16 + 8)
  b.writeUInt8(0x01, 0)                                  // ID_UNCONNECTED_PING
  b.writeBigUInt64BE(BigInt(Date.now()), 1)              // time
  MAGIC.copy(b, 9)
  crypto.randomBytes(8).copy(b, 25)                      // client GUID
  return b
}

function openConnectionRequest1 (mtu, proto) {
  const b = Buffer.alloc(mtu)
  b.writeUInt8(0x05, 0)                                  // ID_OPEN_CONNECTION_REQUEST_1
  MAGIC.copy(b, 1)
  b.writeUInt8(proto, 17)                                // RakNet protocol version
  return b                                              // rest stays 0x00 padding
}

function name (id) {
  return ({
    0x05: 'OPEN_CONNECTION_REQUEST_1',
    0x06: 'OPEN_CONNECTION_REPLY_1',
    0x07: 'OPEN_CONNECTION_REQUEST_2',
    0x08: 'OPEN_CONNECTION_REPLY_2',
    0x09: 'CONNECTION_REQUEST',
    0x10: 'CONNECTION_REQUEST_ACCEPTED',
    0x19: 'INCOMPATIBLE_PROTOCOL_VERSION',
    0x1c: 'UNCONNECTED_PONG'
  })[id] || ('0x' + id.toString(16))
}

const sock = dgram.createSocket('udp4')
const seen = new Set()

sock.on('error', (e) => { log('SOCKET ERROR', e.message); process.exit(1) })
sock.on('message', (msg, rinfo) => {
  const id = msg[0]
  const n = name(id)
  seen.add(n)
  log(`RECV ${n} (${msg.length}B) from ${rinfo.address}:${rinfo.port}`)
  if (id === 0x1c) {
    // pong: id(1) time(8) guid(8) magic(16) strlen(2) motd
    const magicOk = msg.slice(17, 33).equals(MAGIC)
    const len = msg.readUInt16BE(33)
    log('  magic=' + (magicOk ? 'OK' : 'BAD') + ' motd=' + msg.slice(35, 35 + len).toString('utf8'))
  }
  if (id === 0x06) {
    log('  serverGuid=' + msg.slice(17, 25).toString('hex') +
        ' security=' + msg[25] + ' mtu=' + msg.readUInt16BE(26))
  }
  if (id === 0x19) log('  serverProto=' + msg.readUInt16BE(1) + ' serverVersion=' + msg.slice(3, 23).toString('utf8').replace(/\0+$/, ''))
})

sock.bind(() => {
  log(`bound local ${sock.address().address}:${sock.address().port} -> ${HOST}:${PORT}`)
  // 1) stateless ping
  sock.send(unconnectedPing(), PORT, HOST, (e) => log(e ? 'send ping ERR ' + e.message : 'SENT UNCONNECTED_PING'))

  // 2) connection-request-1 at a few MTU sizes and RakNet protocol versions
  const tries = [[1492, 11], [1200, 11], [576, 11], [1492, 10], [1492, 9]]
  tries.forEach(([mtu, proto], i) => {
    setTimeout(() => {
      sock.send(openConnectionRequest1(mtu, proto), PORT, HOST,
        (e) => log(e ? 'send ocr1 ERR ' + e.message : `SENT OPEN_CONNECTION_REQUEST_1 mtu=${mtu} proto=${proto}`))
    }, 400 + i * 500)
  })

  setTimeout(() => {
    log('RECEIVED TYPES: ' + ([...seen].join(', ') || 'NONE'))
    log('VERDICT: ' + (
      seen.has('OPEN_CONNECTION_REPLY_1')
        ? 'RakNet connect supported — problem is in client library/protocol layer'
        : seen.has('UNCONNECTED_PONG')
          ? 'PING ONLY — connection-request packets are dropped/filtered upstream'
          : 'NOTHING — UDP to this port is blocked or wrong address'
    ))
    sock.close()
    process.exit(0)
  }, 3600)
})
