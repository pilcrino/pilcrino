import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import zlib from 'node:zlib'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { parseArgs, describeFindings, checkLayout, settleLazyContent, DEFAULT_WIDTHS } from './layout-check.mjs'

test('parseArgs: url required, widths parsed, unknown flag refused', () => {
  assert.throws(() => parseArgs([]), /--url is required/)
  assert.deepEqual(parseArgs(['--url', 'http://x']).widths, DEFAULT_WIDTHS)
  assert.deepEqual(parseArgs(['--url', 'http://x', '--widths', '1200, 375']).widths, [1200, 375])
  assert.throws(() => parseArgs(['--url', 'http://x', '--widths', 'wide']), /positive integers/)
  assert.throws(() => parseArgs(['--url', 'http://x', '--bogus']), /unknown argument/)
  assert.equal(parseArgs(['--url', 'http://x', '--article', '.post-main']).article, '.post-main')
})

test('describeFindings: one plain line per finding', () => {
  const lines = describeFindings({ findings: [
    { width: 1440, element: 'table', text: 'Claim as found', overflow: 147 },
    { width: 390, element: 'page', text: 'the page scrolls sideways', overflow: 40 },
  ] })
  assert.deepEqual(lines, [
    'at 1440px <table> "Claim as found" extends 147px past the article',
    'at 390px the page scrolls sideways by 40px',
  ])
  assert.deepEqual(describeFindings({ findings: [
    { width: 1440, kind: 'stretched', element: 'img', text: 'The dashboard', rendered: '720x1024', natural: '1536x1024', distortion: 53 },
  ] }), ['at 1440px <img> "The dashboard" is drawn at 720x1024, a 1536x1024 image: squashed or stretched by 53%'])
})

// The browser-backed cases need Chrome and puppeteer-core (browser/node_modules,
// `node browser/bin.mjs install`). Without them they are skipped, loudly.
async function browserReady() {
  let findChrome
  try { ({ findChrome } = await import('../../../browser/src/chrome.mjs')) } catch { return 'browser packages not installed (node browser/bin.mjs install)' }
  try { findChrome() } catch { return 'Chrome not found' }
  try { createRequire(join(import.meta.dirname, '..', '..', '..', 'browser', 'package.json')).resolve('puppeteer-core') } catch { return 'puppeteer-core not installed under browser/' }
  return ''
}
const reason = await browserReady()
// node:test skips whenever the option is present, so only pass it when there is a reason.
const needsBrowser = reason ? { skip: reason } : {}

// A site like Pilcrino's: <article> spans the text column and a sidebar, the
// text column is capped at 720px, and the first table column does not wrap.
const page = (extraCss, body = '') => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Fixture post</title><style>
body{margin:0;padding:24px;font-family:sans-serif;font-size:18px}
article{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:40px} .post-main{max-width:720px}
table{width:100%;border-collapse:collapse} pre{overflow-x:auto}
@media (max-width:640px){article{display:block} table{display:block;overflow-x:auto}} ${extraCss}
</style></head><body><article><div class="post-main"><h1>Post</h1><p>Intro.</p>
<table><tr><th>Claim as found</th><th>What the source said</th><th>Outcome</th></tr>
<tr><td>"67% of ChatGPT's top 1,000 cited pages come from original research", credited to Ahrefs, repeated on three vendor pages and one newsletter without a link</td><td>The Ahrefs study reports no such category</td><td>Rejected on 2026-09-23</td></tr></table>
<pre><code>a very long code line that is allowed to scroll inside its own box because pre has overflow-x auto so it is never a finding</code></pre>
<p>Outro.</p>${body}</div><aside>Contents</aside></article></body></html>`

function fixture(dir, name, html) {
  const p = join(dir, name)
  writeFileSync(p, html)
  return pathToFileURL(p).href
}

test('a no-wrap first column bursts the text column at desktop width; the fixed page passes', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const bad = await checkLayout({ url: fixture(dir, 'bad.html', page('td:first-child{white-space:nowrap}')) })
    assert.equal(bad.ok, false)
    assert.equal(bad.article, 'article')
    assert.deepEqual(bad.findings.map((f) => [f.width, f.element]), [[1440, 'table']])
    assert.ok(bad.findings[0].overflow > 100, `overflow ${bad.findings[0].overflow}`)
    assert.match(bad.findings[0].text, /^Claim as found/)
    assert.equal(bad.title, 'Fixture post')
    assert.equal(bad.finalUrl, bad.url)
    const good = await checkLayout({ url: fixture(dir, 'good.html', page('')) })
    assert.deepEqual(good, { ok: true, url: good.url, finalUrl: good.url, title: 'Fixture post', widths: DEFAULT_WIDTHS, article: 'article', findings: [] })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a page that is not responsive scrolls sideways at phone width, reported once', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const r = await checkLayout({ url: fixture(dir, 'fixed.html', page('@media (max-width:640px){article{display:grid}} .post-main{min-width:720px}')), widths: [390] })
    assert.equal(r.ok, false)
    assert.ok(r.findings.some((f) => f.element === 'page' && f.width === 390), JSON.stringify(r.findings))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('--article scopes the search to one block', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const r = await checkLayout({ url: fixture(dir, 'scoped.html', page('td:first-child{white-space:nowrap}')), article: 'aside', widths: [1440] })
    assert.equal(r.article, 'selector aside')
    assert.equal(r.ok, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('content inside the padding, a display:contents parent and a scrolling box are not findings', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const r = await checkLayout({ url: fixture(dir, 'fine.html', page(
      '.pad{width:300px;padding-right:20px} .pad>div{width:318px} .ghost{display:contents}',
      '<div class="pad"><div>fits inside the padding box</div></div><div class="ghost"><p>a paragraph whose parent has no box</p></div>',
    )), widths: [1440] })
    assert.deepEqual(r.findings, [], JSON.stringify(r.findings))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a long URL that will not break is a finding even though its paragraph fits', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    // Long enough to burst the 720px column, short enough to stay inside the viewport: the paragraph is the only finding.
    const r = await checkLayout({ url: fixture(dir, 'url.html', page('', `<p class="u">See https://example.com/${'a'.repeat(90)}</p>`)), widths: [1440] })
    assert.deepEqual(r.findings.map((f) => [f.width, f.element]), [[1440, 'p']], JSON.stringify(r.findings))
    assert.ok(r.findings[0].overflow > 100)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a long URL inside a scaled box is still a finding: the paint check compares in one coordinate system', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const css = '.s{transform:scale(.5);transform-origin:0 0;width:200px}.s p{width:200px;font-family:monospace;margin:0}'
    const r = await checkLayout({ url: fixture(dir, 'scaled.html', page(css, `<div class="s"><p>${'x'.repeat(30)}</p></div>`)), widths: [1440] })
    assert.ok(r.findings.some((f) => f.element === 'p'), JSON.stringify(r.findings))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// Starlight's heading anchor, as it ships (style/anchor-links.css): the link
// carries an empty, absolutely positioned ::after that pads its click area
// 0.5rem past each side, plus screen-reader text clipped to 1px. It paints
// nothing, yet it widens the link's scrollWidth by 8px. On 2026-11-04 it
// failed every heading of a real Starlight post.
const STARLIGHT_CSS = `.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}
.sl-heading-wrapper{--icon:0.8275em;font-size:30px}
.sl-heading-wrapper>:first-child{display:inline;padding-inline-end:calc(var(--icon) + 0.25em)}
.sl-anchor-link{position:relative;margin-inline-start:calc(-1 * var(--icon));display:inline-flex}
.sl-anchor-link::after{content:'';position:absolute;inset:-0.25rem -0.5rem}
.sl-anchor-icon>svg{display:inline;width:var(--icon)}`
const anchorHeading = (id, text) => `<div class="sl-heading-wrapper"><h2 id="${id}">${text}</h2><a class="sl-anchor-link" href="#${id}"><span aria-hidden="true" class="sl-anchor-icon"><svg width="16" height="16" viewBox="0 0 24 24"><path d="M2 2h20v20H2z"/></svg></span><span class="sr-only">Section titled “${text}”</span></a></div>`

test('an empty pseudo-element that widens scrollWidth but paints nothing is not a finding (Starlight heading anchors)', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const r = await checkLayout({ url: fixture(dir, 'starlight.html', page(STARLIGHT_CSS, anchorHeading('faq', 'FAQ') + anchorHeading('long', 'A heading long enough to wrap onto a second line inside the text column of this post'))) })
    assert.deepEqual(r.findings, [], JSON.stringify(r.findings))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a pseudo-element that paints past its box is still a finding: text, a background, a border', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    for (const after of [
      `content:'${'x'.repeat(60)}';position:absolute;left:0;top:0;white-space:nowrap`,
      `content:'';position:absolute;left:0;top:0;width:900px;height:4px;background:#c00`,
      `content:'';position:absolute;left:0;top:0;width:900px;height:0;border-top:2px solid #000`,
    ]) {
      const r = await checkLayout({ url: fixture(dir, 'pseudo.html', page(`.deco{position:relative;display:block;width:200px}.deco::after{${after}}`, '<span class="deco">decorated</span>')), widths: [1440] })
      assert.deepEqual(r.findings.map((f) => [f.width, f.element]), [[1440, 'span']], `${after}: ${JSON.stringify(r.findings)}`)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the scope itself and an absolutely positioned image are measured too', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const wide = await checkLayout({ url: fixture(dir, 'scope.html', page('article{width:1600px}')), widths: [1440] })
    assert.ok(wide.findings.some((f) => f.element === 'article'), JSON.stringify(wide.findings))
    const abs = await checkLayout({ url: fixture(dir, 'abs.html', page('.rel{position:relative;width:300px;height:100px} .rel img{position:absolute;left:0;top:0;width:400px;height:50px}', '<div class="rel"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>')), widths: [1440] })
    assert.deepEqual(abs.findings.map((f) => f.element), ['img'], JSON.stringify(abs.findings))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a clean page served with HTTP 404 is "could not run", never a fit', needsBrowser, async () => {
  const server = createServer((_req, res) => { res.writeHead(404, { 'content-type': 'text/html' }); res.end(page('')) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${server.address().port}/blog/missing/`
    await assert.rejects(checkLayout({ url, widths: [1440] }), /the page answered HTTP 404/)
  } finally { server.close() }
})

test('a lazy image below the fold that turns out wider than the column is a finding', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const svg = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="40"><rect width="1000" height="40"/></svg>')}`
    const html = page('.tall{height:3000px}', `<p class="tall">Long post.</p><img loading="lazy" alt="" src="${svg}">`)
    const r = await checkLayout({ url: fixture(dir, 'lazy.html', html), widths: [1440] })
    assert.deepEqual(r.findings.map((f) => [f.width, f.element]), [[1440, 'img']], JSON.stringify(r.findings))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a lazy image hidden at this width is not waited for', needsBrowser, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const svg = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="40"><rect width="1000" height="40"/></svg>')}`
    const html = page('.tall{height:3000px} .phone{display:none} @media (max-width:640px){.phone{display:block}}', `<p class="tall">Long post.</p><img class="phone" loading="lazy" alt="" src="${svg}">`)
    const started = Date.now()
    const r = await checkLayout({ url: fixture(dir, 'hidden.html', html), widths: [1440] })
    assert.equal(r.ok, true, JSON.stringify(r.findings))
    assert.ok(Date.now() - started < 10000, 'did not wait for the hidden image')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a lazy image whose request never finishes trips the settle deadline instead of hanging', needsBrowser, async () => {
  // The page itself loads (a lazy image is not requested until scrolled to); the settle phase then waits on it.
  const server = createServer((req, res) => {
    if (req.url.endsWith('.png')) return // never answered
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(page('.tall{height:3000px}', '<p class="tall">Long post.</p><img loading="lazy" alt="" src="/never.png">'))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${server.address().port}/blog/p/`
    await assert.rejects(checkLayout({ url, widths: [1440], settleMs: 1500 }), /did not finish loading its images within 1.5s/)
  } finally { server.closeAllConnections?.(); server.close() }
})

test('a lazy image far below the fold on a smooth-scrolling page is loaded before measuring (the scripted scroll never got it)', needsBrowser, async () => {
  // Served over HTTP, not a data URL: a data image loads instantly on any scroll and hides the regression.
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="40"><rect width="1000" height="40"/></svg>'
  const server = createServer((req, res) => {
    if (req.url.endsWith('.svg')) { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(svg) }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(page('html{scroll-behavior:smooth} .tall{height:10000px}', '<p class="tall">Long post.</p><img loading="lazy" alt="" src="/wide.svg">'))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${server.address().port}/blog/p/`
    const r = await checkLayout({ url, widths: [1440], settleMs: 2500 })
    assert.deepEqual(r.findings.map((f) => [f.width, f.element]), [[1440, 'img']], JSON.stringify(r.findings))
  } finally { server.closeAllConnections?.(); server.close() }
})

// A raster image of the Remotion render size, as a data URL: natural width and
// height are real, no file is served, and (unlike an SVG) a box of another
// shape really does distort the picture.
function pngDataUrl(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body))
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0
  const row = Buffer.alloc(1 + width, 0x80); row[0] = 0
  const idat = zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
  return `data:image/png;base64,${png.toString('base64')}`
}
const WIDE = pngDataUrl(1536, 1024)

test('an image whose box keeps its height attribute while max-width shrinks it is a stretched finding; height:auto fixes it', needsBrowser, async () => {
  // The fault that shipped on Gripelens: Astro writes width and height on
  // every image, the site's `max-width: 100%` narrows the box, and without
  // `height: auto` the box stays 1024px tall at every width.
  const dir = mkdtempSync(join(tmpdir(), 'layout-check-'))
  try {
    const img = `<img src="${WIDE}" width="1536" height="1024" alt="The dashboard">`
    const bad = await checkLayout({ url: fixture(dir, 'stretched.html', page('.post-main img{max-width:100%}', img)) })
    assert.equal(bad.ok, false)
    assert.deepEqual(bad.findings.map((f) => [f.width, f.kind, f.element, f.text, f.natural]), [
      [1440, 'stretched', 'img', 'The dashboard', '1536x1024'],
      [390, 'stretched', 'img', 'The dashboard', '1536x1024'],
    ], JSON.stringify(bad.findings))
    assert.equal(bad.findings[0].rendered, '720x1024')
    assert.ok(bad.findings[0].distortion >= 50 && bad.findings[1].distortion > bad.findings[0].distortion, JSON.stringify(bad.findings))
    const good = await checkLayout({ url: fixture(dir, 'fixed.html', page('.post-main img{max-width:100%;height:auto}', img)) })
    assert.deepEqual(good.findings, [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// Serves the fixture page at /blog/p/ and, for everything else, the image
// its path asks for: `*.png` (or any path with `png` in its query) answers the
// wide PNG, `/image?id=<name>` answers a 600x300 viewBox SVG with the right
// MIME type and no extension anywhere in the URL.
function imageServer(html) {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300"><rect width="600" height="300"/></svg>'
  const png = Buffer.from(WIDE.split(',')[1], 'base64')
  return createServer((req, res) => {
    if (req.url.startsWith('/blog/')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html) }
    if (req.url.startsWith('/image?')) { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(svg) }
    res.writeHead(200, { 'content-type': 'image/png' }); res.end(png)
  })
}

test('a stretched image with no alt text and a URL that does not decode is still a finding, named by its raw file name, and does not abort the check', needsBrowser, async () => {
  // `chart%FF.png` is not a valid escape, so decodeURIComponent throws on it;
  // the finding must still come out, with the segment as it is.
  const img = '<img src="/chart%FF.png" width="1536" height="1024" alt=""><img src="/chart%20100%25.png" width="1536" height="1024" alt="">'
  const server = imageServer(page('.post-main img{max-width:100%}', img))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const r = await checkLayout({ url: `http://127.0.0.1:${server.address().port}/blog/p/`, widths: [1440] })
    assert.deepEqual(r.findings.map((f) => [f.kind, f.text, f.rendered]), [
      ['stretched', 'chart%FF.png', '720x1024'],
      ['stretched', 'chart 100%.png', '720x1024'],
    ], JSON.stringify(r.findings))
  } finally { server.closeAllConnections?.(); server.close() }
})

test('cropped, padded, bordered, rotated, hidden, unloaded, tiny and SVG images are not stretched findings', needsBrowser, async () => {
  const half = pngDataUrl(600, 300)
  const body = `<img src="${half}" class="cover" alt="Cropped on purpose">`
    + `<img src="${half}" class="pad" alt="Padded, picture itself 300x150">`
    + `<img src="${half}" class="border" alt="Bordered, picture itself 300x150">`
    + `<img src="${half}" class="rot" alt="Rotated, not stretched">`
    + `<img src="${half}" width="600" height="300" class="hidden" alt="Not shown">`
    + `<img src="${half}" class="vhidden" alt="Invisible">`
    + `<img src="${half}" class="tiny" alt="21 by 10.5, which Chrome reports as 21 by 11">`
    + `<img src="/nowhere/missing.gif" width="1536" height="1024" alt="Never loaded">`
    + `<img src="/image?id=diagram" class="square" alt="An SVG keeps its own shape inside a square box, with no .svg in its URL">`
    + `<img src="/image?file=diagram.svg" class="square" alt="Same, with an extension in the query">`
  const css = '.post-main img{display:block;max-width:100%} .cover{width:100%;height:200px;object-fit:cover}'
    + ' .pad{width:300px;height:150px;padding:20px;box-sizing:content-box} .border{width:300px;height:150px;border:10px solid red;box-sizing:content-box}'
    + ' .rot{width:300px;height:150px;transform:rotate(15deg)} .hidden{display:none} .vhidden{width:300px;height:300px;visibility:hidden}'
    + ' .tiny{width:21px;height:auto;display:inline} .square{width:300px;height:300px}'
  const server = createServer((req, res) => {
    if (req.url.startsWith('/image?')) { res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300"><rect width="600" height="300"/></svg>') }
    if (req.url.startsWith('/nowhere/')) { res.writeHead(404); return res.end() }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page(css, body))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const r = await checkLayout({ url: `http://127.0.0.1:${server.address().port}/blog/p/`, widths: [1440] })
    assert.deepEqual(r.findings, [], JSON.stringify(r.findings))
  } finally { server.closeAllConnections?.(); server.close() }
})
