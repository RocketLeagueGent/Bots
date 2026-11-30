'use strict'

// Bedrock shard: connects N Bedrock clients to the Geyser endpoint in front of
// the (offline-mode / cracked) Java server.
//
// Two auth modes, chosen by bedrock.config.json:
//   offline: true   -> username-only, no Microsoft account, no license.
//                      This is what a cracked/floodgate Geyser server needs.
//   offline: false  -> Microsoft accounts harvested by ../msa-login.mjs
//                      (requires a purchased Minecraft license on each).
//
// Deliberately a SEPARATE process from src/index.js. The Java swarm runs 250
// mineflayer sockets across worker threads; Bedrock clients are heavier and
// fail differently, so a Bedrock crash must never take the Java farm with it.
//
// Run:  node src/bedrock.js

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'bedrock.config.json'), 'utf8'))

let createClient
try {
  ({ createClient } = require('bedrock-protocol'))
} catch {
  console.error('[bedrock] bedrock-protocol not installed. Run: npm install bedrock-protocol')
  process.exit(1)
}

const offline = cfg.offline !== false
const botCount = Math.max(1, Number(cfg.botCount) || 20)
const accountsFile = path.resolve(ROOT, cfg.accountsFile || './accounts_msa.json')
const cacheRoot = path.resolve(ROOT, cfg.tokenCacheDir || './msa-cache')

function buildAccounts() {
  if (!offline) {
    if (!fs.existsSync(accountsFile)) {
      console.error(`[bedrock] missing ${path.basename(accountsFile)} — see accounts_msa.example.json`)
      process.exit(1)
    }
    return JSON.parse(fs.readFileSync(accountsFile, 'utf8')).slice(0, botCount)
  }
  // Cracked mode: usernames only. bedrock-protocol generates a local offline
  // identity (XUID) for each one; nothing is sent to Microsoft.
  if (fs.existsSync(accountsFile)) {
    const list = JSON.parse(fs.readFileSync(accountsFile, 'utf8'))
    if (Array.isArray(list) && list.length) return list.slice(0, botCount)
  }
  const prefix = cfg.usernamePrefix || 'BED'
  return Array.from({ length: botCount }, (_, i) => ({ id: `${prefix}${i + 1}`, username: `${prefix}${i + 1}` }))
}

const accounts = buildAccounts()

function cacheDirFor(acct) {
  return path.join(cacheRoot, String(acct.id))
}

function hasToken(acct) {
  const dir = cacheDirFor(acct)
  return fs.existsSync(dir) && fs.readdirSync(dir).some(f => f.endsWith('.json'))
}

const logPath = path.resolve(ROOT, cfg.logFile || './bedrock-run.log')
const logStream = fs.createWriteStream(logPath, { flags: 'a' })

function log(line) {
  const msg = `[${new Date().toISOString()}] ${line}`
  console.log(msg)
  logStream.write(msg + '\n')
}

const state = new Map() // id -> { client, attempts, timer }

function schedule(acct, delay) {
  const st = state.get(acct.id)
  if (st.timer) clearTimeout(st.timer)
  st.timer = setTimeout(() => connect(acct), delay)
}

function connect(acct) {
  const st = state.get(acct.id)
  const delay = Math.min(
    (cfg.reconnectDelayMs || 20000) * Math.max(1, st.attempts),
    cfg.maxReconnectDelayMs || 120000
  )

  if (!offline && !hasToken(acct)) {
    log(`${acct.id} SKIP no cached token — run: node msa-login.mjs ${acct.id}`)
    return
  }

  const username = acct.username || acct.email || acct.id
  const opts = {
    host: cfg.host,
    port: cfg.port,
    username,
    offline,
    connectTimeout: 20000
  }
  // Geyser advertises a newer protocol than the bundled minecraft-data knows
  // about, so we present an older client version it still accepts. Overridable
  // from bedrock.config.json ("version": "1.21.80" / null to auto-detect).
  if (cfg.version) opts.version = cfg.version
  if (!offline) {
    opts.profilesFolder = cacheDirFor(acct)
    opts.onMsaCode = (code) => {
      log(`${acct.id} needs interactive re-login: ${code.verificationUri || 'https://microsoft.com/link'} code ${code.userCode}`)
    }
  }

  let client
  try {
    client = createClient(opts)
  } catch (err) {
    log(`${acct.id} createClient failed: ${err.message || err}`)
    st.attempts++
    schedule(acct, delay)
    return
  }

  st.client = client

  client.on('spawn', () => {
    st.attempts = 0
    log(`${username} spawned`)
    if (cfg.move !== false) startMove(client, acct.id)
  })

  client.on('text', (pkt) => {
    const msg = pkt && pkt.source_name ? `${pkt.source_name}: ${pkt.message}` : (pkt && pkt.message)
    if (msg) log(`${username} chat ${msg}`.slice(0, 300))
  })

  client.on('kick', (pkt) => log(`${username} KICKED ${JSON.stringify(pkt).slice(0, 200)}`))

  client.on('error', (err) => log(`${username} error: ${err.message || err}`))

  client.on('close', (reason) => {
    log(`${username} closed (${reason || 'unknown'})`)
    st.attempts++
    schedule(acct, delay)
  })
}

// Bedrock has no "attack" primitive here; a small periodic hop keeps the
// session alive and looks like a player instead of a statue. Cheap and safe.
function startMove(client, id) {
  const every = cfg.moveEveryMs || 6000
  const iv = setInterval(() => {
    if (!client || client.status !== 'open') return clearInterval(iv)
    try {
      client.queue('player_auth_input', {
        position: { x: (Math.random() - 0.5) * 2, y: 65, z: (Math.random() - 0.5) * 2 },
        pitch: 0,
        yaw: Math.random() * Math.PI * 2,
        head_yaw: 0,
        input_data: { jumping: true, sneaking: false, sprinting: false },
        input_mode: 1,
        play_mode: 0,
        interaction_model: 0,
        tick: BigInt(Date.now())
      })
    } catch {
      /* shape differs between protocol versions; movement is cosmetic */
    }
  }, every)
}

log(`--- bedrock shard: ${accounts.length} bot(s) -> ${cfg.host}:${cfg.port} (${offline ? 'offline/cracked, no MSA' : 'Microsoft auth'}) ---`)

accounts.forEach((acct, i) => {
  state.set(acct.id, { client: null, attempts: 0, timer: null })
  setTimeout(() => connect(acct), i * (cfg.joinDelayMs || 1500))
})

process.on('SIGINT', () => {
  log('shutting down bedrock shard')
  for (const st of state.values()) {
    if (st.timer) clearTimeout(st.timer)
    try { st.client && st.client.disconnect() } catch {}
  }
  setTimeout(() => process.exit(0), 1000)
})
