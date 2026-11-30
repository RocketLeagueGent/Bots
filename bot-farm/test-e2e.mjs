// test-e2e.mjs — end-to-end proxy test: CONNECT + REAL Minecraft status
// handshake + JSON response required. This is exactly what a bot does, so
// proxies that say "200" then drop the socket (my earlier probe's blind spot)
// are exposed here.
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const LIST = process.argv[2] || path.join(ROOT, 'proxies_fast.txt')
// Default target = the farm's configured endpoint (config.json); argv still
// overrides for ad-hoc runs. The hardcoded old-Aternos default went stale
// when the server moved — a dead default silently fails every probe.
let CFG = {}
try { CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) } catch (_) {}
const HOST = process.argv[4] || CFG.host || 'Opencode.aternos.me'
const PORT = Number(process.argv[5]) || Number(CFG.port) || 62877
const N = Number(process.argv[3] || 12)

function varint (n) {
  const b = []
  do { let x = n & 0x7f; n >>>= 7; if (n !== 0) x |= 0x80; b.push(x) } while (n !== 0)
  return Buffer.from(b)
}
function mcString (s) { const t = Buffer.from(s, 'utf8'); return Buffer.concat([varint(t.length), t]) }
function packet (id, payload) { const body = Buffer.concat([varint(id), payload]); return Buffer.concat([varint(body.length), body]) }
function handshake () {
  return packet(0x00, Buffer.concat([varint(767), mcString(HOST), Buffer.from([(PORT >> 8) & 0xff, PORT & 0xff]), varint(1)]))
}
const statusReq = () => Buffer.from([0x01, 0x00]) // len=1, id=0x00 (status request)

function test (proxyLine) {
  return new Promise(resolve => {
    const t0 = Date.now()
    let done = false
    const finish = (ok, why) => { if (done) return; done = true; try { sock.destroy() } catch (_) {}; resolve({ proxy: proxyLine, ok, why, ms: Date.now() - t0 }) }
    let u, sock
    let phase = 'tcp'
    let buf = Buffer.alloc(0)
    let sent = false
    if (proxyLine === 'direct') {
      // control mode: same MC status handshake, no proxy at all
      const sock2 = net.connect({ host: HOST, port: PORT, timeout: 5000 })
      sock = sock2
      sock2.on('connect', () => { phase = 'status'; sock2.write(Buffer.concat([handshake(), statusReq()])) })
      sock2.on('data', d => { buf = Buffer.concat([buf, d]); check() })
      sock2.on('timeout', () => finish(false, phase + ' timeout'))
      sock2.on('error', e => finish(false, phase + ' ' + e.code))
      sock2.on('close', () => finish(false, phase + ' closed'))
      return
    }
    try { u = new URL(proxyLine.includes('://') ? proxyLine : 'http://' + proxyLine) } catch (_) { return finish(false, 'bad url') }
    const isSocks = u.protocol === 'socks5:'
    let socksStage = 'greet'
    sock = net.connect({ host: u.hostname, port: Number(u.port), timeout: 3000 })
    sock.on('connect', () => {
      phase = 'connect'
      if (isSocks) {
        socksStage = 'greet'
        sock.write(Buffer.from([0x05, 0x01, 0x00])) // version 5, 1 method, no-auth
      } else {
        sock.write(`CONNECT ${HOST}:${PORT} HTTP/1.1\r\nHost: ${HOST}:${PORT}\r\n\r\n`)
      }
      sock.setTimeout(6000)
    })
    sock.on('data', d => {
      buf = Buffer.concat([buf, d])
      if (!sent) {
        if (isSocks) {
          if (socksStage === 'greet') {
            if (buf.length < 2) return
            if (buf[0] !== 0x05 || buf[1] !== 0x00) return finish(false, 'socks greet rejected: ' + buf.subarray(0, 2).toString('hex'))
            buf = buf.subarray(2)
            const host = Buffer.from(HOST, 'utf8')
            const portBuf = Buffer.alloc(2); portBuf.writeUInt16BE(PORT, 0)
            sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, portBuf]))
            socksStage = 'reply'
            return
          }
          // socksStage === 'reply': ver,rep,rsv,atyp + bound addr + bound port
          if (buf.length < 4) return
          if (buf[0] !== 0x05) return finish(false, 'not socks5')
          if (buf[1] !== 0x00) return finish(false, 'socks connect rep 0x' + buf[1].toString(16))
          let need = 2
          if (buf[3] === 0x01) need += 4
          else if (buf[3] === 0x03) { if (buf.length < 5) return; need += 1 + buf[4] }
          else if (buf[3] === 0x04) need += 16
          else return finish(false, 'bad atyp ' + buf[3])
          if (buf.length < 4 + need) return
          buf = buf.subarray(4 + need)
          sent = true
          phase = 'status'
          sock.write(Buffer.concat([handshake(), statusReq()]))
          if (buf.length) check()
          return
        }
        const idx = buf.indexOf('\r\n\r\n')
        if (idx === -1) return
        const head = buf.subarray(0, idx).toString('latin1')
        const code = Number((head.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/) || [])[1])
        if (!(code >= 200 && code < 300)) return finish(false, 'connect ' + (code || '?'))
        buf = buf.subarray(idx + 4)
        sent = true
        phase = 'status'
        sock.write(Buffer.concat([handshake(), statusReq()]))
        if (buf.length) check()
      } else check()
    })
    function check () {
      // response: varint len, varint id(0), varint slen, json...
      if (buf.length < 3) return
      try {
        // naive varint reads
        let p = 0
        const rv = () => { let n = 0, s = 0, b; do { b = buf[p++]; if (b === undefined) throw new Error('eof'); n |= (b & 0x7f) << s; s += 7 } while (b & 0x80); return n >>> 0 }
        const save = p
        const len = rv(); void save
        if (buf.length < p + len) return // wait for more
        const id = rv(); void id
        const slen = rv()
        const json = buf.subarray(p, p + slen).toString('utf8')
        const parsed = JSON.parse(json)
        finish(true, 'status ok players=' + (parsed.players && parsed.players.online + '/' + parsed.players.max))
      } catch (e) {
        if (e.message === 'eof') return // need more data
        finish(false, 'bad status: ' + e.message + ' head=' + buf.subarray(0, 30).toString('latin1').replace(/[^\x20-\x7e]/g, '.'))
      }
    }
    sock.on('timeout', () => finish(false, phase + ' timeout'))
    sock.on('error', e => finish(false, phase + ' ' + e.code))
    sock.on('close', () => finish(false, phase + ' closed'))
  })
}

const lines = fs.readFileSync(LIST, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, N)
console.log(`e2e testing ${lines.length} proxies from ${path.basename(LIST)} against ${HOST}:${PORT} (real MC status handshake)`)
// Bounded worker pool: e2e sweeps run against thousands of entries at high
// parallelism without opening thousands of sockets at once.
const PARALLEL = Number(process.env.SWEEP_PARALLEL || 300)
const results = []
{
  let next = 0
  await Promise.all(Array.from({ length: Math.min(PARALLEL, lines.length) }, async () => {
    while (next < lines.length) results.push(await test(lines[next++]))
  }))
}
let ok = 0
for (const r of results) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'} ${String(r.ms).padStart(5)}ms  ${r.proxy.padEnd(30)} ${r.why}`)
  if (r.ok) ok++
}
console.log(`${ok}/${results.length} passed end-to-end`)
