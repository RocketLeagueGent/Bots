'use strict'

// Registration-quota detection + prompt-shape fixes.
//
// Root cause found live on wavesmpv2.aternos.me: AuthMe's maxRegPerIp refused
// every /register from our IP ("2/2 rocketleaguegent, prismpanda162"), so the
// bots sent a CORRECT register command, were refused, then got kicked for
// "Login timeout exceeded". These checks pin the detection and make sure the
// refusal is never mistaken for a prompt we should answer.

const { matchAuthPrompt, matchRegistrationCap } = require('./src/auth')

let pass = 0
let fail = 0

function ok (cond, label, extra) {
  if (cond) { pass++; console.log(`  ok   ${label}`) } else { fail++; console.log(`  FAIL ${label}${extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`) }
}
function section (t) { console.log(`\n${t}`) }

// --- the exact line AuthMe sent us, captured verbatim from a live join ------
const LIVE = 'You have exceeded the maximum number of registrations (2/2 rocketleaguegent, prismpanda162) for your connection!'

section('matchRegistrationCap: live server text')
{
  const r = matchRegistrationCap(LIVE)
  ok(r !== null, 'detects the live refusal', r)
  ok(r && r.used === 2, 'parses used=2', r)
  ok(r && r.limit === 2, 'parses limit=2', r)
}

section('matchRegistrationCap: other wordings')
{
  const variants = [
    'You have exceeded the maximum number of registrations (1/1 foo) for your connection!',
    'You have exceeded the maximum number of registrations for your connection!',
    'Too many registrations from your connection',
    'Registration limit reached',
    'You have reached the account limit',
    'Cannot register more accounts'
  ]
  for (const v of variants) {
    const r = matchRegistrationCap(v)
    ok(r !== null, `detects: ${v.slice(0, 52)}`, r)
  }
}

section('matchRegistrationCap: must NOT fire on normal traffic')
{
  const negatives = [
    // the actual prompts we must keep answering
    'Please, register to the server with the command: /register <password> <ConfirmPassword>',
    'Please, login with the command: /login <password>',
    // success / non-error lines
    'Successful login!',
    'You have registered successfully',
    'Welcome PrismPanda162 on Your Minecraft Server server',
    'This server uses AuthMeReloaded protection!',
    'PrismPanda162 joined the game',
    // ordinary player chat
    '<RocketLeagueGent> check this out',
    'anth is anything',
    ''
  ]
  for (const v of negatives) {
    ok(matchRegistrationCap(v) === null, `ignores: ${JSON.stringify(v).slice(0, 56)}`)
  }
}

section('the refusal is never answered as a prompt (no retry loop)')
{
  ok(matchAuthPrompt(LIVE) === null, 'matchAuthPrompt returns null for the refusal')
  ok(matchRegistrationCap(LIVE) !== null, 'matchRegistrationCap catches what matchAuthPrompt ignores')
}

section('prompt shape: <password> <ConfirmPassword> must be confirm:true')
{
  const p = matchAuthPrompt('Please, register to the server with the command: /register <password> <ConfirmPassword>')
  ok(p !== null, 'prompt detected', p)
  ok(p && p.type === 'register', 'type is register', p)
  // Regression: CONFIRM_RE was case-sensitive, so "<ConfirmPassword>" (capital
  // C) silently reported confirm:false on a server that literally spells out
  // the confirmation field.
  ok(p && p.confirm === true, 'confirm === true (was false before the /i fix)', p)
}

section('prompt shape: other confirm spellings still work (now case-insensitive)')
{
  for (const t of [
    '/register <password> <ConfirmPassword>',
    '/register <password> <confirmPassword>',
    'Please /register <password> <ConfirmPassword>',
    'Please register with /register <password> <password>',
    'Please register, then type your password twice to confirm'
  ]) {
    const p = matchAuthPrompt(t)
    ok(p && p.confirm === true, `confirm: ${JSON.stringify(t).slice(0, 58)}`, p)
  }
}

section('non-confirm prompts stay confirm:false')
{
  const p = matchAuthPrompt('Please, login with the command: /login <password>')
  ok(p && p.type === 'login' && p.confirm === false, 'login prompt: single arg', p)
}

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
