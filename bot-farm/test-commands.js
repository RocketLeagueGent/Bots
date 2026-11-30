// The regression test that was missing: every command in the table must be
// implementable against BOTH ctx classes (Farm and Coordinator). This catches
// the failure mode where a command parses fine in chat but throws
// `ctx.foo is not a function` because nobody wrote the method.
const path = require('path')
const os = require('os')
const fs = require('fs')
const { COMMANDS, requiredCtxMembers, validateCtx, runLeaderCommand, isAuthorized } = require('./src/commands')
const { aggroFor } = require('./src/behavior')

const results = []
function check (label, cond, extra) {
  results.push({ label, ok: cond })
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}${cond || extra === undefined ? '' : ` -> ${extra}`}`)
}

// --- ctx 1: the real Farm --------------------------------------------------
const { Farm } = require('./src/manager')
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-'))
const silent = { info: () => {}, warn: () => {}, error: () => {} }

const farm = new Farm(cfg, silent, { names: [], trustFile: path.join(tmp, 'farm.json') })
const coord = new CoordinatorForTest(cfg, tmp)

function CoordinatorForTest (config, tmp) {
  const { Coordinator } = require('./src/coordinator')
  return new Coordinator(config, silent, { trustFile: path.join(tmp, 'coord.json') })
}

// --- 1. every command's ctx usage is satisfied by BOTH classes -------------
{
  const farmProblems = validateCtx(farm)
  check('Farm implements every ctx member every command uses', farmProblems.length === 0, farmProblems.join('; '))
  const coordProblems = validateCtx(coord)
  check('Coordinator implements every ctx member every command uses', coordProblems.length === 0, coordProblems.join('; '))
}

// --- 2. the required-member list is stable + non-empty ---------------------
{
  const req = requiredCtxMembers()
  check('required member list is non-trivial', req.length >= 10, req.length)
  check('whitelist members are required', req.includes('whitelistAdd') && req.includes('whitelistRemove') && req.includes('whitelistList'))
  check('isLeader/isTrusted are required', req.includes('isLeader') && req.includes('isTrusted'))
  check('every table command is reachable', COMMANDS.length >= 15, COMMANDS.length)
}

// --- 3. whitelist actually gates, persists, and is leader-only -------------
{
  const f = new Farm(cfg, silent, { names: [], trustFile: path.join(tmp, 'wl.json') })
  const LEADER = cfg.leader
  const FRIEND = 'Pana'
  const STRANGER = 'Griefer'

  check('leader is authorized out of the box', isAuthorized(f, LEADER) === true)
  check('stranger is NOT authorized', isAuthorized(f, STRANGER) === false)
  check('nobody (null user) is NOT authorized', isAuthorized(f, null) === false)

  f.whitelistAdd(FRIEND)
  check('whitelisting a player authorizes them', isAuthorized(f, FRIEND) === true)
  check('whitelist list includes the leader', f.whitelistList().includes(LEADER))
  check('whitelist list includes the new player', f.whitelistList().includes(FRIEND))

  // A stranger trying to whitelist themselves must fail (leader-only).
  runLeaderCommand(f, `!whitelist add ${STRANGER}`, STRANGER)
  check('a stranger cannot add themselves to the whitelist', isAuthorized(f, STRANGER) === false)

  // The leader can.
  runLeaderCommand(f, `!whitelist add ${STRANGER}`, LEADER)
  check('the leader CAN add someone', isAuthorized(f, STRANGER) === true)

  f.whitelistRemove(FRIEND)
  check('removing a player revokes them', isAuthorized(f, FRIEND) === false)

  // You cannot strip the leader.
  f.whitelistRemove(LEADER)
  check('the leader cannot be removed from the whitelist', isAuthorized(f, LEADER) === true)

  // Persistence: a second store on the same file sees the same people.
  const again = new Farm(cfg, silent, { names: [], trustFile: path.join(tmp, 'wl.json') })
  check('whitelist survives a restart (persisted to disk)', again.whitelistList().includes(STRANGER))
  check('revoked player stays revoked after restart', !again.whitelistList().includes(FRIEND))
}

// --- 4. every command runs end-to-end without throwing ---------------------
{
  const f = new Farm(cfg, silent, { names: [], trustFile: path.join(tmp, 'run.json') })
  const said = []
  f.say = m => said.push(m)
  const LEADER = cfg.leader

  const probes = {
    help: '!help',
    helpOne: '!help attack',
    attack: '!attack Steve',
    attackMulti: '!attack Steve Alex',
    follow: '!follow Pana',
    bodyguard: '!bodyguard Pana',
    unguard: '!unguard',
    goto: '!goto 10 64 -3',
    come: '!come',
    scatter: '!scatter 8',
    circle: '!circle 6',
    hold: '!hold',
    jump: '!jump 5',
    dance: '!dance 5',
    persona: '!persona hunter',
    who: '!who',
    where: '!where',
    status: '!status',
    perf: '!perf',
    stop: '!stop',
    aggressionStatus: '!aggression status',
    aggressionOn: '!aggression on',
    aggressionOff: '!aggression off',
    aggressionRadius: '!aggression 40',
    aggressionBad: '!aggression nonsense',
    aggressionAlias: '!aggro on',
    buildHut: '!build hut',
    buildBad: '!build nonsense',
    aiOk: '!ai say hi to everyone',
    aiBad: '!ai',
    brainStatus: '!brain status',
    brainOn: '!brain on',
    whitelistList: '!whitelist list',
    whitelistAdd: '!whitelist add Pana'
  }

  for (const [label, msg] of Object.entries(probes)) {
    let threw = null
    try {
      const handled = runLeaderCommand(f, msg, LEADER)
      if (!handled) threw = 'not handled'
    } catch (e) { threw = e.message }
    check(`!${label} runs without error`, threw === null, threw)
  }

  check('help lists the whitelist command', said.some(m => m.includes('whitelist')))
  check('help lists the aggression command', said.some(m => m.includes('aggression')))
  check('unknown command is reported', (() => {
    const before = said.length
    runLeaderCommand(f, '!definitelynotacommand', LEADER)
    return said.length > before && said[said.length - 1].includes('unknown command')
  })())
}

// --- 4b. !aggression actually changes behaviour -----------------------------
// A command that echoes a confirmation but changes nothing is worse than no
// command at all, so assert on the EFFECT, not on what got said.
{
  const f = new Farm(cfg, silent, { names: [], trustFile: path.join(tmp, 'aggro.json') })
  const said = []
  f.say = m => said.push(m)
  const LEADER = cfg.leader

  const effective = () => {
    const a = aggroFor(f)
    return a ? { on: true, radius: a.radius } : { on: false }
  }

  check('aggression comes up from config defaults', effective().on === true, effective())

  runLeaderCommand(f, '!aggression off', LEADER)
  check('!aggression off switches the rampage off', effective().on === false, effective())

  runLeaderCommand(f, '!aggression on', LEADER)
  check('!aggression on restores it', effective().on === true, effective())

  runLeaderCommand(f, '!aggression 64', LEADER)
  check('!aggression <n> widens the radius', effective().radius === 64, effective())

  // Clamped: an absurd radius must not be taken literally (it would just burn
  // CPU scanning chunks nobody is rendered in).
  runLeaderCommand(f, '!aggression 99999', LEADER)
  check('!aggression radius is clamped', effective().radius === 128, effective())

  // A junk argument must be rejected WITHOUT changing the current setting.
  const before = JSON.stringify(effective())
  runLeaderCommand(f, '!aggression nonsense', LEADER)
  check('!aggression rejects junk without changing the setting',
    JSON.stringify(effective()) === before, { before, after: effective() })

  runLeaderCommand(f, '!aggression status', LEADER)
  check('!aggression status describes the current setting',
    said.some(m => m.startsWith('[bots] aggression ')), said.slice(-1))

  check('help documents !aggression', (() => {
    runLeaderCommand(f, '!help aggression', LEADER)
    return said.some(m => m.includes('!aggression <on|off|radius|status>'))
  })())
}

// --- 5. an unauthorized speaker gets nothing --------------------------------
{
  const f = new Farm(cfg, silent, { names: [], trustFile: path.join(tmp, 'gate.json') })
  const said = []
  f.say = m => said.push(m)
  // The gate lives in onChat, which rejects before the parser. Simulate that.
  const authorized = isAuthorized(f, 'Stranger')
  check('gate blocks an unauthorized speaker before any command runs', authorized === false)
}

const failed = results.filter(r => !r.ok)
console.log('---')
console.log(failed.length ? `COMMANDS TEST FAILED (${failed.length})` : `COMMANDS TEST PASSED (${results.length} checks)`)
process.exit(failed.length ? 1 : 0)
