#!/usr/bin/env node
'use strict'

// Microsoft / Xbox device-code login harvester for the Bedrock shard.
//
// WHY THIS EXISTS
// Microsoft no longer accepts plain password logins for Xbox Live (the
// "password grant" was retired), so an account created by
// silvestrodecaro/microsoft-account-creator cannot be used headlessly with
// just email+password. The only supported flow is device code:
//
//   1. this script prints a code and https://microsoft.com/link
//   2. a human opens that URL, signs in AS that specific account, enters the code
//   3. prismarine-auth caches a refresh token in ./msa-cache/<id>/
//
// After that one-time step, bedrock-protocol (see src/bedrock.js) reuses the
// cached token and joins with no human involvement, which is what makes 100+
// Bedrock bots practical.
//
// USAGE
//   node msa-login.mjs                 # all accounts in accounts_msa.json
//   node msa-login.mjs b3              # just one, by id
//   node msa-login.mjs --status        # which ids already have a token cache

const fs = require('fs')
const path = require('path')

const ROOT = __dirname
const cfgPath = path.join(ROOT, 'bedrock.config.json')
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {}

const accountsFile = path.resolve(ROOT, cfg.accountsFile || './accounts_msa.json')
const cacheRoot = path.resolve(ROOT, cfg.tokenCacheDir || './msa-cache')

if (!fs.existsSync(accountsFile)) {
  console.error(`[msa] no ${path.basename(accountsFile)} found.`)
  console.error(`[msa] copy accounts_msa.example.json -> accounts_msa.json and fill in:`)
  console.error(`[msa]   [{ "id": "b0", "email": "bot0@outlook.com" }, ...]`)
  process.exit(1)
}

const accounts = JSON.parse(fs.readFileSync(accountsFile, 'utf8'))
const byId = new Map(accounts.map(a => [String(a.id), a]))

function cacheDirFor(acct) {
  return path.join(cacheRoot, String(acct.id))
}

function hasToken(acct) {
  const dir = cacheDirFor(acct)
  if (!fs.existsSync(dir)) return false
  // prismarine-auth writes a per-account json blob (name varies by version).
  return fs.readdirSync(dir).some(f => f.endsWith('.json'))
}

const args = process.argv.slice(2)

if (args.includes('--status')) {
  let ok = 0
  for (const acct of accounts) {
    const has = hasToken(acct)
    if (has) ok++
    console.log(`${has ? 'READY ' : 'MISSING'} ${acct.id}  ${acct.email || ''}`)
  }
  console.log(`\n${ok}/${accounts.length} accounts have a cached token`)
  process.exit(0)
}

const targets = args.filter(a => !a.startsWith('--'))
const todo = targets.length ? targets.map(id => {
  const acct = byId.get(id)
  if (!acct) { console.error(`[msa] unknown account id: ${id}`); process.exit(1) }
  return acct
}) : accounts

let Authflow
try {
  ({ Authflow } = require('prismarine-auth'))
} catch {
  console.error('[msa] prismarine-auth missing. Run: npm install prismarine-auth')
  process.exit(1)
}

;(async () => {
  console.log(`[msa] ${todo.length} account(s) to authenticate\n`)

  for (const [i, acct] of todo.entries()) {
    const tag = `[msa ${i + 1}/${todo.length}] ${acct.id}`
    const dir = cacheDirFor(acct)
    fs.mkdirSync(dir, { recursive: true })

    if (hasToken(acct) && !args.includes('--force')) {
      console.log(`${tag} already cached (use --force to redo)`)
      continue
    }

    console.log(`${tag} starting device-code login for ${acct.email || acct.id}`)
    console.log('   sign in as THIS account, not your main one.')

    const flow = new Authflow(
      String(acct.id),
      dir,
      { flow: 'msal', authTitle: '00000000441cc96b' },
      (code) => {
        console.log('\n   ---------------------------------------------------')
        console.log(`   code: ${code.userCode}`)
        console.log(`   url : ${code.verificationUri || 'https://microsoft.com/link'}`)
        console.log('   ---------------------------------------------------\n')
      }
    )

    try {
      // getXboxToken() is what the Bedrock client ultimately needs; it forces
      // the interactive step now rather than at join time.
      const tok = await flow.getXboxToken()
      const xuid = tok && (tok.xuid || (tok.userXUID))
      console.log(`${tag} OK${xuid ? `  xuid=${xuid}` : ''}\n`)
    } catch (err) {
      console.error(`${tag} FAILED: ${err.message || err}\n`)
    }

    if (i < todo.length - 1) await new Promise(r => setTimeout(r, 800))
  }

  console.log('[msa] done. Verify with: node msa-login.mjs --status')
})()
