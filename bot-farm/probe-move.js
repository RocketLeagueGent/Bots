// Diagnostic: does ONE bot move to a goto target? Isolates swarm-crowding
// from a logic bug. Logs the raw pathfinder path_update status.
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals: Goals } = require('mineflayer-pathfinder')
const config = require('./config.json')

const bot = mineflayer.createBot({
  host: config.host,
  port: config.port,
  username: 'probeWalker',
  auth: 'offline',
  version: config.version,
  viewDistance: 4,
  hideErrors: true
})
bot.loadPlugin(pathfinder)

bot.once('spawn', () => {
  // AuthMe kicks any player who doesn't /login within its window.
  const pw = 'probePass123'
  setTimeout(() => { try { bot.chat(`/register ${pw} ${pw}`) } catch (_) {} }, 3000)
  setTimeout(() => { try { bot.chat(`/login ${pw}`) } catch (_) {} }, 6000)

  const mov = new Movements(bot)
  mov.canDig = false
  mov.allowSprinting = true
  mov.allowParkour = true
  mov.allowEntityDetection = true
  bot.pathfinder.setMovements(mov)
  bot.pathfinder.thinkTimeout = 1500
  bot.pathfinder.tickTimeout = 5
  bot.pathfinder.searchRadius = 32

  const start = bot.entity.position.clone()
  console.log(`spawned at ${start.x.toFixed(1)},${start.y.toFixed(1)},${start.z.toFixed(1)}`)

  bot.pathfinder.on('path_update', r => {
    console.log(`path_update status=${r.status} pathLen=${r.path.length}`)
  })
  bot.pathfinder.on('goal_reached', () => console.log('GOAL REACHED'))

  const target = { x: start.x + 20, y: start.y, z: start.z }
  console.log(`goto ${target.x.toFixed(0)},${target.y.toFixed(0)},${target.z.toFixed(0)}`)
  setTimeout(() => bot.pathfinder.setGoal(new Goals.GoalNear(target.x, target.y, target.z, 1), false), 9000)

  let n = 0
  const iv = setInterval(() => {
    n++
    const p = bot.entity.position
    const d = Math.hypot(p.x - target.x, p.z - target.z)
    console.log(`t+${n * 3}s pos=${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} dist=${d.toFixed(1)} moving=${bot.pathfinder.isMoving()}`)
    if (d <= 2 || n >= 6) {
      clearInterval(iv)
      console.log(d <= 2 ? 'PROBE: BOT REACHED TARGET' : 'PROBE: BOT DID NOT MOVE')
      bot.quit()
      setTimeout(() => process.exit(0), 500)
    }
  }, 3000)
})

bot.on('kicked', r => console.log('kicked:', typeof r === 'string' ? r : JSON.stringify(r)))
bot.on('error', e => console.log('error:', e.message))
