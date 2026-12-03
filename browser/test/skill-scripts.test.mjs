// The capture script plan-content carries, run on saved Google pages: the
// branch that reads `blocked` depends on exactly this behaviour, so the script
// is pinned here rather than trusted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { parseHTML } from 'linkedom'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..', '..')
const fixture = (name) => readFileSync(join(here, 'fixtures', 'serp', name), 'utf8')

/** The fenced script whose first line is the given marker comment, de-indented. */
function scriptFrom(skillPath, marker) {
  const text = readFileSync(join(root, skillPath), 'utf8')
  const at = text.indexOf(marker)
  assert.ok(at > 0, `${marker} not found in ${skillPath}`)
  const rest = text.slice(at)
  const body = rest.slice(0, rest.indexOf('\n```'))
  return body.split('\n').map((l) => l.replace(/^ {4}/, '')).join('\n')
}

function run(script, html, href) {
  const { document } = parseHTML(html)
  const u = new URL(href)
  const location = { href, hostname: u.hostname, pathname: u.pathname, search: u.search }
  return new Function('document', 'location', script)(document, location)
}

const GOOGLE_URL = 'https://www.google.com/search?q=kanban+board&hl=en&gl=us'
const SCRIPT = scriptFrom('skills/plan-content/SKILL.md', '// pilcrino-plan-content-capture-script')

test('plan-content: a Google results page gives engine google and its own shape (url, title, text, links), no topResults', () => {
  const v = run(SCRIPT, fixture('results.html'), GOOGLE_URL)
  assert.equal(v.engine, 'google')
  assert.equal(v.blocked, undefined)
  assert.equal(v.url, GOOGLE_URL)
  assert.equal(v.title, 'kanban board - Google Search')
  assert.ok(v.text.length > 0)
  assert.ok(Array.isArray(v.links) && v.links.length > 0)
  assert.equal(v.topResults, undefined)
  assert.equal(Object.hasOwn(v, 'resultCount'), false)
})

test('plan-content: a Google check page is still blocked unusual_traffic', () => {
  const v = run(SCRIPT, fixture('sorry.html'), 'https://www.google.com/sorry/index?continue=x')
  assert.equal(v.blocked, 'unusual_traffic')
})
