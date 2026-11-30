const { startApi } = require('./src/api.js')

const stub = {
  log: { info: () => {}, warn: () => {}, error: console.error },
  status: () => ({
    online: 2,
    wanted: 100,
    order: { mode: 'follow', target: 'RocketLeagueGent' },
    server: 'opencode.aternos.me:12345',
    // Present so the dashboard's aggression pill has something real to paint.
    aggression: { on: true, radius: 26, maxPursueMs: 25000 },
    // Present so the Perf stat has data (real status() embeds farm.perf()).
    perf: { tickAvgMs: 0.42, heapMB: 123 },
    // Present so the Brain card has data (real status() embeds brainInfo()).
    brain: { enabled: true, cooling: 0, queue: 0, answered: 12, failed: 1, lastError: null },
    bots: [{ name: 'bot1', mode: 'follow', target: 'RocketLeagueGent', health: 20, pos: { x: 1, y: 2, z: 3 }, ping: 50, proxy: null }]
  }),
  attack: () => 1,
  follow: () => 1,
  stop: () => 1,
  goto: () => 1,
  aggressionState: () => ({ on: true, radius: 26, maxPursueMs: 25000 }),
  aggression: () => 1,
  // Mirrors Farm.perf(): the fields the dashboard's Perf stat and /perf read.
  perf: () => ({
    tickAvgMs: 0.42, tickBots: 25, tickEveryMs: 200, tickBuckets: 4,
    pathfindBudget: 40, pathfindsThisSec: 3, pathfindingNow: 1,
    online: 2, wanted: 100, joins: 7, kicks: 1, retriesPending: 0,
    heapMB: 123, rssMB: 256, rejections: 0, uptimeSec: 60
  }),
  // Mirrors the merged Coordinator brainInfo() the dashboard card paints.
  brainInfo: () => ({
    enabled: true, shards: 1, cooling: 0, queue: 0,
    answered: 12, failed: 1, lastError: null
  }),
  brainToggle: () => 1,
  // Mirrors the real contract: number of bots on success, { ok:false, error }
  // for anything the planner rejects.
  build: (structure) => structure === 'hut'
    ? 1
    : { ok: false, error: 'unknown structure — try platform, wall, hut, tower, pole' }
}

const srv = startApi(stub, { apiPort: 8766, apiHost: '127.0.0.1', leader: 'RocketLeagueGent' })

async function main () {
  await new Promise(r => setTimeout(r, 400))
  const home = await fetch('http://127.0.0.1:8766/')
  const html = await home.text()
  console.log('GET / ->', home.status,
    '| dashboard:', html.includes('Bot Farm Control'),
    '| leader embedded:', html.includes('RocketLeagueGent'),
    '| buttons:', html.includes('Follow me') && html.includes('Go to') && html.includes('Attack'))
  const bad = await fetch('http://127.0.0.1:8766/nope')
  console.log('GET /nope ->', bad.status, await bad.text())

  // The dashboard is emitted from a TEMPLATE LITERAL, so a single un-escaped
  // backslash in the client code corrupts the served JS while the server side
  // stays perfectly happy. Parse it to be sure what we shipped is valid.
  const scriptAt = html.indexOf('<script>') + '<script>'.length
  const script = html.slice(scriptAt, html.indexOf('</script>'))
  let parseErr = null
  try { new Function(script) } catch (e) { parseErr = e.message }
  console.log('client script parses ->', parseErr === null, parseErr || '')

  // Regression: /ping reads `body.host`, and `body` used to be declared BELOW
  // that route — a temporal-dead-zone ReferenceError that made "Ping first"
  // return 500 on every click. Here the body is empty and the stub config has
  // no host/port, so a correct implementation short-circuits at validation
  // with 400. Anything else means the read threw.
  const ping = await fetch('http://127.0.0.1:8766/ping', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
  })
  const pingBody = await ping.json()
  console.log('POST /ping ->', ping.status, '|', JSON.stringify(pingBody))
  if (ping.status !== 400) { console.log('FAIL /ping should short-circuit at validation with 400'); process.exitCode = 1 }

  // The idle-aggression control must be reachable over HTTP, not just in chat.
  const aggro = await fetch('http://127.0.0.1:8766/aggression', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'off' })
  })
  const aggroBody = await aggro.json()
  console.log('POST /aggression ->', aggro.status, '|', JSON.stringify(aggroBody))
  if (aggro.status !== 200 || !aggroBody.ok) { console.log('FAIL /aggression route failed'); process.exitCode = 1 }
  if (!html.includes('Idle aggression')) { console.log('FAIL dashboard is missing the aggression card'); process.exitCode = 1 }

  console.log('aggression card present ->', html.includes('Idle aggression'))

  // The Builder control must be reachable over HTTP too, and report planner
  // rejections as a 400 with the reason.
  const buildBad = await fetch('http://127.0.0.1:8766/build', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ structure: 'nonsense' })
  })
  const buildBadBody = await buildBad.json()
  console.log('POST /build (bad) ->', buildBad.status, '|', JSON.stringify(buildBadBody))
  if (buildBad.status !== 400 || !/unknown structure/.test(buildBadBody.error || '')) {
    console.log('FAIL /build should 400 with the reason on an unknown structure')
    process.exitCode = 1
  }

  const buildOk = await fetch('http://127.0.0.1:8766/build', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ structure: 'hut' })
  })
  const buildOkBody = await buildOk.json()
  console.log('POST /build ->', buildOk.status, '|', JSON.stringify(buildOkBody))
  if (buildOk.status !== 200 || buildOkBody.bots !== 1) { console.log('FAIL /build route failed'); process.exitCode = 1 }

  const builderCard = html.includes('Builder') && html.includes('buildsel') && html.includes('value="hut"')
  console.log('builder card present ->', builderCard)
  if (!builderCard) { console.log('FAIL dashboard is missing the Builder card'); process.exitCode = 1 }

  // Engine-room snapshot must be reachable over HTTP and show up as a stat.
  const perf = await fetch('http://127.0.0.1:8766/perf')
  const perfBody = await perf.json()
  console.log('GET /perf ->', perf.status, '|', JSON.stringify(perfBody))
  if (perf.status !== 200 || perfBody.tickAvgMs !== 0.42 || perfBody.heapMB !== 123) {
    console.log('FAIL /perf route failed or returned the wrong shape')
    process.exitCode = 1
  }
  const perfStat = html.includes('s-perf') && html.includes('>Perf<')
  console.log('perf stat present ->', perfStat)
  if (!perfStat) { console.log('FAIL dashboard is missing the Perf stat'); process.exitCode = 1 }

  // The AI brain must be visible and toggleable over HTTP.
  const brain = await fetch('http://127.0.0.1:8766/brain')
  const brainBody = await brain.json()
  console.log('GET /brain ->', brain.status, '|', JSON.stringify(brainBody))
  if (brain.status !== 200 || brainBody.answered !== 12 || brainBody.enabled !== true) {
    console.log('FAIL /brain route failed or returned the wrong shape')
    process.exitCode = 1
  }

  const brainOff = await fetch('http://127.0.0.1:8766/brain', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false })
  })
  const brainOffBody = await brainOff.json()
  console.log('POST /brain ->', brainOff.status, '|', JSON.stringify(brainOffBody))
  if (brainOff.status !== 200 || !brainOffBody.ok) {
    console.log('FAIL POST /brain toggle failed')
    process.exitCode = 1
  }

  const brainNoArg = await fetch('http://127.0.0.1:8766/brain', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
  })
  if (brainNoArg.status !== 400) { console.log('FAIL POST /brain without enabled should 400'); process.exitCode = 1 }

  const brainCard = html.includes('AI brain') && html.includes('brainstate')
  console.log('brain card present ->', brainCard)
  if (!brainCard) { console.log('FAIL dashboard is missing the AI brain card'); process.exitCode = 1 }
  // Close the listener and let the process end NATURALLY.
  //
  // Calling process.exit(0) here tripped a libuv assertion on Windows
  // (`Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`), reporting a
  // fully passing run as exit -1073740791: exit() races the server handle's
  // own closing sequence. Force-drop idle connections first so close() cannot
  // hang waiting on the fetch agent's keep-alive sockets.
  try {
    if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections()
    await new Promise(r => srv.close(r))
  } catch (_) {}
}

main().catch(e => { console.error('FAIL', e); process.exit(1) })
