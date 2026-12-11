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

test('corrections are saved from every verdict before it is moved aside or acted on', () => {
  const s = read('skills/blog-post-workflow/SKILL.md')
  const step = s.slice(s.indexOf('#### Step 11.2, Route on verdict'), s.indexOf('#### Step 11.3'))
  const save = step.indexOf('First **save profile corrections**')
  assert.ok(save >= 0, 'Step 11.2 saves corrections')
  assert.ok(save < step.indexOf('Routing:'))
  assert.match(step, /older template may have none; treat that as `None`/)
  assert.match(step, /same profile file, the same wrong statement and the same correction is already there/)
  assert.match(step, /says "<what it says>"; true: <what is true>/)
  // Step 11.1 item 4 saves before the mv
  const item4 = s.split('\n').find((l) => l.startsWith('4. If `review.md` exists, it is an earlier verdict'))
  assert.ok(item4.indexOf('**save profile corrections**') >= 0)
  assert.ok(item4.indexOf('**save profile corrections**') < item4.indexOf('mv {drafts_dir}'))
  // every resume row that routes on an existing verdict saves first
  const rows = s.split('\n').filter((l) => /^\| `review` \| — \| `review\.md` verdict = /.test(l))
  assert.equal(rows.length, 4)
  for (const r of rows) assert.match(r, /\| Save profile corrections \(Step 11\.2\), then Step/)
})

test('only corrections still wrong in the profile are shown, at their current line', () => {
  const s = read('skills/blog-post-workflow/SKILL.md')
  const step = s.slice(s.indexOf('**Outstanding profile corrections.**'))
  assert.match(step.split('\n')[0], /re-read each profile file first and judge each correction on its own/)
  assert.match(step.split('\n')[0], /a changed sentence is not by itself a fix/)
  assert.doesNotMatch(step.split('\n')[0], /A wrong statement no longer in the file was fixed/)
  assert.match(step.split('\n')[0], /mark its Notes line `\(fixed\)` and leave it out/)
  assert.match(step.split('\n')[0], /<what is true> \(evidence: <evidence>\)/)
  assert.match(read('adapters/publish/astro-git-pr.md'), /line <N>: <what is true> \(evidence: <evidence>\)>/)
  assert.match(read('skills/blog-post-workflow/SKILL.md'), /resolved template has no §8b .*append the §8b section .*never edit the blog's template/)
})

test('a later review treats corrections from earlier reviews as wrong', () => {
  const r = read('skills/review-blog-post/SKILL.md')
  const step2 = r.slice(r.indexOf('### Step 2, Read everything'), r.indexOf('### Step 3'))
  assert.match(step2, /`Profile corrections:` list in `\{drafts_dir\}\/<slug>\/checklist\.md` Notes/)
  assert.match(step2, /unless newer evidence that does not come from that profile line or a copy of it shows the claim is now true/)
  assert.match(r, /the checklist's `Profile corrections:` list holds, or a `facts\.md` row that copies one, never supports a replacement/)
})

test('the escalation park, the escalation message and the PR body carry the corrections', () => {
  const s = read('skills/blog-post-workflow/SKILL.md')
  const row = s.split('\n').find((l) => l.includes('Park `review_escalation`'))
  assert.match(row, /Also fix <profile file> line <N>: <what is true>\./)
  assert.ok(row.indexOf('Also fix') < row.indexOf('then Resume: the edited draft gets one more review'))
  assert.match(read('personas/editor.md'), /Also fix in your blog profile \(later posts read it\):/)
  assert.match(read('adapters/publish/astro-git-pr.md'), /\*\*Fix in your blog profile:\*\*/)
  assert.match(row, /outstanding profile correction/)
})

test('a reject, interactive or parked, also shows the corrections', () => {
  const s = read('skills/blog-post-workflow/SKILL.md')
  assert.match(s, /- \*\*`reject`\*\* → stop the loop; present the reject reason and the outstanding profile corrections/)
  const row = s.split('\n').find((l) => l.includes('Park `review_escalation`'))
  assert.match(row, /reviewer `reject`/)
  assert.match(read('personas/editor.md'), /reach the owner even if the post is abandoned/)
})

test('the action items list the corrections apart from the publish steps', () => {
  assert.match(read('templates/action-items.md'), /^## 8b\. Blog profile corrections \(for later posts, not needed to publish this one\)$/m)
  assert.match(read('skills/blog-post-workflow/SKILL.md'), /\*\*§8b Blog profile corrections:\*\* the outstanding profile corrections/)
})

test('a blog template without §11 still gets it, and disputed sources support nothing', () => {
  const r = read('skills/review-blog-post/SKILL.md')
  assert.match(r, /resolved template has no §11 .*append the §11 section .*never edit the blog's template/)
  assert.match(r, /A source the review has evidence against is no source/)
  assert.match(r, /`needs_verification` or listed under Rejected/)
  assert.match(r, /treat the feature as available or imminent, not missing/)
})
