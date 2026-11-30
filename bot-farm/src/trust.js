'use strict'

const fs = require('fs')
const path = require('path')

// Persistent list of players who may drive the bot farm with "!commands".
//
// The configured leader(s) are ALWAYS authorized and can never be removed —
// this file only holds the extra people the leader has trusted. Persisting it
// means a restart doesn't silently revoke your friends' access.
//
// In sharded mode only the COORDINATOR owns a store: it is the single
// authority for leader commands, so whitelist edits happen exactly once.

class TrustStore {
  constructor (file, leaders = [], log = console) {
    this.file = file
    this.leaders = new Set(leaders.filter(Boolean))
    this.log = log
    this.trusted = new Set()
    this.load()
  }

  load () {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      this.trusted = new Set(Array.isArray(data) ? data : (data.trusted || []))
    } catch (_) {
      this.trusted = new Set()
    }
  }

  save () {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify({ trusted: [...this.trusted] }, null, 2))
      return true
    } catch (err) {
      this.log.warn(`[trust] failed to save whitelist: ${err.message}`)
      return false
    }
  }

  isLeader (name) { return Boolean(name) && this.leaders.has(name) }

  // Leaders are authorized implicitly, so they never need to be whitelisted.
  isTrusted (name) { return this.isLeader(name) || this.trusted.has(name) }

  add (name) {
    if (!name || this.isLeader(name)) return false
    if (this.trusted.has(name)) return false
    this.trusted.add(name)
    return this.save()
  }

  remove (name) {
    if (!name || this.isLeader(name)) return false // can't strip the boss
    if (!this.trusted.has(name)) return false
    this.trusted.delete(name)
    return this.save()
  }

  list () {
    // Leader first, then trusted extras, sorted for stable output.
    return [...this.leaders, ...[...this.trusted].sort()]
  }
}

module.exports = { TrustStore }
