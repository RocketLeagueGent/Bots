'use strict'

// ---------------------------------------------------------------------------
// Building: structure library, planning, and the gather/place primitives.
//
// Bots spawn with empty inventories on a survival server, so building means
// two interleaved loops:
//   GATHER — dig a fast hand-breakable material block near the bot and walk
//            over the dropped item to pick it up;
//   PLACE  — stand beside the next planned cell and click a supporting face.
//
// What lives here is the pure/queryable half:
//   * the structure library (relative cell lists),
//   * planStructure()  — a greedy topological order that guarantees every
//     cell has a support (the ground, or a cell placed earlier) when its
//     turn comes, preferring lower layers and roofs that grow inward,
//   * assignPlan()     — round-robin slices of the plan per bot,
//   * standFor()       — where a bot stands to place a given cell,
//   * findSupports()   — which solid neighbours it may click,
//   * findSource()/countMaterials() — the gather side.
// The per-bot state machine that drives these lives in behavior.js (doBuild).
//
// Digging here is EXPLICIT: only hand-picked material blocks are ever dug,
// chosen one at a time by findSource(). config.allowDigging (which gates the
// PATHFINDER's destructive tunneling) stays false — bots never break a block
// on the way somewhere, only these, only when building.
// ---------------------------------------------------------------------------

const { Vec3 } = require('vec3')

// Materials we are willing to dig by hand (all break in about a second
// without tools) and to use as generic building blocks.
const ACCEPTED = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
  'sand', 'red_sand', 'gravel', 'sandstone'
])

// ---------------------------------------------------------------------------
// Structure library. Cells are [dx, dy, dz] relative to the order origin,
// which is the COMMANDER'S FEET: dy 0 occupies the air block at foot level
// (it rests on the ground), dy 1 sits on top of it, and so on. The ground
// itself is never part of a plan — the world already has it.
// ---------------------------------------------------------------------------

function platformCells () {
  const out = []
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) out.push([dx, 0, dz])
  return out
}

function wallCells () {
  const out = []
  for (let dx = -3; dx <= 3; dx++) for (let dy = 0; dy <= 2; dy++) out.push([dx, dy, 0])
  return out
}

function poleCells () {
  const out = []
  for (let dy = 0; dy <= 4; dy++) out.push([0, dy, 0])
  return out
}

function hutCells () {
  const out = []
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) {
      const edge = Math.abs(dx) === 2 || Math.abs(dz) === 2
      if (edge) {
        for (let dy = 0; dy <= 2; dy++) {
          if (dx === 0 && dz === -2) continue // doorway: a walkable 1x3 gap
          out.push([dx, dy, dz])
        }
      }
      out.push([dx, 3, dz]) // flat roof over everything at dy 3
    }
  }
  return out
}

function towerCells () {
  const out = []
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      const edge = Math.abs(dx) === 1 || Math.abs(dz) === 1
      if (edge) {
        for (let dy = 0; dy <= 3; dy++) {
          if (dx === 0 && dz === -1) continue // doorway
          out.push([dx, dy, dz])
        }
      }
      out.push([dx, 4, dz])
    }
  }
  return out
}

const STRUCTURES = {
  platform: { desc: '5x5 floor pad', cells: platformCells() },
  wall: { desc: '7 wide x 3 high wall', cells: wallCells() },
  pole: { desc: '5 block flag pole', cells: poleCells() },
  hut: { desc: '5x5 hut with doorway + roof', cells: hutCells() },
  tower: { desc: '3x3 hollow tower + roof', cells: towerCells() }
}

const STRUCTURE_NAMES = Object.keys(STRUCTURES)

function structureByName (name) {
  if (typeof name !== 'string') return null
  return STRUCTURES[name.toLowerCase()] || null
}

// ---------------------------------------------------------------------------
// planStructure(): order the cells so that every cell has a support the
// moment its turn arrives. Preference is lowest layer first, and within a
// layer the outer ring before the inner one (roofs grow inward from the
// walls that carry them) — but a cell is only EMITTED once the ground below
// the origin or an already-emitted neighbour is there to click. A full pass
// that takes nothing means the design genuinely cannot stand up.
// ---------------------------------------------------------------------------

function planStructure (name, origin) {
  const def = structureByName(name)
  if (!def) return { ok: false, error: `unknown structure — try ${STRUCTURE_NAMES.join(', ')}` }
  if (!origin || !Number.isFinite(origin.x) || !Number.isFinite(origin.y) || !Number.isFinite(origin.z)) {
    return { ok: false, error: 'build origin required' }
  }
  const ox = Math.floor(origin.x)
  const oy = Math.floor(origin.y)
  const oz = Math.floor(origin.z)

  const ring = c => Math.max(Math.abs(c[0]), Math.abs(c[2]))
  const pref = def.cells.slice().sort((a, b) => (a[1] - b[1]) || (ring(b) - ring(a)))

  const placed = new Set()
  const key = (x, y, z) => x + ',' + y + ',' + z
  const solidAt = (x, y, z) => y < oy || placed.has(key(x, y, z)) // flat ground below the origin
  const supported = (x, y, z) =>
    solidAt(x, y - 1, z) || solidAt(x, y + 1, z) ||
    solidAt(x + 1, y, z) || solidAt(x - 1, y, z) ||
    solidAt(x, y, z + 1) || solidAt(x, y, z - 1)

  const left = pref.slice()
  const plan = []
  while (left.length) {
    let took = 0
    for (let i = 0; i < left.length;) {
      const c = left[i]
      const x = ox + c[0]
      const y = oy + c[1]
      const z = oz + c[2]
      if (supported(x, y, z)) {
        left.splice(i, 1)
        placed.add(key(x, y, z))
        plan.push({ i: plan.length, x, y, z, dx: c[0], dy: c[1], dz: c[2] })
        took++
      } else i++
    }
    if (!took) {
      return { ok: false, error: `${name} has an unsupported block at layer ${left[0][1]}` }
    }
  }
  return { ok: true, plan, origin: { x: ox, y: oy, z: oz } }
}

// ---------------------------------------------------------------------------
// assignPlan(): split the ordered plan round-robin across the bots that are
// actually online. Every bot keeps the plan's relative order, so each works
// bottom-up; a cell whose support belongs to a slower bot simply fails to
// place and is retried on a later tick until the support exists.
// ---------------------------------------------------------------------------

function assignPlan (plan, names) {
  const assign = {}
  for (const n of names) assign[n] = []
  if (!names.length || !plan.length) return assign
  plan.forEach((_, idx) => assign[names[idx % names.length]].push(idx))
  return assign
}

// prepareOrder(): everything a `build` order needs, or a reason it can't
// happen. `names` are the bots currently online (with an entity).
function prepareOrder (structure, origin, names) {
  const pl = planStructure(structure, origin)
  if (!pl.ok) return pl
  const list = [...new Set(names || [])]
  if (!list.length) return { ok: false, error: 'no bots online' }
  const assign = assignPlan(pl.plan, list)
  const ground = []
  for (const c of pl.plan) if (c.dy === 0) ground.push(c.dx + ',' + c.dz)
  return {
    ok: true,
    blocks: pl.plan.length,
    bots: list.length,
    order: {
      mode: 'build',
      structure,
      origin: pl.origin,
      plan: pl.plan,
      assign,
      ground: [...new Set(ground)]
    }
  }
}

// ---------------------------------------------------------------------------
// standFor(): where a bot stands to place `cell`. Directly under the cell
// when that column is open at ground level (you can click a face from below
// — roofs, upper layers, doorway tops); otherwise one step OUTSIDE the
// footprint (wall cells — the column itself is the wall). Never on a
// ground-level cell that the plan is about to fill.
// ---------------------------------------------------------------------------

function standFor (cell, origin, groundCols) {
  const oy = Math.floor(origin.y)
  const col = cell.dx + ',' + cell.dz
  if (!groundCols || !groundCols.has(col)) return { x: cell.x, y: oy, z: cell.z }
  let sx = Math.sign(cell.dx)
  let sz = Math.sign(cell.dz)
  if (sx === 0 && sz === 0) sz = -1 // centre of a line: step to the side
  return { x: cell.x + sx, y: oy, z: cell.z + sz }
}

// ---------------------------------------------------------------------------
// findSupports(): solid neighbours of the target cell we can click a face
// of, best candidate first — the block below (place on top, the most
// natural), then the four sides (biased toward the side facing the bot, so
// the face we click is the one the bot is looking at), then above.
// Returns [{ block, face: {x,y,z} }] where `face` points support -> cell.
// ---------------------------------------------------------------------------

const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]

function findSupports (cell, blockAt, prefer) {
  const solid = b => Boolean(b) && b.boundingBox === 'block'
  const out = []
  const push = d => {
    let b = null
    try { b = blockAt(new Vec3(cell.x + d[0], cell.y + d[1], cell.z + d[2])) } catch (_) { b = null }
    if (solid(b)) out.push({ block: b, face: { x: -d[0], y: -d[1], z: -d[2] } })
  }
  push([0, -1, 0])
  const sides = SIDES.slice()
  if (prefer) {
    // p = direction from the cell toward the bot; the ideal support sits on
    // the OPPOSITE side (d ≈ -p) so its clicked face aims at the bot.
    const px = Math.sign(prefer.x - cell.x)
    const pz = Math.sign(prefer.z - cell.z)
    sides.sort((a, b) => {
      const da = (a[0] + px) * (a[0] + px) + (a[2] + pz) * (a[2] + pz)
      const db = (b[0] + px) * (b[0] + px) + (b[2] + pz) * (b[2] + pz)
      return da - db
    })
  }
  for (const d of sides) push(d)
  push([0, 1, 0])
  return out
}

// ---------------------------------------------------------------------------
// The gather side.
// ---------------------------------------------------------------------------

// countMaterials(): how many accepted blocks the bot is carrying.
function countMaterials (bot) {
  let n = 0
  try {
    for (const it of bot.inventory.items()) {
      if (it && ACCEPTED.has(it.name)) n += it.count || 0
    }
  } catch (_) { /* inventory not ready */ }
  return n
}

// findSource(): nearest block we're willing to dig by hand, close enough
// and fast enough (rejects anything that would take longer than 8s by
// hand, so bots never park on stone). Scans a small column around the bot.
// `exclude` is a Set of 'x,y,z' positions the job still needs — without it
// a bot would cheerfully dig the blocks it (or a teammate) just placed.
//
// The candidate ORDER depends only on `radius`, so it's computed once per
// radius and reused: the old code rebuilt ~500 tuple arrays AND re-sorted
// them on EVERY call — and gatherTick calls this per 200ms tick while a bot
// has no source (~300k array allocations/sec farm-wide during builds).
// V8's sort is stable, so the precomputed list matches the old per-call list
// element for element (same enumeration order, same tie order).
const OFFSET_LISTS = new Map()
function offsetsFor (radius) {
  let o = OFFSET_LISTS.get(radius)
  if (!o) {
    o = []
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dy = -2; dy <= 3; dy++) {
          const d2 = dx * dx + dz * dz + dy * dy
          if (d2 <= radius * radius) o.push([d2, dx, dy, dz])
        }
      }
    }
    o.sort((a, b) => a[0] - b[0])
    OFFSET_LISTS.set(radius, o)
  }
  return o
}

function findSource (bot, radius = 6, exclude = null) {
  if (!bot.entity) return null
  const p = bot.entity.position
  const bx = Math.floor(p.x)
  const by = Math.floor(p.y)
  const bz = Math.floor(p.z)
  for (const [, dx, dy, dz] of offsetsFor(radius)) {
    const x = bx + dx
    const y = by + dy
    const z = bz + dz
    if (exclude && exclude.has(x + ',' + y + ',' + z)) continue
    let b = null
    try { b = bot.blockAt(new Vec3(x, y, z)) } catch (_) { continue }
    if (!b || !ACCEPTED.has(b.name)) continue
    let t = null
    try { t = bot.digTime(b) } catch (_) { continue }
    if (!Number.isFinite(t) || t > 8000) continue
    return b
  }
  return null
}

module.exports = {
  ACCEPTED,
  STRUCTURES,
  STRUCTURE_NAMES,
  structureByName,
  planStructure,
  assignPlan,
  prepareOrder,
  standFor,
  findSupports,
  countMaterials,
  findSource
}
