// Verifies runtime server switching:
//   - per-server credential namespacing (so AuthMe passwords don't leak)
//   - legacy credential migration (so a switch doesn't orphan registered bots)
//   - setServer validation (bad host/port rejected BEFORE any teardown)
//
// Deliberately never reaches the happy path of setServer, because that
// persists to the REAL config.json.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Coordinator } = require('./src/coordinator')
const { resolveAddress } = require('./src/srv')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`)
}

const silent = { info: () => {}, warn: () => {}, error: () => {} }

function makeCfg (dir, over = {}) {
  return Object.assign({
    host: 'one.example', port: 25565, version: '1.20.1',
    botCount: 4, leader: 'Leader',
    auth: { file: path.join(dir, 'passwords.json') },
    autoFill: { enabled: false, startBots: 4, maxBots: 4 },
    workers: 1
  }, over)
}

// --- 1. credentials are namespaced PER SERVER -------------------------------
{
  const c = new Coordinator(makeCfg(os.tmpdir()), silent)
  const a = c.authBaseFor({ host: 'wenstonsmp.fun', port: 30041 })
  const b = c.authBaseFor({ host: 'other.host', port: 25565 })
  check('different servers get different credential files', a !== b)
  check('same server always maps to the same file',
    a === c.authBaseFor({ host: 'wenstonsmp.fun', port: 30041 }))
  check('server tag lands in the filename', a.includes('wenstonsmp.fun-30041'), path.basename(a))
}

// --- 2. legacy flat files are merged on migration ---------------------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-'))
  // passwords.json (original single file) + two flat shard files.
  fs.writeFileSync(path.join(dir, 'passwords.json'), JSON.stringify({ Alpha: 'pwA', Beta: 'pwB' }))
  fs.writeFileSync(path.join(dir, 'passwords.w0.json'), JSON.stringify({ Gamma: 'pwG' }))
  fs.writeFileSync(path.join(dir, 'passwords.w1.json'), JSON.stringify({ Delta: 'pwD', Alpha: 'pwA2' }))

  const c = new Coordinator(makeCfg(dir), silent)
  const merged = c.readLegacyPasswords()
  check('legacy merge collects every shard file', merged && merged.Gamma === 'pwG' && merged.Delta === 'pwD', merged)
  check('legacy merge includes the single-file entries', merged && merged.Beta === 'pwB')
  check('later shard wins a duplicate (no data loss)', merged && merged.Alpha === 'pwA2')
}

// --- 3. an empty/missing legacy store migrates to nothing, not a crash ------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nolegacy-'))
  const c = new Coordinator(makeCfg(dir), silent)
  check('no legacy files -> null (caller skips migration)', c.readLegacyPasswords() === null)
}

// --- 4. validation rejects bad input BEFORE tearing down the pool -----------
async function lateTests () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-'))
  const before = fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')
  const c = new Coordinator(makeCfg(dir), silent)

  const bad = [
    ['empty host', { host: '' }],
    ['host with spaces', { host: 'bad host.example' }],
    ['host with slash', { host: 'evil/../etc' }],
    ['port 0', { host: 'ok.example', port: 0 }],
    ['port 99999', { host: 'ok.example', port: 99999 }],
    ['non-numeric port', { host: 'ok.example', port: 'abc' }],
    ['negative port', { host: 'ok.example', port: -5 }]
  ]
  for (const [label, arg] of bad) {
    const r = await c.setServer(arg)
    check(`rejects ${label}`, r.ok === false && typeof r.error === 'string', r)
  }

  const after = fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')
  check('a rejected switch never rewrites config.json', before === after)
  check('a rejected switch leaves the pool untouched', c.config.host === 'one.example' && c.config.port === 25565)

  // --- 5. switching to the SAME server is a no-op (no needless reconnect) ---
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'noop-'))
  const before2 = fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')
  const c2 = new Coordinator(makeCfg(dir2), silent)
  const r = await c2.setServer({ host: 'one.example', port: 25565, version: '1.20.1' })
  check('same server reports unchanged', r.ok === true && r.unchanged === true, r)
  const after2 = fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')
  check('an unchanged switch does not rewrite config.json', before2 === after2)

  // --- 6. SRV resolution rules (deterministic, no network) ------------------
  // An explicit non-default port ALWAYS means "connect here directly", so SRV
  // must never override it — otherwise an operator pointing at a specific port
  // would be silently redirected elsewhere.
  const explicit = await resolveAddress('wavesmpv2.aternos.me', 30041)
  check('explicit port skips SRV entirely',
    explicit.host === 'wavesmpv2.aternos.me' && explicit.port === 30041 && explicit.srv === null, explicit)

  // IPs and localhost have no SRV record to consult.
  const ip = await resolveAddress('127.0.0.1', 25565)
  check('IP host skips SRV', ip.host === '127.0.0.1' && ip.port === 25565 && ip.srv === null, ip)

  const loc = await resolveAddress('localhost', 25565)
  check('localhost skips SRV', loc.host === 'localhost' && loc.port === 25565 && loc.srv === null, loc)

  // A host with no SRV record must degrade gracefully, not throw.
  const noSrv = await resolveAddress('nonexistent.invalid', 25565, { timeoutMs: 1500 })
  check('missing SRV degrades to the configured address (no throw)',
    noSrv.host === 'nonexistent.invalid' && noSrv.port === 25565 && noSrv.srv === null, noSrv)

  // --- 7. live SRV lookup (network-dependent) ------------------------------
  // This is the Aternos case: port 25565 in config, real port in SRV. It needs
  // the internet, so a failure is reported but does not fail the suite.
  const live = await resolveAddress('wavesmpv2.aternos.me', 25565, { timeoutMs: 3000 })
  if (live.srv) {
    check('live Aternos SRV resolves to a real port',
      Number.isInteger(live.port) && live.port > 0 && live.port !== 25565, live)
  } else {
    console.log('SKIP live Aternos SRV lookup (offline or host gone) — rules above still hold')
  }
}

lateTests().then(() => {
  const failed = results.filter(r => !r.ok)
  console.log('---')
  console.log(failed.length ? `SERVER TEST FAILED (${failed.length})` : `SERVER TEST PASSED (${results.length} checks)`)
  process.exit(failed.length ? 1 : 0)
}).catch(err => {
  console.error('SERVER TEST THREW:', err)
  process.exit(1)
})
