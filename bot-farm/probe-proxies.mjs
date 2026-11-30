// probe-proxies.mjs — one-shot CONNECT prefilter of the raw public proxy
// list down to proxies that ACTUALLY relay to our Minecraft endpoint,
// ranked by latency. (sweep-loop.mjs is the continuous variant: it verifies
// with a REAL MC status handshake and maintains the same output file.)
//
// Why: the farm burns an 8s tunnel handshake on every dead entry, which is
// what made joins crawl. Probing (CONNECT <config host:port>, expect 2xx)
// against the exact dial target the farm uses turns the lottery raw list
// into a small fast pool, so joins start immediately.
//
// Target AND output both come from config.json (host/port, proxies.file),
// so the probe can never drift from what the farm dials — the old hardcoded
// Aternos target verified against a dead server, and the old proxies_fast.txt
// output was read by nothing.
//
// HTTP-CONNECT probing only: socks5 entries cannot answer a CONNECT request
// (they need the SOCKS handshake, which test-e2e.mjs performs), so they are
// skipped here and left for the sweep.
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(ROOT, '..', 'proxies_http.txt')
let CFG = {}
try { CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) } catch (_) {}
const TARGET_HOST = CFG.host || 'Opencode.aternos.me'
const TARGET_PORT = Number(CFG.port) || 62877
// The file the farm actually reads (config.proxies.file) — writing anywhere
// else left the probe's results unused by the running pool.
const OUT = path.resolve(ROOT, (CFG.proxies && CFG.proxies.file) || 'proxies_verified.txt')
const CONNECT_TIMEOUT = 2500   // TCP connect to the proxy
const REPLY_TIMEOUT = 3000     // CONNECT response from the proxy
const PARALLEL = 120
const KEEP = 250               // max fast entries to keep
const GOOD_MS = 2000           // latency ceiling for "good"

const parsed = fs.readFileSync(SRC, 'utf8')
  .split(/\r?\n/)
  .map(l => l.trim())
  .filter(l => l && !l.startsWith('#'))
  .map(l => { try { return new URL(l.includes('://') ? l : 'http://' + l) } catch (_) { return null } })
  .filter(Boolean)
const socks5 = parsed.filter(u => u.protocol === 'socks5:').length
const entries = parsed
  .filter(u => u.protocol !== 'socks5:')
  .map(u => ({ host: u.hostname, port: Number(u.port), raw: 'http://' + u.hostname + ':' + u.port }))
if (socks5) console.log(`skipped ${socks5} socks5 entries (CONNECT probe is HTTP-only; sweep covers them)`)

console.log(`probing ${entries.length} proxies against ${TARGET_HOST}:${TARGET_PORT} (parallel=${PARALLEL})`)
const t0 = Date.now()

function probe (e) {
  return new Promise(resolve => {
    const start = Date.now()
    let done = false
    const finish = ok => { if (done) return; done = true; try { sock.destroy() } catch (_) {}; resolve({ ...e, ok, ms: Date.now() - start }) }
    const sock = net.connect({ host: e.host, port: e.port, timeout: CONNECT_TIMEOUT })
    let buf = ''
    sock.on('connect', () => {
      sock.write(`CONNECT ${TARGET_HOST}:${TARGET_PORT} HTTP/1.1\r\nHost: ${TARGET_HOST}:${TARGET_PORT}\r\n\r\n`)
      sock.setTimeout(REPLY_TIMEOUT)
      sock.on('data', d => {
        buf += d.toString('latin1')
        const nl = buf.indexOf('\r\n')
        if (nl === -1) return
        const code = Number((buf.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/) || [])[1])
        finish(code >= 200 && code < 400)
      })
    })
    sock.on('timeout', () => finish(false))
    sock.on('error', () => finish(false))
    sock.on('close', () => finish(false))
  })
}

const results = []
let next = 0
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  while (next < entries.length) {
    const i = next++
    results.push(await probe(entries[i]))
    if (results.length % 200 === 0) console.log(`  ...${results.length}/${entries.length} (${Date.now() - t0}ms)`)
  }
}))

const good = results.filter(r => r.ok).sort((a, b) => a.ms - b.ms)
const fast = good.filter(r => r.ms <= GOOD_MS).slice(0, KEEP)
const keep = fast.length >= 60 ? fast : good.slice(0, KEEP) // relax if the list is that bad

fs.writeFileSync(OUT, keep.map(r => r.raw + '\n').join(''))
const avg = keep.length ? Math.round(keep.reduce((a, r) => a + r.ms, 0) / keep.length) : 0
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`)
console.log(`  reachable: ${good.length}/${entries.length}`)
console.log(`  kept (<=${GOOD_MS}ms): ${keep.length} -> ${OUT}`)
console.log(`  avg latency of kept: ${avg}ms  best: ${keep[0] ? keep[0].ms + 'ms ' + keep[0].raw : '-'}  worst kept: ${keep.length ? keep[keep.length - 1].ms + 'ms' : '-'}`)
