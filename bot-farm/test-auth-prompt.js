// Verifies AuthMe prompt detection: crucially, that we tell the single-argument
// /register form apart from the confirm-twice form, and that ordinary chat
// mentioning those words never triggers a reply.
const { matchAuthPrompt } = require('./src/auth')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` -> ${JSON.stringify(extra)}`}`)
}

// --- the two register shapes ------------------------------------------------
{
  const m = matchAuthPrompt('Please use /register <password> <password> to confirm your account.')
  check('confirm-twice register prompt is detected', m && m.type === 'register', m)
  check('confirm-twice register prompt sets confirm=true', m && m.confirm === true, m)
}
{
  const m = matchAuthPrompt('Please use /register <password> to create an account.')
  check('SINGLE-argument register prompt is detected', m && m.type === 'register', m)
  check('single-argument register prompt sets confirm=FALSE', m && m.confirm === false, m)
}
{
  const m = matchAuthPrompt('You must register first. Usage: /register <pass>')
  check('usage-style single-arg register prompt works', m && m.type === 'register' && m.confirm === false, m)
}

// --- login is always one argument -------------------------------------------
{
  const m = matchAuthPrompt('Please login using /login <password>')
  check('login prompt is detected', m && m.type === 'login', m)
  check('login prompt never sets confirm (single arg only)', m && m.confirm === false, m)
}
{
  const m = matchAuthPrompt('You are not logged in! Use /login <password> <password> to confirm.')
  check('login stays single-arg even if prompt mentions confirm', m && m.type === 'login' && m.confirm === false, m)
}

// --- must NOT trigger on ordinary chat --------------------------------------
{
  check('player saying "register" in conversation is ignored',
    matchAuthPrompt('hey can you register on the shop for me') === null)
  check('player saying "login" is ignored',
    matchAuthPrompt('my login is broken lol') === null)
  check('a success message does not trigger a reply',
    matchAuthPrompt('You are now logged in! Have fun.') === null)
  check('success of registration does not trigger a reply',
    matchAuthPrompt('Successfully registered! Welcome.') === null)
  check('empty string is ignored', matchAuthPrompt('') === null)
  check('null is ignored', matchAuthPrompt(null) === null)
  check('very long text is ignored', matchAuthPrompt('register '.repeat(200)) === null)
  check('unrelated chat is ignored', matchAuthPrompt('anyone want to go mining?') === null)
}

// --- realistic AuthMe variants ----------------------------------------------
{
  const m = matchAuthPrompt('§c[AuthMe]§r Please, register using /register <password> <password>')
  check('coloured AuthMe prompt (§ codes) is detected', m && m.type === 'register' && m.confirm === true, m)
}
{
  const m = matchAuthPrompt('[AuthMe] /register <password>')
  check('bracketed plugin prefix with single arg works', m && m.confirm === false, m)
}
{
  const m = matchAuthPrompt('You need to /login first!')
  check('short "need to /login" prompt works', m && m.type === 'login', m)
}

// --- confirm keyword variants -----------------------------------------------
{
  check('explicit "confirm" word sets confirm', (() => {
    const m = matchAuthPrompt('Please /register <password> and confirm it below')
    return m && m.confirm === true
  })())
  check('"twice" sets confirm', (() => {
    const m = matchAuthPrompt('Type /register twice to confirm your password')
    return m && m.confirm === true
  })())
  check('"<confirm>" placeholder sets confirm', (() => {
    const m = matchAuthPrompt('Use /register <password> <confirm>')
    return m && m.confirm === true
  })())
}

// --- capitalization: DIRECTED_RE and CONFIRM_RE are now case-insensitive ----
//
// Both were built WITHOUT the 'i' flag while every other pattern in auth.js
// had it. Real plugins capitalize sentence starts, so these prompts were
// silently ignored (no /register sent at all) and the bot idled until the
// server kicked it for login timeout.
{
  const cases = [
    ['Please register to continue', 'register'],
    ['Please, register to the server with the command: /register <password> <ConfirmPassword>', 'register'],
    ['You must register first', 'register'],
    ['Usage: /register <password> <password>', 'register'],
    ['Invalid login command', 'login'],
    ['You must log in to continue', 'login']
  ]
  for (const [text, want] of cases) {
    const m = matchAuthPrompt(text)
    check(`capitalized prompt detected: ${JSON.stringify(text).slice(0, 58)}`, m && m.type === want, m)
  }
}
{
  // The live wavesmpv2 wording: capital-C ConfirmPassword defeated the
  // case-sensitive CONFIRM_RE, so confirm reported false on a prompt that
  // literally spells out the confirmation field.
  const m = matchAuthPrompt('Please, register to the server with the command: /register <password> <ConfirmPassword>')
  check('<ConfirmPassword> (capital C) reports confirm:true', m && m.confirm === true, m)
}

const failed = results.filter(r => !r.ok)
console.log('---')
console.log(failed.length ? `AUTH PROMPT TEST FAILED (${failed.length})` : `AUTH PROMPT TEST PASSED (${results.length} checks)`)
process.exit(failed.length ? 1 : 0)
