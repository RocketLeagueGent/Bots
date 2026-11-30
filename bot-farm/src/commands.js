'use strict'

// ---------------------------------------------------------------------------
// Leader command table.
//
// Commands are DATA, not a hand-written switch. Three things fall out of that:
//
//   1. `!help` is GENERATED from the table, so it can never drift out of date.
//   2. `validateCtx(ctx)` auto-derives every `ctx.X` each command touches (by
//      running it against a recording proxy) and reports the ones missing from
//      the real ctx. Call it for BOTH Farm and Coordinator in a test and a
//      command that calls a method nobody implemented fails LOUDLY instead of
//      throwing `ctx.foo is not a function` in-game. That is the bug that made
//      previously "added" commands silently not work.
//   3. Adding a command is one table entry.
//
// ctx methods (implemented by both manager.Farm and coordinator.Coordinator):
//   config, say(msg), attack(...p), follow(...p), bodyguard(...p), unguard(...p),
//   goto(x,y,z), stop(), come(), scatter(), circle(r), hold(), jump(), dance(),
//   build(structure), persona(type), who(), where(), onlineCount(), perf(),
//   ai(prompt, who), brainToggle(on), brainInfo(),
//   currentOrderLabel(), whitelistAdd(n), whitelistRemove(n), whitelistList(),
//   isLeader(name)
// ---------------------------------------------------------------------------

const { STRUCTURE_NAMES } = require('./build')

const PERSONAS = ['guard', 'wanderer', 'scout', 'hunter']

const COMMANDS = [
  {
    name: 'help',
    aliases: ['?'],
    usage: '!help [command]',
    desc: 'list every command, or detail one',
    run (ctx, args) {
      if (args[0]) {
        const cmd = findCommand(args[0])
        if (!cmd) { ctx.say(`[bots] unknown command "${args[0]}" — try !help`); return }
        ctx.say(`[bots] ${cmd.usage} — ${cmd.desc}`)
        return
      }
      ctx.say(`[bots] commands: ${COMMANDS.map(c => c.name).join(', ')}`)
      ctx.say('[bots] !help <command> for details. Several commands take many players.')
    }
  },
  {
    name: 'attack',
    usage: '!attack <player> [player...]',
    desc: 'swarm and hit the named player(s); each bot takes the nearest',
    run (ctx, args) {
      if (!args.length) { ctx.say('[bots] usage: !attack <player> [player...]'); return }
      ctx.say(`[bots] attacking ${args.join(', ')} (${ctx.attack(...args)} bots)`)
    }
  },
  {
    name: 'follow',
    aliases: ['comeon'],
    usage: '!follow <player> [player...]',
    desc: 'tail the named player(s); the swarm splits across them',
    run (ctx, args) {
      if (!args.length) { ctx.say('[bots] usage: !follow <player> [player...]'); return }
      ctx.say(`[bots] following ${args.join(', ')} (${ctx.follow(...args)} bots)`)
    }
  },
  {
    name: 'bodyguard',
    aliases: ['guard', 'protect'],
    usage: '!bodyguard <player> [player...]',
    desc: 'orbit and defend the named player(s); retaliate against their attacker',
    run (ctx, args) {
      if (!args.length) { ctx.say('[bots] usage: !bodyguard <player> [player...]'); return }
      ctx.say(`[bots] bodyguarding ${args.join(', ')} (${ctx.bodyguard(...args)} bots)`)
    }
  },
  {
    name: 'unguard',
    aliases: ['unbodyguard', 'unprotect'],
    usage: '!unguard [player...]',
    desc: 'drop protection (all players if none named)',
    run (ctx, args) {
      ctx.say(`[bots] stopped guarding ${args.length ? args.join(', ') : 'everyone'} (${ctx.unguard(...args)} bots)`)
    }
  },
  {
    name: 'goto',
    usage: '!goto <x> <y> <z>',
    desc: 'walk every bot to a point',
    run (ctx, args) {
      const [x, y, z] = args.map(Number)
      if ([x, y, z].some(v => !Number.isFinite(v))) { ctx.say('[bots] usage: !goto <x> <y> <z>'); return }
      ctx.goto(x, y, z)
      ctx.say(`[bots] moving to ${x} ${y} ${z}`)
    }
  },
  {
    name: 'come',
    usage: '!come',
    desc: 'all bots converge on whoever issued the command',
    run (ctx) { ctx.say(`[bots] coming to you (${ctx.come()} bots)`) }
  },
  {
    name: 'scatter',
    usage: '!scatter [distance]',
    desc: 'run outward from the leader and spread out',
    run (ctx, args) {
      const d = Number(args[0])
      ctx.say(`[bots] scattering (${ctx.scatter(Number.isFinite(d) ? d : undefined)} bots)`)
    }
  },
  {
    name: 'circle',
    usage: '!circle [radius]',
    desc: 'form a ring around the leader',
    run (ctx, args) {
      const r = Number(args[0])
      ctx.say(`[bots] forming a circle (${ctx.circle(Number.isFinite(r) ? r : undefined)} bots)`)
    }
  },
  {
    name: 'hold',
    usage: '!hold',
    desc: 'freeze in place where you are',
    run (ctx) { ctx.say(`[bots] holding position (${ctx.hold()} bots)`) }
  },
  {
    name: 'jump',
    usage: '!jump [seconds]',
    desc: 'hop on the spot',
    run (ctx, args) {
      const s = Number(args[0])
      ctx.say(`[bots] jumping (${ctx.jump(Number.isFinite(s) ? s : undefined)} bots)`)
    }
  },
  {
    name: 'dance',
    usage: '!dance [seconds]',
    desc: 'spin and shuffle in place',
    run (ctx, args) {
      const s = Number(args[0])
      ctx.say(`[bots] dancing (${ctx.dance(Number.isFinite(s) ? s : undefined)} bots)`)
    }
  },
  {
    name: 'build',
    usage: `!build <${STRUCTURE_NAMES.join('|')}>`,
    desc: 'gather materials and build the named structure at your feet (bots dig their own blocks)',
    run (ctx, args) {
      const name = (args[0] || '').toLowerCase()
      if (!STRUCTURE_NAMES.includes(name)) {
        ctx.say(`[bots] usage: !build <${STRUCTURE_NAMES.join('|')}>`)
        return
      }
      const res = ctx.build(name)
      if (res && res.ok === false) { ctx.say(`[bots] build failed: ${res.error}`); return }
      ctx.say(`[bots] building ${name} (${res} bots)`)
    }
  },
  {
    name: 'persona',
    usage: `!persona <${PERSONAS.join('|')}>`,
    desc: 'set the personality every bot uses when idle',
    run (ctx, args) {
      const type = (args[0] || '').toLowerCase()
      if (!PERSONAS.includes(type)) { ctx.say(`[bots] usage: !persona <${PERSONAS.join('|')}>`); return }
      ctx.say(`[bots] personas set to ${type} (${ctx.persona(type)} bots)`)
    }
  },
  {
    name: 'aggression',
    aliases: ['aggro', 'rampage'],
    usage: '!aggression <on|off|radius|status>',
    desc: 'idle rampage: bots sprint around and attack the nearest valid target (own bots included); leader/whitelisted/protected are never hit',
    run (ctx, args) {
      const sub = (args[0] || 'status').toLowerCase()
      if (sub === 'status') { ctx.say(`[bots] aggression ${ctx.aggression('status')}`); return }
      if (sub === 'on' || sub === 'off') { ctx.say(`[bots] aggression ${sub} — ${ctx.aggression(sub)} bots`); return }
      const r = Number(sub)
      if (!Number.isFinite(r) || r <= 0) { ctx.say('[bots] usage: !aggression <on|off|radius|status>'); return }
      ctx.say(`[bots] aggression on, radius ${r} — ${ctx.aggression('on', r)} bots`)
    }
  },
  {
    name: 'who',
    usage: '!who',
    desc: 'list the bots that are online',
    run (ctx) {
      const names = ctx.who() || []
      ctx.say(`[bots] ${names.length} online: ${names.slice(0, 20).join(', ')}${names.length > 20 ? ', ...' : ''}`)
    }
  },
  {
    name: 'where',
    usage: '!where',
    desc: 'summarise where the swarm is clustered',
    run (ctx) { ctx.say(`[bots] ${ctx.where()}`) }
  },
  {
    name: 'status',
    usage: '!status',
    desc: 'online count and the running order',
    run (ctx) {
      ctx.say(`[bots] ${ctx.onlineCount()}/${ctx.config.botCount} online, order: ${ctx.currentOrderLabel()}`)
    }
  },
  {
    name: 'perf',
    usage: '!perf',
    desc: 'engine-room snapshot: tick cost, A* pressure, memory, joins/kicks',
    run (ctx) {
      // perf() returns an object; only the fields shared by the Farm and the
      // Coordinator are used so the same line reads sensibly on both.
      const p = ctx.perf() || {}
      const parts = [
        `tick ${p.tickAvgMs}ms`,
        `online ${p.online}/${p.wanted}`,
        `heap ${p.heapMB}MB rss ${p.rssMB}MB`,
        `joins ${p.joins} kicks ${p.kicks}`
      ]
      if (p.pathfindBudget !== undefined) parts.push(`A* ${p.pathfindsThisSec}/${p.pathfindBudget}/s`)
      if (p.workers !== undefined) parts.push(`workers ${p.workers}/${p.workersWanted}`)
      ctx.say(`[bots] ${parts.join(' | ')}`)
    }
  },
  {
    name: 'ai',
    usage: '!ai <what the bot should say>',
    desc: 'make one bot say an AI-written line in chat',
    run (ctx, args, who) {
      const prompt = args.join(' ').trim()
      if (!prompt) { ctx.say('[bots] usage: !ai <what the bot should say>'); return }
      const r = ctx.ai(prompt, who)
      if (r && r.ok === false) ctx.say(`[bots] ${r.error}`)
    }
  },
  {
    name: 'brain',
    aliases: ['aibrain'],
    usage: '!brain <status|on|off>',
    desc: 'the AI hive-brain behind bot chat and battle calls',
    run (ctx, args) {
      const sub = (args[0] || 'status').toLowerCase()
      if (sub === 'on' || sub === 'off') {
        const r = ctx.brainToggle(sub === 'on')
        if (r && r.ok === false) ctx.say(`[bots] ${r.error}`)
        else ctx.say(`[bots] brain ${sub}`)
        return
      }
      const b = ctx.brainInfo() || {}
      const parts = [
        `brain ${b.enabled ? 'on' : 'off'}`,
        `answered ${b.answered || 0} failed ${b.failed || 0} queue ${b.queue || 0}`
      ]
      if (b.shards !== undefined) parts.push(`${b.shards} shard(s)`)
      if (b.cooling) parts.push('COOLING (api failing)')
      if (b.lastError) parts.push(`last error: ${b.lastError}`)
      ctx.say(`[bots] ${parts.join(' | ')}`)
    }
  },
  {
    name: 'whitelist',
    aliases: ['trust', 'allow'],
    usage: '!whitelist <add|remove|list> [player]',
    desc: 'let other players use these commands (leader only)',
    run (ctx, args, who) {
      const sub = (args[0] || 'list').toLowerCase()
      if (sub === 'list' || sub === 'ls') {
        const names = ctx.whitelistList() || []
        ctx.say(`[bots] can issue commands: ${names.join(', ') || '(nobody yet)'}`)
        return
      }
      const target = args[1]
      if (!target) { ctx.say(`[bots] usage: !whitelist <add|remove|list> [player]`); return }
      if (!ctx.isLeader(who)) { ctx.say('[bots] only the leader can change the whitelist'); return }
      if (sub === 'add' || sub === 'allow') {
        ctx.whitelistAdd(target)
        ctx.say(`[bots] ${target} can now use commands`)
      } else if (sub === 'remove' || sub === 'deny' || sub === 'revoke') {
        ctx.whitelistRemove(target)
        ctx.say(`[bots] ${target} can no longer use commands`)
      } else {
        ctx.say('[bots] usage: !whitelist <add|remove|list> [player]')
      }
    }
  },
  {
    name: 'stop',
    usage: '!stop',
    desc: 'cancel the running order; bots go back to idle AI',
    run (ctx) {
      ctx.stop()
      ctx.say(`[bots] stopped (${ctx.onlineCount()} bots idle)`)
    }
  }
]

function findCommand (name) {
  const n = String(name || '').toLowerCase()
  return COMMANDS.find(c => c.name === n || (c.aliases || []).includes(n)) || null
}

// ---------------------------------------------------------------------------
// ctx contract checking.
//
// Runs each command against a recording proxy to discover exactly which ctx
// members it touches, then reports any that the real ctx doesn't provide.
// Returns [] when the ctx fully implements the command set.
// ---------------------------------------------------------------------------

function ctxMembersUsedBy (cmd) {
  const seen = new Set()
  const recorder = new Proxy({}, {
    get (obj, prop) {
      if (typeof prop !== 'string') return undefined
      if (prop === 'config') return { chatCommandPrefix: '!', botCount: 1, leader: 'Leader' }
      seen.add(prop)
      // Return a TRUTHY function so conditional branches (e.g. the whitelist
      // command's `if (!ctx.isLeader(who)) return` guard) don't short-circuit
      // before the ctx members behind them get exercised.
      return (...a) => { seen.add(prop); return 1 }
    },
    set (obj, prop, val) { obj[prop] = val; return true }
  })
  // Satisfy the two args commands read without calling ctx.
  const who = 'Leader'
  // Sample args per command so both branches (with/without args) get exercised.
  const argSets = cmd.name === 'help' ? [[], ['status']]
    // Whitelist has FOUR distinct branches; sample each so its members are all
    // discovered (missing 'remove' meant whitelistRemove was never required).
    : cmd.name === 'whitelist' ? [['list'], ['add', 'Somebody'], ['remove', 'Somebody'], []]
      // Four distinct branches (status/on/off/radius); sample each so a ctx
      // missing aggression() in any of them fails loudly in the contract test.
      : cmd.name === 'aggression' ? [['status'], ['on'], ['off'], ['40'], []]
      : cmd.name === 'goto' ? [['1', '2', '3'], []]
        // Valid structure -> ctx.build; invalid -> usage branch. Both must be
        // sampled or a ctx missing build() would pass the contract test.
        : cmd.name === 'build' ? [['hut'], ['nonsense']]
        : cmd.name === 'persona' ? [['guard'], []]
          : cmd.name === 'where' || cmd.name === 'come' || cmd.name === 'hold' ||
            cmd.name === 'stop' || cmd.name === 'who' || cmd.name === 'status'
            ? [[]]
            : [['SomePlayer'], []]
  for (const args of argSets) {
    try { cmd.run(recorder, args, who) } catch (_) { /* branch threw: ignore, we only want member names */ }
  }
  return [...seen]
}

// Members the AUTHORIZATION GATE needs (isAuthorized), independent of the
// command table. A ctx missing these would silently reject every speaker, so
// they must be checked too — no command references them, hence a separate list.
const GATE_MEMBERS = ['isLeader', 'isTrusted']

// Every ctx member ANY command needs, deduped across the table, plus the gate.
function requiredCtxMembers () {
  const all = new Set()
  for (const cmd of COMMANDS) for (const m of ctxMembersUsedBy(cmd)) all.add(m)
  all.delete('config') // a plain property, not a method
  for (const m of GATE_MEMBERS) all.add(m)
  return [...all].sort()
}

// Returns a list of "command -> ctx.member" problems. Empty == fully wired.
function validateCtx (ctx) {
  const problems = []
  for (const m of GATE_MEMBERS) {
    if (typeof ctx[m] !== 'function') problems.push(`gate -> ctx.${m}`)
  }
  for (const cmd of COMMANDS) {
    for (const m of ctxMembersUsedBy(cmd)) {
      if (m === 'config') continue
      if (typeof ctx[m] !== 'function') problems.push(`${cmd.name} -> ctx.${m}`)
    }
  }
  return problems
}

// ---------------------------------------------------------------------------
// Gate + dispatcher.
//
// `username` is the player who CHATTED (not the configured leader). Anyone on
// the whitelist may run ordinary commands; whitelist changes are leader-only
// (checked inside the whitelist command itself, using isLeader).
// ---------------------------------------------------------------------------

function isAuthorized (ctx, username) {
  if (!username) return false
  if (ctx.isLeader && ctx.isLeader(username)) return true
  if (typeof ctx.isTrusted === 'function') return Boolean(ctx.isTrusted(username))
  return false
}

// Returns true when the message was recognised as a command (so the caller can
// avoid double-handling it). `username` identifies the speaker.
function runLeaderCommand (ctx, message, username) {
  const prefix = (ctx.config && ctx.config.chatCommandPrefix) || '!'
  if (typeof message !== 'string' || !message.startsWith(prefix)) return false

  const parts = message.slice(prefix.length).trim().split(/[\s,]+/).filter(Boolean)
  const cmd = findCommand(parts[0])
  if (!cmd) {
    // Unknown "!foo": only complain to a caller who is actually allowed to
    // drive the farm, so random players can't make bots spam chat.
    if (username && isAuthorized(ctx, username)) ctx.say(`[bots] unknown command "${parts[0]}" — try !help`)
    return Boolean(cmd)
  }
  cmd.run(ctx, parts.slice(1), username)
  return true
}

module.exports = {
  COMMANDS,
  PERSONAS,
  findCommand,
  runLeaderCommand,
  isAuthorized,
  validateCtx,
  requiredCtxMembers,
  ctxMembersUsedBy
}
