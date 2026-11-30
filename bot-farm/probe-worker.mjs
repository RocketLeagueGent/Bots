// probe-worker.mjs — live diagnosis for the silent farm startup hang.
//
// Spawns src/worker.js in a real worker_threads.Worker exactly the way the
// coordinator does and prints EVERYTHING it emits (messages, errors, exits)
// with per-event timing, then gives up after 20s.
//
// By default the config is pointed at an unresolvable host so a healthy
// worker can never smuggle real joins onto the server while probing; pass
// "real" as argv[2] to reproduce against the actual target.
//
// Interpreting the output:
//   MSG {type:'log',msg:'[proxy] loaded N ...'}  -> Farm ctor reached ProxyPool
//   MSG {type:'ready',...}                       -> worker.js ran to the end
//   more MSGs ~0-2s after ready                  -> farm.start() executed
//   nothing at all                               -> hang INSIDE the Farm ctor
//                                                   (before worker.js line 112)
//   ERROR / EXIT                                 -> crash; stack is shown
import { Worker } from 'node:worker_threads'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const config = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^\uFEFF/, '')
)

const mode = process.argv[2] || 'deadhost'
if (mode !== 'real') config.host = 'probe.invalid' // NXDOMAIN: no real joins possible
const tag = `${config.host}-${config.port}`.replace(/[^A-Za-z0-9._-]+/g, '_')

const workerData = {
  names: ['NoraYT900', 'JimCraft900'],
  config,
  workerId: 0,
  authFile: `./passwords.${tag}.json`
}

const t0 = Date.now()
const ts = () => `+${String(Date.now() - t0).padStart(5)}ms`
let sawReady = false
let timedOut = false

const w = new Worker(path.join(ROOT, 'src', 'worker.js'), { workerData })
w.on('message', m => {
  if (m && m.type === 'ready') sawReady = true
  const s = JSON.stringify(m)
  console.log(`${ts()} MSG ${s.length > 400 ? s.slice(0, 400) + '...' : s}`)
})
w.on('error', e => console.log(`${ts()} ERROR ${e.stack || e.message}`))
w.on('exit', code => {
  console.log(`${ts()} EXIT code=${code} sawReady=${sawReady}`)
  process.exit(timedOut ? 1 : 0)
})
setTimeout(() => {
  timedOut = true
  console.log(`${ts()} TIMEOUT sawReady=${sawReady} — worker alive but stuck/finished; terminating`)
  w.terminate()
  setTimeout(() => process.exit(1), 800)
}, 20000)
