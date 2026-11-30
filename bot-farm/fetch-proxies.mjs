// fetch-proxies.mjs — pull fresh public HTTP proxy lists from multiple free
// APIs, dedupe, and overwrite proxies_http.txt (the sweep's raw source).
//
// Why: public proxy lifetime is minutes-to-hours. The raw list must be
// refreshed on the same cadence as the sweep, otherwise every sweep re-tests
// the same graveyard. Uses curl.exe (Node fetch draws 403s from some APIs).
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.resolve(ROOT, '..', 'proxies_http.txt')

// Each source returns a newline-separated "ip:port" list; scheme tells how
// the entries must be written into the raw list (http:// vs socks5://).
//
// quality:true = upstream already live-tests the list before publishing
// (their entries pass against our endpoint several times more often than raw
// scrapes). sweep-loop.mjs reads the `# source:` markers written below and
// gives quality feeds their own sampling quota, so the sweep's fixed budget
// is not drowned out by proxifly's 70k raw SOCKS5.
// quality:false = raw scraped bulk — high volume, low pass rate.
const SOURCES = [
  // --- quality feeds: listed first so their entries carry the quality marker
  //     through dedupe. Rates = per-source probe against our endpoint
  //     (2026-01, n≈50 each): proxyscrape s5 40%, zloi s5 36%, proxyscrape
  //     http 17%, monosans s5 14%, roosterkid 11%, TheSpeedX http 4%,
  //     spys 4%, proxifly http 2%, monosans http 2%. ---
  { scheme: 'http', quality: true, url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt' },
  { scheme: 'socks5', quality: true, url: 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt' },
  { scheme: 'socks5', quality: true, url: 'https://raw.githubusercontent.com/zloi-user/hideip.me/main/socks5.txt' },
  // proxyscrape: only ships CONNECT-capable (ssl=yes) http and timeout-filtered
  // socks5 — the two strongest feeds we have.
  // ssl=yes matters: the tunnel only speaks HTTP CONNECT, and a plain
  // GET-only proxy cannot relay a raw TCP stream.
  { scheme: 'http', quality: true, url: 'https://api.proxyscrape.com/v2/?request=getproxies&protocol=http&timeout=4000&country=all&ssl=yes&anonymity=all' },
  { scheme: 'socks5', quality: true, url: 'https://api.proxyscrape.com/v2/?request=getproxies&protocol=socks5&timeout=4000&country=all' },
  { scheme: 'http', quality: true, url: 'https://api.proxyscrape.com/v3/free-proxy-list?request=displayproxies&protocol=http&timeout=4000&country=all&ssl=yes&anonymity=all' },
  { scheme: 'socks5', quality: true, url: 'https://api.proxyscrape.com/v3/free-proxy-list?request=displayproxies&protocol=socks5&timeout=4000&country=all' },
  { scheme: 'http', quality: true, url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt' },
  { scheme: 'http', quality: true, url: 'https://spys.me/proxy.txt' },
  { scheme: 'http', quality: true, url: 'https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt' },
  // --- raw bulk (measured ≤2% or unmeasured; sweep-loop round-robins these
  //     so no dead feed can monopolise the bulk budget) ---
  { scheme: 'socks5', url: 'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt' },
  // proxifly (github.com/proxifly/free-proxy-list): refreshed every ~5 min;
  // huge supply (5k+ http, 70k+ socks5) but raw-scraped, so bulk quality.
  // Lines arrive scheme-prefixed — the ip:port regex below still matches,
  // and `scheme` re-applies the correct prefix on write.
  { scheme: 'http', url: 'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt' },
  { scheme: 'socks5', url: 'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt' },
  // hideip https: upstream live-tests, but 0/50 against our endpoint — keep
  // as bulk until it shows life.
  { scheme: 'http', url: 'https://raw.githubusercontent.com/zloi-user/hideip.me/main/https.txt' },
  // --- raw bulk: extra feeds validated 2026-01 (each curl-tested for
  //     ip:port yield before being added here) ---
  { scheme: 'http', url: 'https://raw.githubusercontent.com/MuRongPIG/Proxy-Master/main/http.txt' },
  { scheme: 'socks5', url: 'https://raw.githubusercontent.com/MuRongPIG/Proxy-Master/main/socks5.txt' },
  { scheme: 'http', url: 'https://raw.githubusercontent.com/proxy4parsing/proxy-list/main/http.txt' },
  { scheme: 'http', url: 'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-http.txt' },
  { scheme: 'http', url: 'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt' },
  { scheme: 'http', url: 'https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt' },
  { scheme: 'socks5', url: 'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/socks5.txt' },
  // (spys.me and roosterkid live in the quality block above — 4% / 11%.)
  // --- extra CONNECT-capable + wide-band feeds (curl-tested 2026-01-21;
  //     "https" lists are proxies advertising CONNECT support, the exact
  //     behaviour the tunnel needs) ---
  { scheme: 'http', url: 'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/https/data.txt' },
  { scheme: 'http', url: 'https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt' },
  { scheme: 'http', url: 'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-https.txt' },
  { scheme: 'http', url: 'https://www.openproxylist.xyz/https.txt' },
  { scheme: 'http', url: 'https://www.openproxylist.xyz/http.txt' },
  { scheme: 'socks5', url: 'https://www.openproxylist.xyz/socks5.txt' },
  { scheme: 'socks5', url: 'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/socks5.txt' },
  { scheme: 'socks5', url: 'https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt' },
  { scheme: 'http', url: 'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/https.txt' },
  // proxyscrape wider (8s) band: same live API as the quality feeds above but
  // admitting slower relays — bulk, since the sweep measures real latency
  // anyway and the 6s e2e bar discards the hopeless ones.
  { scheme: 'http', url: 'https://api.proxyscrape.com/v2/?request=getproxies&protocol=http&timeout=8000&country=all&ssl=yes&anonymity=all' },
  { scheme: 'socks5', url: 'https://api.proxyscrape.com/v2/?request=getproxies&protocol=socks5&timeout=8000&country=all' },
  // --- final batch (curl-tested 2026-01-21) ---
  { scheme: 'http', url: 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt' },
  { scheme: 'socks5', url: 'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt' },
  { scheme: 'socks5', url: 'https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-socks5.txt' }
  // Removed (curl-tested dead/empty this cycle): geonode API (no ip:port in
  // responses anymore), hookzof, mahdibland/ProxyAgg, ErcinDedeoglu, mmpx11,
  // Anonym0us01, sunshine0523, zealzeng.
  // Skipped: proxylist.download — DNS flakes and its response matched
  // MuRongPIG's socks5 count exactly (duplicate feed behind an unstable host).
]

function grab (url) {
  try {
    // 64MB buffer: proxifly's socks5 list alone is ~1.2MB and Node's
    // execFileSync default (1MB) aborts with ENOBUFS, silently dropping the
    // single largest source.
    return execFileSync('curl.exe', ['-s', '--max-time', '25', '-A',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', url],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000, maxBuffer: 64 * 1024 * 1024 }).toString('utf8')
  } catch (e) {
    console.log(`  source failed: ${url.slice(0, 60)}... (${(e.message || '').slice(0, 40)})`)
    return ''
  }
}

const seen = new Set()
// Unique, space-free name for `# source:` markers (host + path). The host
// alone is not enough: eight distinct feeds live on raw.githubusercontent.com
// and would collapse into one label when measuring per-source yield.
function srcName (url) {
  try { const u = new URL(url); return (u.host + u.pathname).replace(/\/+$/, '').slice(0, 70) } catch (_) { return url.slice(0, 70) }
}
// Per-source buckets so the raw file can be written with `# source:` markers
// (sweep-loop.mjs stratifies its sample on them). tunnel.js/probe/sweep all
// skip '#' lines, so markers are inert everywhere they land.
const groups = []
for (const { scheme, quality, url } of SOURCES) {
  const body = grab(url)
  const entries = []
  for (const m of body.matchAll(/\b(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})\b/g)) {
    const entry = m[1]
    // basic sanity: octets <= 255, port <= 65535
    const [ip, port] = entry.split(':')
    if (ip.split('.').some(o => Number(o) > 255)) continue
    if (Number(port) > 65535 || Number(port) < 1) continue
    const key = `${scheme}://${entry}`
    if (!seen.has(key)) { seen.add(key); entries.push(key) }
  }
  if (entries.length > 0) groups.push({ scheme, quality, url, entries })
  console.log(`  ${scheme.padEnd(6)} ${url.split('/')[2]}: +${entries.length} new (total ${seen.size})`)
}

if (seen.size > 0) {
  const lines = []
  for (const g of groups) {
    // marker shape (parsed by sweep-loop): "# source: <host> <scheme> <tag>"
    lines.push(`# source: ${srcName(g.url)} ${g.scheme} ${g.quality ? 'quality' : 'bulk'}`)
    lines.push(...g.entries)
  }
  fs.writeFileSync(OUT, lines.join('\n') + '\n')
  console.log(`wrote ${seen.size} raw proxies (${groups.length} sources) -> ${OUT}`)
} else {
  console.log('WARNING: no proxies fetched; keeping existing list')
  process.exitCode = 1
}
