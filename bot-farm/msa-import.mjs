#!/usr/bin/env node
'use strict'

// Turn a plain list of Outlook/Hotmail addresses (one per line) into
// accounts_msa.json, which msa-login.mjs and src/bedrock.js consume.
//
//   node msa-import.mjs accounts.txt
//   node msa-import.mjs accounts.txt --merge   # keep existing ids
//
// Lines may also be "email<TAB>password" or "email:password" — the password is
// ignored here (login is device-code, never password-based) but is preserved
// in the .secrets sidecar so you keep a record of what the tool generated.

const fs = require('fs')
const path = require('path')

const ROOT = __dirname
const input = process.argv[2]
const merge = process.argv.includes('--merge')

if (!input) {
  console.error('usage: node msa-import.mjs <accounts.txt> [--merge]')
  process.exit(1)
}

const raw = fs.readFileSync(path.resolve(input), 'utf8')
const rows = raw.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'))

const accounts = []
const secrets = []

rows.forEach((line) => {
  const parts = line.split(/[\t:|,]/).map(s => s.trim()).filter(Boolean)
  const email = parts.find(p => p.includes('@'))
  if (!email) return
  const password = parts.find(p => p !== email)
  accounts.push({ id: '', email })
  if (password) secrets.push({ email, password })
})

if (!accounts.length) {
  console.error('[import] no email-looking lines found in', input)
  process.exit(1)
}

const outFile = path.join(ROOT, 'accounts_msa.json')

if (merge && fs.existsSync(outFile)) {
  const existing = JSON.parse(fs.readFileSync(outFile, 'utf8'))
  const seen = new Set(existing.map(a => a.email.toLowerCase()))
  for (const a of accounts) {
    if (!seen.has(a.email.toLowerCase())) existing.push(a)
  }
  fs.writeFileSync(outFile, JSON.stringify(existing, null, 2))
} else {
  fs.writeFileSync(outFile, JSON.stringify(accounts, null, 2))
}

// Assign stable ids after the fact so --merge never renumbers.
const final = JSON.parse(fs.readFileSync(outFile, 'utf8'))
const used = new Set(final.filter(a => a.id).map(a => a.id))
let n = 0
for (const a of final) {
  if (a.id) continue
  while (used.has(`b${n}`)) n++
  a.id = `b${n}`
  used.add(a.id)
}
fs.writeFileSync(outFile, JSON.stringify(final, null, 2))

if (secrets.length) {
  const sidecar = path.join(ROOT, 'accounts_msa.secrets.json')
  fs.writeFileSync(sidecar, JSON.stringify(secrets, null, 2))
  console.log(`[import] ${secrets.length} password(s) saved to ${path.basename(sidecar)} (git-ignored, keep local)`)
}

console.log(`[import] ${final.length} account(s) -> ${path.basename(outFile)}`)
console.log('[import] next: node msa-login.mjs --status')
