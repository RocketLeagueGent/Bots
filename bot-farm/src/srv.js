'use strict'

// ---------------------------------------------------------------------------
// SRV address resolution.
//
// Free hosts — Aternos especially — publish their real port as a DNS SRV
// record and ROTATE IT ON EVERY SERVER RESTART. Hardcoding the port therefore
// breaks the moment the owner restarts the server.
//
// minecraft-protocol does its own SRV lookup, but only when port === 25565 and
// only via the SYSTEM resolver. We hit a machine where the system resolver
// outright refuses SRV queries (ECONNREFUSED), so that built-in path silently
// degrades to a direct connect on the wrong port and every join times out.
//
// So we resolve it ourselves and hand workers an already-resolved host:port.
// `dns.Resolver` is used rather than `dns.setServers` because the latter
// mutates process-global DNS config for everything else in the farm.
// ---------------------------------------------------------------------------

const dns = require('dns')
const net = require('net')

const FALLBACKS = [
  null,                          // system resolvers first
  ['8.8.8.8', '1.1.1.1'],        // Google / Cloudflare
  ['8.8.4.4', '9.9.9.9']         // Google secondary / Quad9
]

// Wrap resolver.resolveSrv in a Promise.
//
// Deliberately uses the CALLBACK form rather than `await resolver.resolveSrv()`.
// On Node 24 the promise form rejects with ERR_INVALID_ARG_TYPE for SRV
// lookups, which silently swallowed every answer and made this module report
// "no SRV record" even for hosts that have one.
function querySrv (resolver, name) {
  return new Promise((resolve) => {
    resolver.resolveSrv(name, (err, addrs) => {
      if (err) return resolve(null)
      resolve(Array.isArray(addrs) && addrs.length ? addrs : null)
    })
  })
}

// Resolve `_minecraft._tcp.<host>` -> { target, port } or null.
// Never throws: a host without SRV (most servers) is a normal outcome.
async function resolveSrv (host, { timeoutMs = 4000 } = {}) {
  if (!host || net.isIP(host) || host === 'localhost') return null

  for (const servers of FALLBACKS) {
    const resolver = new dns.Resolver({ timeout: timeoutMs, tries: 1 })
    if (servers) resolver.setServers(servers)
    const addrs = await querySrv(resolver, `_minecraft._tcp.${host}`)
    if (!addrs) continue
    // Lowest priority wins, as the SRV spec requires.
    addrs.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
    return { target: addrs[0].name, port: addrs[0].port }
  }
  return null
}

// Turn a configured host/port into the address to actually connect to.
//
// SRV is only consulted on the DEFAULT port, mirroring how the real Minecraft
// client and minecraft-protocol behave: an explicit port always means
// "connect here directly", so operators can still point at an exact port.
async function resolveAddress (host, port, opts = {}) {
  if (port !== 25565) return { host, port, srv: null }
  const srv = await resolveSrv(host, opts)
  if (!srv) return { host, port, srv: null }
  return { host: srv.target, port: srv.port, srv }
}

module.exports = { resolveSrv, resolveAddress }
