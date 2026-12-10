#!/usr/bin/env node
// Remembers which draft a review read, so a resumed run can tell whether the
// owner edited the draft after that review.
//
//   node reviewed-draft.mjs record <post drafts dir> <draft file name>
//   node reviewed-draft.mjs check  <post drafts dir> <draft file name>
//
// `record` runs once a review's verdict is written (Step 11.1 item 5, and the
// length shortcut in Step 11.3 step 0), so an interrupted review never counts
// as having read the owner's edit. `check` runs on
// resume at a review that did not pass (Step 2): it prints `changed (<basis>)`
// or `unchanged (<basis>)`. The basis is `hash` when a record exists, and
// `mtime` for a review dispatched before this script existed: then the draft
// counts as edited when it is newer than review.md.
// Plain Node, no dependencies: the plugin ships no node_modules.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const STAMP = '.reviewed-draft.json'

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export function record(dir, draft) {
  const stamp = { draft, sha256: sha256(join(dir, draft)), at: new Date().toISOString() }
  writeFileSync(join(dir, STAMP), JSON.stringify(stamp, null, 2) + '\n')
  return stamp
}

function readStamp(dir) {
  try {
    const s = JSON.parse(readFileSync(join(dir, STAMP), 'utf8'))
    return typeof s?.draft === 'string' && typeof s?.sha256 === 'string' ? s : null
  } catch {
    return null
  }
}

export function check(dir, draft) {
  const stamp = readStamp(dir)
  if (stamp) {
    return { changed: stamp.draft !== draft || stamp.sha256 !== sha256(join(dir, draft)), basis: 'hash' }
  }
  const review = join(dir, 'review.md')
  if (!existsSync(review)) return { changed: true, basis: 'mtime' }
  return { changed: statSync(join(dir, draft)).mtimeMs > statSync(review).mtimeMs, basis: 'mtime' }
}

function main(argv) {
  const [cmd, dir, draft] = argv
  if (!['record', 'check'].includes(cmd) || !dir || !draft) {
    process.stderr.write('usage: reviewed-draft.mjs record|check <post drafts dir> <draft file name>\n')
    return 2
  }
  if (!existsSync(join(dir, draft))) {
    process.stderr.write(`no draft at ${join(dir, draft)}\n`)
    return 2
  }
  if (cmd === 'record') {
    record(dir, draft)
    process.stdout.write(`recorded ${draft}\n`)
    return 0
  }
  const r = check(dir, draft)
  process.stdout.write(`${r.changed ? 'changed' : 'unchanged'} (${r.basis})\n`)
  return 0
}

// Compared as real paths: the plugin folder may be reached through a symlink,
// and then argv[1] and this module's URL name the same file differently.
function isMain() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2))
