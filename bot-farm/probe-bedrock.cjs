const bp = require('bedrock-protocol')
const host = process.argv[2] || 'Opencode.aternos.me'
const ports = process.argv.slice(3).map(Number)

const withTimeout = (p, ms) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error('timeout ' + ms + 'ms')), ms))
])

;(async () => {
  for (const port of ports) {
    const t = Date.now()
    try {
      const r = await withTimeout(bp.ping({ host, port }), 6000)
      const motd = r && (r.motd || r.motd1 || '')
      console.log(`PING OK  ${host}:${port}  ${Date.now() - t}ms  ver=${r && (r.version || r.versionName)}  players=${r && (r.playersOnline ?? '?')}/${r && (r.playersMax ?? '?')}  motd=${String(motd).slice(0, 80)}`)
    } catch (e) {
      console.log(`PING FAIL ${host}:${port}  ${String(e.message).slice(0, 80)}`)
    }
  }
})()
