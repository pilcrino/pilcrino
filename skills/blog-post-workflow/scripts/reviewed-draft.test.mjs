import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { begin, check, STAMP } from './reviewed-draft.mjs'

const SCRIPT = fileURLToPath(new URL('./reviewed-draft.mjs', import.meta.url))
let dir

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewed-draft-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

// secondsFromNow: negative is the past. Reviews take minutes, so the tests
// place files minutes apart rather than relying on the clock between calls.
function put(name, text, secondsFromNow) {
  const f = join(dir, name)
  writeFileSync(f, text)
  if (secondsFromNow !== undefined) {
    const t = new Date(Date.now() + secondsFromNow * 1000)
    utimesSync(f, t, t)
  }
}
function cli(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}

test('begin writes the draft name, its hash and the start time next to the drafts', () => {
  put('draft-v3.md', 'body')
  begin(dir, 'draft-v3.md')
  const s = JSON.parse(readFileSync(join(dir, STAMP), 'utf8'))
  assert.equal(s.draft, 'draft-v3.md')
  assert.match(s.sha256, /^[0-9a-f]{64}$/)
  assert.ok(Math.abs(Date.parse(s.at) - Date.now()) < 5000)
})

test('unchanged when the verdict came after the review began and the draft is the text it read', () => {
  put('draft-v3.md', 'body', -600)
  begin(dir, 'draft-v3.md')
  put('review.md', 'verdict', 300)
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: false, basis: 'hash' })
})

test('changed when the owner edited the draft after its review', () => {
  put('draft-v3.md', 'body')
  begin(dir, 'draft-v3.md')
  put('review.md', 'verdict', 300)
  put('draft-v3.md', 'body, fixed', 600)
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'hash' })
})

test('changed when the owner saved an edit while the reviewer was working', () => {
  put('draft-v3.md', 'body')
  begin(dir, 'draft-v3.md')
  put('draft-v3.md', 'body, fixed', 100)
  put('review.md', 'verdict on the old text', 300)
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'hash' })
})

test('a review that began but wrote no verdict counts as unfinished, so the draft is reviewed again', () => {
  put('review.md', 'old verdict', -600)
  put('draft-v3.md', 'body')
  begin(dir, 'draft-v3.md')
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'unfinished' })
  rmSync(join(dir, 'review.md'))
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'unfinished' })
})

test('changed when the recorded review was of another draft', () => {
  put('draft-v2.md', 'old')
  begin(dir, 'draft-v2.md')
  put('review.md', 'verdict', 300)
  put('draft-v3.md', 'new')
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'hash' })
})

test('a review from before this script existed falls back to file times', () => {
  put('draft-v3.md', 'body', -600)
  put('review.md', 'verdict', -300)
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: false, basis: 'mtime' })
  put('draft-v3.md', 'body, fixed', 0)
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'mtime' })
})

test('a stamp that does not parse is treated as missing, not as a change', () => {
  put('draft-v3.md', 'body', -600)
  put('review.md', 'verdict', -300)
  put(STAMP, '{not json')
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: false, basis: 'mtime' })
})

test('the CLI prints changed or unchanged and exits 0; bad usage exits 2', () => {
  put('draft-v3.md', 'body', -600)
  assert.equal(cli(['begin', dir, 'draft-v3.md']).status, 0)
  put('review.md', 'verdict', 300)
  let r = cli(['check', dir, 'draft-v3.md'])
  assert.equal(r.status, 0)
  assert.equal(r.out.trim(), 'unchanged (hash)')
  put('draft-v3.md', 'body, fixed', 600)
  r = cli(['check', dir, 'draft-v3.md'])
  assert.equal(r.out.trim(), 'changed (hash)')
  assert.equal(cli(['check', dir]).status, 2)
  assert.equal(cli(['check', dir, 'missing.md']).status, 2)
  assert.equal(cli(['nope', dir, 'draft-v3.md']).status, 2)
  assert.ok(existsSync(join(dir, STAMP)))
})

test('the CLI works when the plugin folder is reached through a symlink', { skip: process.platform === 'win32' }, () => {
  put('draft-v3.md', 'body')
  const link = join(dir, 'plugin-link')
  symlinkSync(dirname(SCRIPT), link)
  const r = spawnSync(process.execPath, [join(link, 'reviewed-draft.mjs'), 'begin', dir, 'draft-v3.md'], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.equal(r.stdout.trim(), 'began draft-v3.md')
  assert.ok(existsSync(join(dir, STAMP)))
})

// The workflow, not this script, decides the routing. These pin the
// instructions that make a resumed run use the script; without them an edited
// draft re-parks on its old verdict.
const SKILL = readFileSync(fileURLToPath(new URL('../SKILL.md', import.meta.url)), 'utf8')
const BEGIN = /reviewed-draft\.mjs" begin \{drafts_dir\}\/<slug> draft-v<N>\.md/

test('the resume table re-reviews an unfinished review or a draft that is not the text its verdict read, before the verdict rows', () => {
  const rows = SKILL.split('\n').filter((l) => l.startsWith('| `review` |'))
  assert.ok(rows.length >= 6, 'review rows of the resume table')
  assert.match(rows[0], /`review\.md` missing, or present with no Verdict/)
  assert.match(rows[1], /reviewed-draft\.mjs" check .*`changed`/)
  assert.match(rows[1], /any verdict, `approve` included/)
  assert.match(rows[1], /Owner-edited draft/)
})

test('every review moves the earlier verdict aside and records the draft it reads before it starts', () => {
  const step111 = SKILL.slice(SKILL.indexOf('#### Step 11.1'), SKILL.indexOf('#### Step 11.2'))
  const step113 = SKILL.slice(SKILL.indexOf('#### Step 11.3'), SKILL.indexOf('### Step 12'))
  const MOVE = '`mv {drafts_dir}/<slug>/review.md {drafts_dir}/<slug>/review-earlier-v<N>-<K>.md`'
  assert.ok(step111.includes(MOVE))
  assert.ok(step111.indexOf(MOVE) < step111.search(BEGIN))
  assert.ok(step111.search(BEGIN) < step111.indexOf('spawn the reviewer subagent'))
  assert.match(step113, BEGIN)
  assert.ok(step113.search(BEGIN) < step113.indexOf('`Write` it to'))
  assert.doesNotMatch(SKILL, /reviewed-draft\.mjs" record/)
})

test('on return, a draft edited while the reviewer worked is reviewed again before any verdict is acted on', () => {
  const step111 = SKILL.slice(SKILL.indexOf('#### Step 11.1'), SKILL.indexOf('#### Step 11.2'))
  const verified = step111.indexOf('contains a Verdict')
  assert.ok(verified > 0)
  assert.ok(step111.indexOf('reviewed-draft.mjs" check', verified) > verified)
  assert.match(step111.slice(verified), /approve included/)
})

test('the length shortcut never runs at the draft-v3 ceiling, so no edit or retry starts a fourth draft', () => {
  const step111 = SKILL.slice(SKILL.indexOf('#### Step 11.1'), SKILL.indexOf('#### Step 11.2'))
  assert.match(step111, /At iteration 3 \(the ceiling\) skip this check/)
  const entry = SKILL.slice(SKILL.indexOf('**Owner-edited draft.**'), SKILL.indexOf('1. Determine current iteration'))
  assert.match(entry, /skip item 2/)
  assert.match(entry, /item 4 moves the old verdict aside/)
})
