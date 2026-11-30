// Static audit: find DOM ids the dashboard JS reads/writes that the HTML
// never defines. That produces "Cannot set properties of null" at runtime.
//
// The dashboard now lives in src/dashboard.js (moved out of api.js so a
// 560-line template literal stops dominating the HTTP module), so this scans
// there instead.
//
// NOTE it only sees LITERAL getElementById('...') calls. The diff-based
// renderer introduced helpers (setTxt/cell writes) that take the id as a
// parameter — those are invisible to this audit by design, so ids passed to
// them are checked by hand rather than here.
const fs = require('fs')
const path = require('path')
const src = fs.readFileSync(path.join(__dirname, 'src', 'dashboard.js'), 'utf8')

const start = src.indexOf('function dashboardHtml')
const end = src.indexOf('module.exports')
if (start < 0 || end < 0) {
  console.log('FAIL could not locate the dashboard function in src/dashboard.js')
  process.exit(1)
}
const fn = src.slice(start, end)

// Split HTML markup from the <script> block so we only look for ids the
// markup actually declares.
const scriptAt = fn.indexOf('<script>')
if (scriptAt < 0) {
  console.log('FAIL no <script> block found')
  process.exit(1)
}
const html = fn.slice(0, scriptAt)
const js = fn.slice(scriptAt)

const defined = new Set([...html.matchAll(/id="([A-Za-z0-9_-]+)"/g)].map(m => m[1]))
const refs = new Set([...js.matchAll(/getElementById\('([^']+)'\)/g)].map(m => m[1]))
// Also catch querySelector('#id ...') uses the id check above would miss.
for (const m of js.matchAll(/querySelector\('#([A-Za-z0-9_-]+)/g)) refs.add(m[1])

console.log('ids defined in HTML :', [...defined].sort().join(', '))
console.log('')
console.log('ids read by JS      :', [...refs].sort().join(', '))
console.log('')
const missing = [...refs].filter(r => !defined.has(r))
console.log('MISSING (referenced but never defined):')
console.log(missing.length ? '  ' + missing.join('\n  ') : '  (none)')

process.exit(missing.length ? 1 : 0)
