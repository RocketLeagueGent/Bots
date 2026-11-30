'use strict'

const fs = require('fs')
const net = require('net')
const path = require('path')

// ---------------------------------------------------------------------------
// Proxy entry parsing
// ---------------------------------------------------------------------------

function parseProxy (raw) {
  const s = String(raw || '').trim()
  if (!s || s.startsWith('#')) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `socks5://${s}`
  const url = new URL(withScheme)
  let type = null
  if (url.protocol === 'socks5:') type = 'socks5'
  else if (url.protocol === 'http:' || url.protocol === 'https:') type = 'http'
  else throw new Error(`unsupported proxy scheme "${url.protocol}" in "${s}" (use socks5:// or http://)`)
  const defaultPort = type === 'http' ? 8080 : 1080
  return {
    raw: s,
    type,
    host: url.hostname,
    port: url.port ? Number(url.port) : defaultPort,
    username: url.username ? decodeURIComponent(url.username) : '',
    password: url.password ? decodeURIComponent(url.password) : ''
  }
}

// ---------------------------------------------------------------------------
// Small socket reader helper (exact-N-bytes / until-delimiter, buffers leftovers)
// ---------------------------------------------------------------------------

function readerFor (socket) {
  let buf = Buffer.alloc(0)
  const waiters = []
  let detached = false

  function pump () {
    while (waiters.length) {
      const w = waiters[0]
      if (w.type === 'exact') {
        if (buf.length < w.n) return
        waiters.shift()
        w.resolve(buf.subarray(0, w.n))
        buf = buf.subarray(w.n)
      } else {
        const idx = buf.indexOf(w.delim)
        if (idx === -1) return
        waiters.shift()
        w.resolve(buf.subarray(0, idx + w.delim.length))
        buf = buf.subarray(idx + w.delim.length)
      }
    }
  }

  const onData = chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk
    pump()
  }
  const failAll = err => { while (waiters.length) waiters.shift().reject(err) }
  const onError = err => failAll(err)
  const onClose = () => failAll(new Error('socket closed during proxy handshake'))

  socket.on('data', onData)
  socket.on('error', onError)
  socket.on('close', onClose)

  return {
    exact: n => new Promise((resolve, reject) => { waiters.push({ type: 'exact', n, resolve, reject }); pump() }),
    until: delim => new Promise((resolve, reject) => { waiters.push({ type: 'until', delim, resolve, reject }); pump() }),
    rest: () => buf,
    detach () {
      if (detached) return
      detached = true
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
    }
  }
}

// ---------------------------------------------------------------------------
// Proxy handshakes: the tunnel socket is already connected to the proxy,
// we tell it where we want to go (the Minecraft server) and then pipe bytes.
// ---------------------------------------------------------------------------

async function handshakeSocks5 (sock, proxy, targetHost, targetPort) {
  const r = readerFor(sock)
  sock.write(proxy.username ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))

  const method = await r.exact(2)
  if (method[0] !== 0x05) throw new Error('not a SOCKS5 proxy')
  if (method[1] === 0x02) {
    if (!proxy.username) throw new Error('proxy requires username/password auth')
    const u = Buffer.from(proxy.username, 'utf8')
    const p = Buffer.from(proxy.password, 'utf8')
    if (u.length > 255 || p.length > 255) throw new Error('proxy credentials too long')
    sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]))
    const auth = await r.exact(2)
    if (auth[1] !== 0x00) throw new Error('proxy authentication failed')
  } else if (method[1] !== 0x00) {
    throw new Error(`proxy rejected auth methods (0x${method[1].toString(16)})`)
  }

  const host = Buffer.from(targetHost, 'utf8')
  const port = Buffer.alloc(2)
  port.writeUInt16BE(targetPort, 0)
  if (host.length > 255) throw new Error('target host too long for SOCKS5')
  sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, port]))

  const head = await r.exact(4)
  if (head[0] !== 0x05) throw new Error('bad SOCKS5 connect reply')
  if (head[1] !== 0x00) throw new Error(`proxy connect failed (SOCKS error 0x${head[1].toString(16)})`)
  if (head[3] === 0x01) await r.exact(4)
  else if (head[3] === 0x03) { const l = await r.exact(1); await r.exact(l[0]) }
  else if (head[3] === 0x04) await r.exact(16)
  else throw new Error('bad SOCKS5 address type in reply')
  await r.exact(2) // bind port
  return r
}

async function handshakeHttp (sock, proxy, targetHost, targetPort) {
  const r = readerFor(sock)
  let req = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n`
  if (proxy.username) {
    const basic = Buffer.from(`${proxy.username}:${proxy.password}`, 'utf8').toString('base64')
    req += `Proxy-Authorization: Basic ${basic}\r\n`
  }
  req += '\r\n'
  sock.write(req)

  const resp = (await r.until(Buffer.from('\r\n\r\n'))).toString('latin1')
  const status = resp.split('\r\n')[0]
  if (!/\s200\s/.test(status + ' ')) throw new Error(`proxy CONNECT failed: ${status.trim()}`)
  return r
}

// ---------------------------------------------------------------------------
// Tunnel: a local listener on 127.0.0.1 that forwards each connection through
// the proxy to the Minecraft server. The MC server therefore sees the proxy's
// IP instead of your own IP. Bots connect to 127.0.0.1:<tunnelPort>.
// ---------------------------------------------------------------------------

function createTunnel ({ proxy, targetHost, targetPort, log, onFail }) {
  const active = new Set()

  const server = net.createServer(client => {
    active.add(client)
    client.setNoDelay(true)

    let upstream = null
    let ready = false
    let failed = false
    const pending = []

    const fail = err => {
      if (failed) return
      failed = true
      if (log) log.warn(`[proxy ${proxy.raw}] ${err.message}`)
      // A failure BEFORE this connection reached ready is proxy-side (the
      // exit is dead/throttled) — tell the pool so it cools that entry off
      // instead of burning the next join slot's 5s on the same corpse.
      if (!ready && typeof onFail === 'function') { try { onFail(err) } catch (_) {} }
      try { client.destroy() } catch (_) {}
      if (upstream) { try { upstream.destroy() } catch (_) {} }
      active.delete(client)
    }

    client.on('error', fail)
    client.on('close', () => {
      active.delete(client)
      if (upstream && !upstream.destroyed) upstream.destroy()
    })
    client.on('data', d => {
      if (failed) return
      if (!ready) {
        // The bot already sent its login handshake; buffer it until our
        // proxy handshake is done.
        pending.push(d)
        const total = pending.reduce((a, b) => a + b.length, 0)
        if (total > 2 * 1024 * 1024) fail(new Error('too much buffered data before proxy handshake completed'))
      } else if (!upstream.destroyed) {
        upstream.write(d)
      }
    })

    upstream = net.connect({ host: proxy.host, port: proxy.port })
    upstream.setNoDelay(true)
    upstream.on('error', fail)

    const timer = setTimeout(() => fail(new Error('proxy handshake timeout (5s)')), 5000)
    const hs = proxy.type === 'http' ? handshakeHttp : handshakeSocks5
    hs(upstream, proxy, targetHost, targetPort)
      .then(r => {
        if (failed) return
        clearTimeout(timer)
        const leftover = r.rest()
        r.detach()
        upstream.pause()
        if (leftover.length) client.write(leftover)
        upstream.on('data', d => { if (!client.destroyed) client.write(d) })
        upstream.on('close', () => { if (!client.destroyed) client.destroy() })
        ready = true
        for (const p of pending) upstream.write(p)
        pending.length = 0
        upstream.resume()
      })
      .catch(err => { clearTimeout(timer); fail(err) })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        size: () => active.size, // live sockets — prune must never kill these
        close () {
          for (const s of active) { try { s.destroy() } catch (_) {} }
          return new Promise(res => server.close(() => res()))
        }
      })
    })
  })
}

// ---------------------------------------------------------------------------
// ProxyPool: loads proxies.txt, assigns one proxy per bot, keeps one tunnel
// per distinct proxy alive.
// ---------------------------------------------------------------------------

class ProxyPool {
  constructor (config, log = console) {
    this.config = config
    this.log = log
    this.entries = []
    this.tunnels = new Map() // proxy.raw -> Promise<tunnel>
    this._mtime = null
    this._lastCheck = 0
    this._reloading = false
    // raw line -> parsed entry, survives reloads: consecutive sweeps re-list
    // ~95% identical lines and re-running new URL() per line on a LIVE shard
    // event loop cost 15-30ms of tick jitter per sweep.
    this._parseCache = new Map()
    this._fails = new Map() // proxy.raw -> ts of last proxy-side failure
    this._failCooldownMs = 120000
    this.reload()
  }

  reload () {
    this.entries = []
    const file = path.resolve(path.dirname(require.resolve('../config.json')), this.config.proxies.file)
    if (!this.config.proxies.enabled) return
    if (!fs.existsSync(file)) {
      this.log.warn(`[proxy] proxies.enabled is true but ${file} does not exist; using direct connections`)
      return
    }
    const text = fs.readFileSync(file, 'utf8')
    try { this._mtime = fs.statSync(file).mtimeMs } catch (_) { this._mtime = null }
    this._apply(text)
  }

  // Parse a proxy list body into this.entries (shared by the constructor
  // load and the async hot-reload path).
  _apply (text) {
    this.entries = []
    // Parse cache keyed by raw line: entries are immutable (assign/tunnelFor
    // only read them — verified), so one object can be shared across reloads.
    const cache = this._parseCache
    for (const line of text.split(/\r?\n/)) {
      try {
        let e = cache.get(line)
        if (e === undefined) {
          e = parseProxy(line)
          if (e) cache.set(line, e)
        }
        if (e) this.entries.push(e)
      } catch (err) {
        this.log.warn(`[proxy] skipping bad line "${line.trim()}": ${err.message}`)
      }
    }
    if (cache.size > 200000) cache.clear() // bound the cache against churn
    this.log.info(`[proxy] loaded ${this.entries.length} proxy entries`)
    this.prune()
  }

  // Reclaim listeners whose proxy vanished from a freshly reloaded list.
  // Bots MID-GAME through a vanished proxy are never touched: close() would
  // destroy every socket on that listener, and future assignments already
  // draw only from the fresh entries. Only IDLE listeners are closed, so a
  // hot-reload can never mass-drop the swarm. Guarded: a suspiciously small
  // reloaded list reclaims nothing.
  prune () {
    if (this.entries.length < 5) return
    const live = new Set(this.entries.map(e => e.raw))
    for (const [raw, p] of this.tunnels) {
      if (live.has(raw)) continue
      Promise.resolve(p).then(t => {
        if (t.size && t.size() > 0) return // bots still playing through it
        this.tunnels.delete(raw)
        return t.close()
      }).catch(() => {})
    }
  }

  // Hot-reload: a background sweeper rewrites the proxies file with fresh
  // e2e-verified entries every couple of minutes; pick that up here so the
  // running farm never sits on a graveyard of dead proxies.
  //
  // The read is deliberately ASYNC: this runs on the LIVE shard event loop,
  // and a sync read of a just-rewritten file can stall for minutes when an
  // on-access scanner inspects it (the exact stall that once froze a worker
  // constructor for ~6 minutes). Async keeps every bot's tick running.
  maybeReload () {
    const now = Date.now()
    if (now - this._lastCheck < 20000 || this._reloading) return
    this._lastCheck = now
    if (!this.config.proxies.enabled) return
    const file = path.resolve(path.dirname(require.resolve('../config.json')), this.config.proxies.file)
    try {
      const m = fs.statSync(file).mtimeMs
      if (this._mtime !== null && m !== this._mtime) {
        this._reloading = true
        this.log.info('[proxy] proxies file changed -> hot-reloading')
        fs.promises.readFile(file, 'utf8').then(text => {
          // Commit the mtime only AFTER a successful read: a failed read
          // (Windows sharing violation while the sweeper rewrites the file)
          // used to consume the change, silently losing that reload until the
          // NEXT sweep. _reloading is released in both paths, so the retry
          // happens within the normal 20s check window.
          this._mtime = m
          this._apply(text)
          this._reloading = false
        }).catch(err => {
          this._reloading = false
          this.log.warn(`[proxy] hot-reload failed (will retry): ${err.message}`)
        })
      }
    } catch (_) {}
  }

  assign (name, attempt = 0) {
    this.maybeReload()
    if (!this.config.proxies.enabled || this.entries.length === 0) return null
    const mode = this.config.proxies.rotate || 'per-bot'
    if (mode === 'random') {
      return this.entries[Math.floor(Math.random() * this.entries.length)]
    }
    // stable per-bot assignment (also used for "connection" mode so each bot
    // keeps its identity across reconnects; attempt just reshuffles below)
    let h = 0
    const key = mode === 'connection' ? `${name}#${attempt}` : name
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
    // The verified file is sorted fastest-first (sweep-loop sorts by measured
    // handshake latency), so draw from the HEAD of the list: bots get low-RTT
    // exits, which is the difference between smooth movement and 3-second
    // rubber-banding through some 5000ms proxy. Reuse is fine — one tunnel
    // serves many bots and Aternos' per-IP wall is far above our density.
    //
    // Exit on cooldown: a proxy that just failed a handshake would burn the
    // next join slot's 5s timeout on the same corpse — skip it (and if the
    // whole fast pool is cooling, fall back to the full list rather than
    // stalling).
    const now = Date.now()
    for (const [raw, at] of this._fails) if (now - at > this._failCooldownMs) this._fails.delete(raw)
    const fastCap = this.config.proxies.fastPoolSize || 80
    let pool = this.entries.length > fastCap ? this.entries.slice(0, fastCap) : this.entries
    if (this._fails.size > 0) {
      const alive = pool.filter(e => !this._fails.has(e.raw))
      if (alive.length > 0) pool = alive
    }
    return pool[h % pool.length]
  }

  // Record a proxy-side failure (dead exit / handshake timeout / reset) so
  // assign() cools this proxy off briefly.
  noteFail (raw) {
    this._fails.set(raw, Date.now())
  }

  tunnelFor (entry) {
    if (!this.tunnels.has(entry.raw)) {
      const p = createTunnel({
        proxy: entry,
        targetHost: this.config.host,
        targetPort: this.config.port,
        log: this.log,
        onFail: () => this.noteFail(entry.raw)
      }).catch(err => {
        this.tunnels.delete(entry.raw)
        this.noteFail(entry.raw)
        throw err
      })
      this.tunnels.set(entry.raw, p)
    }
    return this.tunnels.get(entry.raw)
  }

  async close () {
    for (const p of this.tunnels.values()) {
      try { (await p).close() } catch (_) {}
    }
    this.tunnels.clear()
  }
}

module.exports = { parseProxy, createTunnel, ProxyPool }
