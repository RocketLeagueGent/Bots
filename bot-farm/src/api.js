'use strict'

const http = require('http')
const { dashboardHtml } = require('./dashboard')

// Local control API used by the Fabric mod (and by curl / any script).
// It listens on localhost only - never expose this to the network.

function readBody (req) {
  return new Promise((resolve, reject) => {
    let data = ''
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 64 * 1024) { reject(new Error('body too large')); req.destroy(); return }
      data += chunk
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

function startApi (farm, config) {
  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(obj))
    }

    try {
      // Parse the request body ONCE, before any handler can touch it.
      //
      // This used to be declared halfway down, AFTER the /ping route that
      // reads `body.host`. Because `let` is hoisted but stays uninitialized
      // until its declaration, /ping threw a temporal-dead-zone ReferenceError
      // on every request — so the dashboard's "Ping first" button returned 500
      // every single time. It went unnoticed because nothing tests POST /ping.
      let body = {}
      if (req.method === 'POST') {
        const raw = await readBody(req)
        if (raw) {
          try { body = JSON.parse(raw) } catch (_) { return json(400, { error: 'invalid JSON body' }) }
        }
      }

      if (req.method === 'GET' && url.pathname === '/') {
        if (!server._dashHtml) server._dashHtml = dashboardHtml(config)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        return res.end(server._dashHtml)
      }

      if (req.method === 'GET' && url.pathname === '/status') {
        return json(200, farm.status())
      }

      // Engine-room snapshot: tick cost, A* pressure, memory, joins/kicks.
      // Lets the dashboard (or curl) answer "is the farm CPU-bound?" without
      // attaching a profiler to a live swarm.
      if (req.method === 'GET' && url.pathname === '/perf') {
        return json(200, farm.perf())
      }

      // Hive-brain state (never includes the API key).
      if (req.method === 'GET' && url.pathname === '/brain') {
        return json(200, farm.brainInfo())
      }

      if (req.method === 'POST' && url.pathname === '/brain') {
        const on = body && body.enabled
        if (typeof on !== 'boolean') return json(400, { error: 'enabled (true|false) required' })
        const r = farm.brainToggle(on)
        if (r && r.ok === false) return json(400, r)
        return json(200, { ok: true, action: `brain ${on ? 'on' : 'off'}`, shards: typeof r === 'number' ? r : 1 })
      }

      // Full player roster, unioned across every bot's render distance. The
      // server-list ping only returns a SAMPLE (~12), so this is the only way
      // to enumerate a whole server. `?humans=1` hides our own bots.
      if (req.method === 'GET' && url.pathname === '/players') {
        const data = farm.playersSeen()
        if (url.searchParams.get('humans') === '1') {
          const humans = data.players.filter(p => !p.isBot)
          return json(200, { ...data, players: humans, total: humans.length, bots: 0 })
        }
        return json(200, data)
      }

      if (req.method === 'GET' && url.pathname === '/passwords') {
        return json(200, farm.auth.all())
      }

      // Current target, plus the credential file actually in use (which is
      // namespaced per server).
      if (req.method === 'GET' && url.pathname === '/server') {
        return json(200, {
          host: config.host,
          port: config.port,
          version: config.version || null,
          shards: farm.workers ? farm.workers.size : 0
        })
      }

      // Dry-run ping of an arbitrary host:port, so you can confirm a server is
      // reachable (and see its real version) BEFORE switching the swarm to it.
      if (req.method === 'POST' && url.pathname === '/ping') {
        const host = String(body.host ?? config.host).trim()
        const port = Number(body.port ?? config.port)
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
          return json(400, { error: 'valid host and port required' })
        }
        try {
          const { ping } = require('./ping')
          const s = await ping(host, port, 6000)
          return json(200, {
            ok: true, host, port,
            versionName: s.version ? s.version.name : null,
            protocol: s.version ? s.version.protocol : null,
            online: s.players ? s.players.online : null,
            max: s.players ? s.players.max : null,
            motd: typeof s.description === 'string'
              ? s.description
              : (s.description && (s.description.text || (s.description.extra || []).map(e => e.text).join(''))) || ''
          })
        } catch (err) {
          return json(502, { ok: false, error: err.message, host, port })
        }
      }

      if (req.method !== 'POST') return json(404, { error: 'not found' })

      // Shared helper: `player` may be a single name or an ARRAY of names.
      const playerList = v => {
        if (Array.isArray(v)) return v.map(String).filter(Boolean)
        if (typeof v === 'string' && v.trim()) return v.split(/[\s,]+/).filter(Boolean)
        return []
      }

      switch (url.pathname) {
        case '/attack': {
          const players = playerList(body.player ?? body.players)
          if (!players.length) return json(400, { error: 'player required (string or array)' })
          const n = farm.attack(...players)
          return json(200, { ok: true, action: 'attack', players, bots: n })
        }
        case '/follow': {
          const players = playerList(body.player ?? body.players)
          if (!players.length) return json(400, { error: 'player required (string or array)' })
          const n = farm.follow(...players)
          return json(200, { ok: true, action: 'follow', players, bots: n })
        }
        case '/bodyguard': {
          const players = playerList(body.player ?? body.players)
          if (!players.length) return json(400, { error: 'player required (string or array)' })
          const n = farm.bodyguard(...players)
          return json(200, { ok: true, action: 'bodyguard', players, bots: n })
        }
        case '/goto': {
          const { x, y, z } = body
          if ([x, y, z].some(v => typeof v !== 'number' || Number.isNaN(v))) {
            return json(400, { error: 'numeric x, y, z required' })
          }
          const n = farm.goto(x, y, z)
          return json(200, { ok: true, action: 'goto', coords: { x, y, z }, bots: n })
        }
        case '/come': {
          const n = farm.come()
          return json(200, { ok: true, action: 'come', bots: n })
        }
        case '/scatter': {
          const d = Number(body.dist ?? body.distance ?? 12)
          if (Number.isNaN(d)) return json(400, { error: 'numeric dist required' })
          const n = farm.scatter(d)
          return json(200, { ok: true, action: 'scatter', dist: d, bots: n })
        }
        case '/circle': {
          const r = Number(body.radius ?? 5)
          if (Number.isNaN(r)) return json(400, { error: 'numeric radius required' })
          const n = farm.circle(r)
          return json(200, { ok: true, action: 'circle', radius: r, bots: n })
        }
        case '/build': {
          // Structure only: the origin defaults to the leader's feet (the
          // dashboard builds where you stand, exactly like !build).
          const structure = String(body.structure || body.name || '').toLowerCase()
          const origin = body.origin && typeof body.origin === 'object' ? body.origin : undefined
          const res = farm.build(structure, origin)
          if (res && res.ok === false) return json(400, { error: res.error })
          return json(200, { ok: true, action: 'build ' + structure, structure, bots: res })
        }
        case '/hold': {
          const n = farm.hold()
          return json(200, { ok: true, action: 'hold', bots: n })
        }
        case '/jump': {
          const secs = Number(body.seconds ?? body.secs ?? 5)
          if (Number.isNaN(secs)) return json(400, { error: 'numeric seconds required' })
          const n = farm.jump(secs)
          return json(200, { ok: true, action: 'jump', seconds: secs, bots: n })
        }
        case '/dance': {
          const secs = Number(body.seconds ?? body.secs ?? 5)
          if (Number.isNaN(secs)) return json(400, { error: 'numeric seconds required' })
          const n = farm.dance(secs)
          return json(200, { ok: true, action: 'dance', seconds: secs, bots: n })
        }
        case '/persona': {
          const type = String(body.persona || body.type || '').toLowerCase()
          if (!['guard', 'wanderer', 'scout', 'hunter'].includes(type)) {
            return json(400, { error: 'persona must be guard|wanderer|scout|hunter' })
          }
          const n = farm.persona(type)
          return json(200, { ok: true, action: 'persona', persona: type, bots: n })
        }
        case '/aggression': {
          // Idle rampage control — the HTTP mirror of !aggression. Returns the
          // resulting STATE so the dashboard can repaint immediately instead of
          // waiting for the next /status poll to learn what it just did.
          const sub = String(body.action || body.mode || '').toLowerCase()
          if (sub === 'status') {
            return json(200, { ok: true, action: 'status', state: farm.aggressionState(), text: farm.aggression('status') })
          }
          if (sub !== 'on' && sub !== 'off' && sub !== 'radius') {
            return json(400, { error: 'action must be on|off|radius|status' })
          }
          const radius = body.radius === undefined || body.radius === null || body.radius === ''
            ? undefined : Number(body.radius)
          if (radius !== undefined && !Number.isFinite(radius)) {
            return json(400, { error: 'numeric radius required' })
          }
          const n = farm.aggression(sub === 'radius' ? 'on' : sub, radius)
          return json(200, {
            ok: true,
            action: 'aggression ' + sub,
            state: farm.aggressionState(),
            bots: n
          })
        }
        case '/unguard': {
          const players = playerList(body.player ?? body.players)
          const n = farm.unguard(...players)
          return json(200, { ok: true, action: 'unguard', bots: n })
        }
        case '/whitelist': {
          const sub = String(body.action || body.sub || '').toLowerCase()
          if (sub === 'list') return json(200, { ok: true, list: farm.whitelistList() })
          const target = String(body.player || body.name || '').trim()
          if (!target) return json(400, { error: 'player required' })
          if (sub === 'add') { farm.whitelistAdd(target); return json(200, { ok: true, action: 'whitelist add', player: target, list: farm.whitelistList() }) }
          if (sub === 'remove' || sub === 'revoke') { farm.whitelistRemove(target); return json(200, { ok: true, action: 'whitelist remove', player: target, list: farm.whitelistList() }) }
          return json(400, { error: 'action must be add|remove|list' })
        }
        case '/stop': {
          const n = farm.stop()
          return json(200, { ok: true, action: 'stop', bots: n })
        }
        case '/server': {
          // Switch the whole swarm to a different server at runtime. Every
          // bot disconnects and reconnects to the new host; credentials are
          // namespaced per server, so no old password leaks across.
          const result = await farm.setServer({
            host: body.host,
            port: body.port,
            version: body.version
          })
          return result.ok ? json(200, { ok: true, action: 'server', ...result })
            : json(400, { error: result.error })
        }
        case '/say': {
          // Chat from the swarm. `from` picks WHO speaks:
          //   absent / ''  -> one bot, round-robin across shards
          //   a bot name   -> that specific bot
          //   'all'        -> every online bot, staggered (flood-safe)
          const message = String(body.message ?? '').slice(0, 256)
          if (!message.trim()) return json(400, { error: 'message required' })
          const from = String(body.from ?? '').trim()

          if (from.toLowerCase() === 'all') {
            // sayAll now resolves with the REAL number of bots that spoke,
            // summed across every shard. The old code returned a hardcoded
            // guess (max * shards), so the dashboard would claim "40
            // scheduled" while one lonely bot was actually talking.
            const n = await farm.sayAll(message, { max: body.max, staggerMs: body.staggerMs })
            return json(200, { ok: true, action: 'say:all', message, bots: n })
          }
          if (from) {
            farm.sayFrom(from, message)
            return json(200, { ok: true, action: 'say:from', message, from })
          }
          farm.say(message)
          return json(200, { ok: true, action: 'say', message })
        }

        case '/command': {
          // Run a SERVER command ("/spawn", "/home", "/kit ...") as one bot.
          // `from` names the bot; if it's offline the shard falls back to any
          // online bot and reports which one actually ran it.
          const raw = String(body.command ?? body.cmd ?? '').trim()
          if (!raw) return json(400, { error: 'command required' })
          if (raw.length > 256) return json(400, { error: 'command too long (max 256)' })
          const from = String(body.from ?? '').trim()

          if (from.toLowerCase() === 'all') {
            // Real count across all shards, same as /say above.
            const n = await farm.commandAll(raw, { max: body.max, staggerMs: body.staggerMs })
            return json(200, { ok: true, action: 'command:all', command: raw, bots: n })
          }
          const result = await farm.command(from, raw)
          return result.ok
            ? json(200, { ok: true, action: 'command', command: result.command, by: result.by })
            : json(400, { error: result.error || 'command failed' })
        }
        default:
          return json(404, { error: 'unknown endpoint' })
      }
    } catch (err) {
      return json(500, { error: err.message })
    }
  })

  server.listen(config.apiPort, config.apiHost, () => {
    farm.log.info(`[api] control API on http://${config.apiHost}:${config.apiPort} (localhost only)`)
  })
  server.on('error', err => {
    farm.log.error(`[api] failed to start: ${err.message}`)
  })
  return server
}

module.exports = { startApi }
