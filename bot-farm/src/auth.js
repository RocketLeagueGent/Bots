'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

// Persists one stable password per bot so an AuthMe-style plugin can be
// satisfied: first join sends /register <pw> <pw>, every rejoin sends
// /login <pw> with the SAME password (a fresh random one each time would
// make rejoin always fail).
//
// Passwords are chat/command-safe (letters + digits only) so they survive
// being pasted into a Minecraft command line.

const CHARSET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

// ---------------------------------------------------------------------------
// AuthMe prompt detection.
//
// Some servers merely TELL you to register ("Please use /register ...") and
// expect the bot to answer in chat. Those prompts come in two shapes:
//
//   /register <password> <password>   <- wants the password TWICE
//   /register <password>              <- wants it ONCE, no confirmation
//
// Guessing wrong means the bot sends the wrong arity, the plugin rejects it,
// and the bot sits at the login screen forever. So we read what the prompt
// actually asked for and answer that shape exactly.
// ---------------------------------------------------------------------------

const REGISTER_RE = /(?:\/|\b)register\b|\bregistration\b/i
const LOGIN_RE = /(?:\/|\b)login\b|\blog\s*in\b|\bsign\s*in\b/i

// Signals that the prompt wants the password repeated / confirmed.
//
// Case-INSENSITIVE on purpose: real servers word this "<ConfirmPassword>",
// and a case-sensitive match silently reported confirm=false — so a server
// asking for the confirmation field twice could be answered with only one
// argument, which AuthMe rejects.
const CONFIRM_RE = new RegExp([
  '<\\s*(?:password|pass|pw)\\s*>\\s*(?:<|\\band\\b|\\/,?\\s*)\\s*<\\s*(?:password|pass|pw|confirm|repeat)',
  '<\\s*(?:confirm|repeat|password2|password\\s*confirm|pass2|pw2)',
  '\\bconfirm(?:ation)?\\b',
  '\\bre-?type\\b',
  '\\btwice\\b',
  '\\bagain\\b',
  'twice\\s+to\\s+confirm',
  '<\\s*password\\s*>\\s*<\\s*password\\s*>'
].join('|'), 'i')

// A prompt is only actionable if it is either a literal command in the text
// ("/register ...") or a phrasing clearly aimed at the reader. Requiring this
// keeps the bots from answering a player who merely says the word "register"
// in normal conversation — a bare `\sregister` match would false-positive on
// "can you register on the shop for me".
const SLASH_CMD_RE = /\/(?:register|login|reg|log\s*in)\b/i

// Case-INSENSITIVE, like every other pattern here. Server plugins capitalize
// the start of a sentence ("Please register to continue", "Usage:", "Invalid
// login"), and a case-sensitive match left those with NO detected prompt — the
// bot then never answered and sat at the login screen until the kick.
const DIRECTED_RE = new RegExp([
  // Imperative phrasings aimed at the reader, with or without a slash.
  'please\\s+(?:use|type|enter|supply|provide|run|execute|first)?\\s*<?\\s*(?:/)?\\s*(?:register|login|sign\\s*in|log\\s*in)',
  'you\\s+(?:must|need|have|should|are\\s+required)\\s+(?:to\\s+)?(?:register|log\\s*in|login|sign\\s*in)',
  '(?:must|need|have)\\s+(?:first\\s+)?(?:be\\s+)?(?:logged\\s*in|registered|authenticated)',
  'need\\s+(?:to\\s+)?(?:register|log\\s*in|login)',
  'not\\s+(?:logged\\s*in|registered|authenticated)',
  'usage\\s*:',
  'invalid\\s+(?:login|registration|command|password)',
  'commands?\\s*:',
  '(?:register|login)\\s+first',
  'logged\\s*out'
].join('|'), 'i')

const MAX_PROMPT_LEN = 400

/**
 * Decide whether a line of server text is an auth prompt.
 * @returns {null | { type: 'register'|'login', confirm: boolean }}
 */
function matchAuthPrompt (text) {
  if (typeof text !== 'string') return null
  // Chat lines from other players can be long; prompts are short and direct.
  if (!text || text.length > MAX_PROMPT_LEN) return null

  const isRegister = REGISTER_RE.test(text)
  const isLogin = LOGIN_RE.test(text)
  if (!isRegister && !isLogin) return null

  // "successfully registered" / "you are now logged in" are RESULTS, not
  // requests — answering them would loop forever.
  if (/successfully|you\s+are\s+now|welcome|congrat/i.test(text)) return null

  // Require a literal command or a directive aimed at this player; a bare
  // mention of the word in conversation is not enough.
  if (!SLASH_CMD_RE.test(text) && !DIRECTED_RE.test(text)) return null

  const type = isRegister ? 'register' : 'login'
  // Login is always a single argument. Register may or may not want a
  // confirmation field, so inspect the prompt for that.
  const confirm = type === 'register' && CONFIRM_RE.test(text)
  return { type, confirm }
}

function randomPassword (len = 12) {
  const bytes = crypto.randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += CHARSET[bytes[i] % CHARSET.length]
  return out
}

class AuthStore {
  // `fixedPassword` (config.auth.password) replaces the per-bot random one
  // entirely: every bot registers and logs in with the same value. Set it when
  // you want a fleet you can actually reason about instead of 250 secrets.
  //
  // Every stored password is rewritten to the fixed value as the file is read,
  // so a store left over from an earlier configuration converges on the single
  // value rather than quietly keeping stale secrets the server no longer has.
  constructor (file, log = console, fixedPassword) {
    this.file = file
    this.log = log
    this.fixed = (typeof fixedPassword === 'string' && fixedPassword.length) ? fixedPassword : null
    this.passwords = {}
    this.load()
    if (this.fixed) {
      const changed = this.applyFixed()
      if (changed) this.log.info(`[auth] rewrote ${changed} stored password(s) to the configured fixed password`)
    }
  }

  load () {
    try {
      this.passwords = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch (_) {
      this.passwords = {}
    }
  }

  save () {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify(this.passwords, null, 2))
    } catch (err) {
      this.log.warn(`[auth] failed to save passwords: ${err.message}`)
    }
  }

  // Force every EXISTING entry onto the fixed password. Returns the count
  // actually changed (0 when already converged).
  applyFixed () {
    if (!this.fixed) return 0
    let changed = 0
    for (const name of Object.keys(this.passwords)) {
      if (this.passwords[name] !== this.fixed) { this.passwords[name] = this.fixed; changed++ }
    }
    if (changed) this.save()
    return changed
  }

  // Rebuild the store around an EXACT roster: each name in `names` gets the
  // fixed password (or keeps its stored one, else a fresh random), and every
  // entry not in the roster is DROPPED. Used by reset-passwords.js when the
  // fleet is re-identified — stale keys would otherwise linger forever.
  reset (names) {
    const before = Object.keys(this.passwords).length
    const next = {}
    for (const n of names) {
      if (!n) continue
      next[n] = this.fixed || this.passwords[n] || randomPassword(12)
    }
    this.passwords = next
    this.save()
    const dropped = before - Object.keys(next).length
    if (dropped > 0) this.log.info(`[auth] dropped ${dropped} stale password entr(ies)`)
    return Object.keys(next).length
  }

  // Stable per-bot password: reuse the stored one, else generate + persist.
  get (name) {
    // Fixed mode: the stored value is only a mirror, so correct it on the spot.
    if (this.fixed) {
      if (this.passwords[name] !== this.fixed) {
        this.passwords[name] = this.fixed
        this.save()
      }
      return this.fixed
    }
    if (this.passwords[name]) return this.passwords[name]
    const pw = randomPassword(12)
    this.passwords[name] = pw
    this.save()
    return pw
  }

  all () {
    return { ...this.passwords }
  }
}

// ---------------------------------------------------------------------------
// AuthMe registration quota.
//
// AuthMe's `maxRegPerIp` (default 1, **0 = unlimited**) caps how many accounts
// may be CREATED from one IP address. Once the cap is hit every /register from
// this machine is refused with a message that states the tally itself:
//
//   "You have exceeded the maximum number of registrations (2/2 a, b) for your connection!"
//
// No amount of retrying fixes that — the ONLY fix is raising maxRegPerIp in
// plugins/AuthMe/config.yml (or pre-registering from elsewhere). Detecting it
// lets the farm shout the real remedy instead of silently rejoining, failing,
// and burning the login timeout on every bot forever.
// ---------------------------------------------------------------------------
const REG_CAP_RE = /exceeded\s+the\s+maximum\s+number\s+of\s+registrations\s*(?:\(\s*(\d+)\s*\/\s*(\d+)\s*[^)]*\))?/i

// Softer wordings used by other builds / language packs. Both word orders are
// common: "account limit reached" and "you have reached the account limit".
const REG_CAP_ALT_RE = new RegExp([
  '(?:too\\s+many|maximum\\s+number\\s+of)\\s+(?:accounts?\\s+)?registrations?',
  '(?:registration|account)\\s+(?:limit|quota|allowance)\\s+(?:reached|exceeded|full|hit)',
  '(?:reached|exceeded|hit)\\s+(?:the\\s+)?(?:registration|account)\\s+(?:limit|quota|allowance)',
  'cannot\\s+register\\s+more\\s+accounts'
].join('|'), 'i')

/**
 * @returns {null | { used: number|null, limit: number|null }}
 *          null when the line is not a registration-quota refusal.
 */
function matchRegistrationCap (text) {
  if (typeof text !== 'string' || !text) return null
  if (text.length > MAX_PROMPT_LEN * 2) return null
  const m = REG_CAP_RE.exec(text)
  if (m) {
    return {
      used: m[1] ? Number(m[1]) : null,
      limit: m[2] ? Number(m[2]) : null
    }
  }
  if (REG_CAP_ALT_RE.test(text)) return { used: null, limit: null }
  return null
}

module.exports = { AuthStore, randomPassword, matchAuthPrompt, matchRegistrationCap }
