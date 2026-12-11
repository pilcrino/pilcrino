// Contract tests: a review's prescribed wording is checked like the draft, and
// profile lines a review finds wrong reach the owner (checklist, park, PR).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const read = (p) => readFileSync(join(root, p), 'utf8')

test('the reviewer checks every claim in wording it prescribes', () => {
  const s = read('skills/review-blog-post/SKILL.md')
  const rule = s.slice(s.indexOf('**Wording you prescribe carries only claims you checked.**'))
  assert.ok(rule.length > 0 && s.includes('**Wording you prescribe carries only claims you checked.**'))
  const para = rule.split('\n')[0]
  assert.match(para, /every part of a compound claim/)
  assert.match(para, /never widens one or adds one the review has not checked/)
  assert.match(para, /says to delete it, never to restate it/)
})

test('the review template has a profile corrections section', () => {
  const t = read('templates/review.md')
  assert.match(t, /^## 11\. Profile corrections$/m)
  assert.match(t, /\| Profile file:line \| What it says \| What is true \| Evidence \|/)
  assert.match(read('skills/review-blog-post/SKILL.md'), /\*\*§11 profile corrections\.\*\*/)
})

test('routing saves corrections to the checklist before acting on the verdict', () => {
  const s = read('skills/blog-post-workflow/SKILL.md')
  const step = s.slice(s.indexOf('#### Step 11.2, Route on verdict'), s.indexOf('#### Step 11.3'))
  const save = step.indexOf('`Profile corrections:` list in the checklist Notes')
  const route = step.indexOf('Then follow the routing rules')
  assert.ok(save > 0 && route > save, 'corrections are saved before routing')
  assert.match(step, /older template; treat that as `None`/)
})

test('the escalation park, the escalation message and the PR body carry the corrections', () => {
  const s = read('skills/blog-post-workflow/SKILL.md')
  const row = s.split('\n').find((l) => l.includes('Park `review_escalation`'))
  assert.match(row, /Also fix <profile file> line <N>: <what is true>\./)
  assert.ok(row.indexOf('Also fix') < row.indexOf('then Resume: the edited draft gets one more review'))
  assert.match(read('personas/editor.md'), /Also fix in your blog profile \(later posts read it\):/)
  assert.match(read('adapters/publish/astro-git-pr.md'), /\*\*Fix in your blog profile:\*\*/)
})
