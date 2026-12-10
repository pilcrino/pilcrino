import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { record, check, STAMP } from './reviewed-draft.mjs'

const SCRIPT = fileURLToPath(new URL('./reviewed-draft.mjs', import.meta.url))
let dir

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewed-draft-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function put(name, text, secondsAgo) {
  const f = join(dir, name)
  writeFileSync(f, text)
  if (secondsAgo !== undefined) {
    const t = new Date(Date.now() - secondsAgo * 1000)
    utimesSync(f, t, t)
  }
}
function cli(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' })
  return { status: r.status, out: r.stdout, err: r.stderr }
}

test('record writes the draft name and its hash next to the drafts', () => {
  put('draft-v3.md', 'body')
  record(dir, 'draft-v3.md')
  const s = JSON.parse(readFileSync(join(dir, STAMP), 'utf8'))
  assert.equal(s.draft, 'draft-v3.md')
  assert.match(s.sha256, /^[0-9a-f]{64}$/)
})

test('unchanged when the draft still has the recorded hash, even if its time moved', () => {
  put('draft-v3.md', 'body', 600)
  record(dir, 'draft-v3.md')
  put('review.md', 'verdict', 300)
  put('draft-v3.md', 'body', 0)
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: false, basis: 'hash' })
})

test('changed when the owner edited the draft after its review', () => {
  put('draft-v3.md', 'body')
  record(dir, 'draft-v3.md')
  put('draft-v3.md', 'body, fixed')
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'hash' })
})

test('changed when the recorded review was of another draft', () => {
  put('draft-v2.md', 'old')
  record(dir, 'draft-v2.md')
  put('draft-v3.md', 'new')
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'hash' })
})

test('a review recorded before this script existed falls back to file times', () => {
  put('draft-v3.md', 'body', 600)
  put('review.md', 'verdict', 300)
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: false, basis: 'mtime' })
  put('draft-v3.md', 'body, fixed', 0)
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: true, basis: 'mtime' })
})

test('a stamp that does not parse is treated as missing, not as a change', () => {
  put('draft-v3.md', 'body', 600)
  put('review.md', 'verdict', 300)
  put(STAMP, '{not json')
  assert.deepEqual(check(dir, 'draft-v3.md'), { changed: false, basis: 'mtime' })
})

test('the CLI prints changed or unchanged and exits 0; bad usage exits 2', () => {
  put('draft-v3.md', 'body')
  assert.equal(cli(['record', dir, 'draft-v3.md']).status, 0)
  let r = cli(['check', dir, 'draft-v3.md'])
  assert.equal(r.status, 0)
  assert.equal(r.out.trim(), 'unchanged (hash)')
  put('draft-v3.md', 'body, fixed')
  r = cli(['check', dir, 'draft-v3.md'])
  assert.equal(r.out.trim(), 'changed (hash)')
  assert.equal(cli(['check', dir]).status, 2)
  assert.equal(cli(['check', dir, 'missing.md']).status, 2)
  assert.equal(cli(['nope', dir, 'draft-v3.md']).status, 2)
  assert.ok(existsSync(join(dir, STAMP)))
})
