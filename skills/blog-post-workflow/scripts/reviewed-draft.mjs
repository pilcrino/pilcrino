#!/usr/bin/env node
// Remembers which draft text a review read, so a resumed run can tell whether
// the owner edited the draft after that review.
//
//   node reviewed-draft.mjs begin <post drafts dir> <draft file name>
//   node reviewed-draft.mjs check <post drafts dir> <draft file name>
//
// `begin` runs just before a review starts (Step 11.1 item 4, and the length
// shortcut in Step 11.3 step 0). It stores the draft's name, the hash of the
// text the review is about to read, and the start time. `check` runs on resume
// at a review stage (Step 2) and prints `changed (<basis>)` or
// `unchanged (<basis>)`:
// - `unfinished`: the review began but `review.md` is missing or older than
//   that start, so no verdict came from it; review again.
// - `hash`: a verdict came from the review that began; the draft is changed
//   when it is not the text that review read (an edit after the review, or
//   one saved while the reviewer was working).
// - `mtime`: a review from before this script existed; the draft counts as
//   edited when it is newer than review.md.
// Plain Node, no dependencies: the plugin ships no node_modules.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const STAMP = '.reviewed-draft.json'

// File times can trail the wall clock by a few milliseconds on coarse
// filesystems. A real review takes minutes, so this slack cannot mistake an
// earlier verdict for the new one.
const CLOCK_SLACK_MS = 2000

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export function begin(dir, draft) {
  const stamp = { draft, sha256: sha256(join(dir, draft)), at: new Date().toISOString() }
  writeFileSync(join(dir, STAMP), JSON.stringify(stamp, null, 2) + '\n')
  return stamp
}

function readStamp(dir) {
  try {
    const s = JSON.parse(readFileSync(join(dir, STAMP), 'utf8'))
    const ok = typeof s?.draft === 'string' && typeof s?.sha256 === 'string' && !Number.isNaN(Date.parse(s?.at))
    return ok ? s : null
  } catch {
    return null
  }
}

export function check(dir, draft) {
  const review = join(dir, 'review.md')
  const stamp = readStamp(dir)
  if (stamp) {
    if (stamp.draft !== draft) return { changed: true, basis: 'hash' }
    if (!existsSync(review) || statSync(review).mtimeMs < Date.parse(stamp.at) - CLOCK_SLACK_MS) {
      return { changed: true, basis: 'unfinished' }
    }
    return { changed: stamp.sha256 !== sha256(join(dir, draft)), basis: 'hash' }
  }
  if (!existsSync(review)) return { changed: true, basis: 'mtime' }
  return { changed: statSync(join(dir, draft)).mtimeMs > statSync(review).mtimeMs, basis: 'mtime' }
}

function main(argv) {
  const [cmd, dir, draft] = argv
  if (!['begin', 'check'].includes(cmd) || !dir || !draft) {
    process.stderr.write('usage: reviewed-draft.mjs begin|check <post drafts dir> <draft file name>\n')
    return 2
  }
  if (!existsSync(join(dir, draft))) {
    process.stderr.write(`no draft at ${join(dir, draft)}\n`)
    return 2
  }
  if (cmd === 'begin') {
    begin(dir, draft)
    process.stdout.write(`began ${draft}\n`)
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
