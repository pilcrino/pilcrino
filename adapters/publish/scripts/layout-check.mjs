#!/usr/bin/env node
// Layout check: does the rendered post fit its column?
//
//   node layout-check.mjs --url <page> [--widths 1440,390] [--article <css selector>] [--timeout 30000]
//
// Opens the page in a throwaway headless Chrome (the same executable the
// Pilcrino browser uses: PILCRINO_CHROME, else the platform default), once per
// width, finds the article and reports every element inside it that extends
// past the article's right edge, a page that scrolls sideways, and every
// image drawn at a different shape than its file. Prints one JSON object to
// stdout:
//
//   { "ok": true|false, "url", "finalUrl", "title", "widths": [..],
//     "article": "<how it was found>", "findings": [ ... ] }
//
// Each finding has `width` (the viewport it was measured at), `kind`,
// `element` and `text`, plus per kind:
//   kind "overflow":  { "overflow": <px past the container> }
//   kind "scroll":    { "overflow": <px the page scrolls sideways> }, element "page"
//   kind "stretched": { "rendered": "WxH", "natural": "WxH", "distortion": <percent> }
//
// `finalUrl` and `title` let the caller see what was actually measured: a
// login or error page is a clean page too, and a redirect to one must not
// read as "the post fits". An HTTP status of 400 or more is exit 2.
//
// Exit 0: no findings. Exit 1: findings. Exit 2: the check could not run (no
// Chrome, no puppeteer-core, page did not load); the reason is in `error`.
//
// Deterministic by design: no model looks at anything. It catches the class of
// fault a stylesheet or a wide table introduces (a table under the sidebar, an
// image or code block wider than the column, a long URL that will not break,
// an image squashed by a stylesheet that keeps its height attribute), which a
// build passes and a screenshot reviewer may or may not mention.
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const BROWSER_ROOT = join(here, '..', '..', '..', 'browser')
const INSTALL_HINT = `run: node ${join(BROWSER_ROOT, 'bin.mjs')} install`

// The browser helper's modules pull in its packages (yaml, puppeteer-core),
// which exist only after `bin.mjs install`; loading them lazily keeps this
// script importable, and its argument parsing testable, without them.
async function loadChromeFinder() {
  try {
    return (await import('../../../browser/src/chrome.mjs')).findChrome
  } catch (err) {
    throw new Error(`the Pilcrino browser's packages are not installed (${err.message}); ${INSTALL_HINT}`)
  }
}

export const DEFAULT_WIDTHS = [1440, 390]
/** Sub-pixel rounding and a 1px border are not overflow. */
export const TOLERANCE_PX = 2
/**
 * An image drawn at a shape this far (as a fraction) from its file's shape is
 * stretched. The fault this catches is 50% and more. A box that is within one
 * pixel of its file's shape is never stretched either: the client box is
 * reported in whole pixels, and a 21px icon laid out at 21x10.5 reads as 21x11,
 * which is 5% by ratio and nothing by eye.
 */
export const RATIO_TOLERANCE = 0.02

export function parseArgs(argv) {
  const out = { url: '', widths: DEFAULT_WIDTHS, article: '', timeout: 30000 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v }
    if (a === '--url') out.url = next()
    else if (a === '--widths') {
      out.widths = next().split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0)
      if (out.widths.length === 0) throw new Error('--widths needs comma-separated positive integers')
    } else if (a === '--article') out.article = next()
    else if (a === '--timeout') out.timeout = Number(next())
    else throw new Error(`unknown argument ${a}`)
  }
  if (!out.url) throw new Error('--url is required')
  return out
}

/**
 * Runs inside the page. Scopes the search to the post (`--article`, else
 * `<article>`, else `<main>`, else the whole body) and reports, for the scope
 * and every element in it:
 *
 * - a box that ends past its container's padding box on the right (the
 *   container is the nearest ancestor that has a layout box; `display:
 *   contents` parents have none; absolutely positioned elements answer to
 *   their offsetParent; fixed ones answer to the viewport and are left alone).
 *   The left edge is not checked: a few pixels of hanging indent on a list
 *   or a link is a design choice, and nothing on the left can be clipped by
 *   the column the way a table under a sidebar is;
 * - content that paints past the element's own box (`scrollWidth` wider than
 *   `clientWidth` with `overflow-x: visible`): the long URL that will not
 *   break, whose paragraph's box still fits.
 *
 * Measuring against the container, not the scope, is the point: a site's
 * `<article>` often spans the text column AND a sidebar, so a table that
 * bursts out of the 720px text column is still "inside" the article. It is
 * never inside its container. Containers that scroll or clip their content
 * (`overflow-x: auto|scroll|hidden|clip`) are allowed to hold wider children:
 * that is the intended way to show a wide code block.
 *
 * Then every image in the scope is compared with its file: a box whose
 * width-to-height ratio is off the image's natural ratio by more than
 * `ratioTolerance` is a `stretched` finding. This is the fault that shipped
 * on 2026-10-20: the site generator writes `width` and `height` on every
 * image, the stylesheet's `max-width: 100%` narrows the box, and without
 * `height: auto` the box keeps its full height, so every picture is squashed
 * sideways. The image file is fine, so no image review sees it; only the
 * rendered page shows it. The box compared is the content box (the client
 * box less padding), so a border or padding around the picture does not
 * count, and nor does a transform, which the client box ignores. Not
 * compared: an image with `object-fit` other than `fill` (cropped or
 * letterboxed on purpose), an invisible one, one with no natural size (not
 * loaded), and an SVG, which keeps its own shape inside any box through
 * `preserveAspectRatio` and so cannot be judged from the box. An SVG is known
 * by its data URL, its file extension, or the `content-type` its response
 * carried (`types`, url to MIME type, collected by the caller from the
 * network: an SVG served from `/image?id=diagram` has no extension to go by).
 * Returns plain data only.
 */
export function pageProbe(selector, tolerance, ratioTolerance, types = {}) {
  const scope = (selector && document.querySelector(selector)) || document.querySelector('article') || document.querySelector('main') || document.body
  const how = selector && scope !== document.body && scope.matches(selector) ? `selector ${selector}` : scope.tagName.toLowerCase()
  const clips = (el) => /^(auto|scroll|hidden|clip)$/.test(getComputedStyle(el).overflowX)
  const hasBox = (el) => el && getComputedStyle(el).display !== 'contents' && el.getBoundingClientRect().width > 0
  const container = (el, style) => {
    if (style.position === 'absolute') { let c = el.offsetParent; return hasBox(c) ? c : document.documentElement }
    let c = el.parentElement
    while (c && c !== document.documentElement && !hasBox(c)) c = c.parentElement
    return c
  }
  const findings = []
  const add = (el, text, overflow) => {
    // One finding per fault: a wide table is one finding, not one per cell.
    // The innermost element that overflows by at least as much is the cause
    // and gets the finding (the article "overflows" by 10px and its text
    // column by 682px because the table in them is 682px too wide), while an
    // inner element that overflows by less is a symptom and is swallowed.
    const outer = findings.findIndex((f) => f.node !== el && f.node.contains(el))
    const entry = { node: el, element: el.tagName.toLowerCase(), text, overflow: Math.round(overflow) }
    if (outer === -1) findings.push(entry)
    else if (entry.overflow >= findings[outer].overflow - tolerance) findings[outer] = entry
  }
  const snippet = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  // `scrollWidth` also counts boxes that draw nothing. Starlight puts an empty,
  // absolutely positioned `::after` on every heading anchor to pad its click
  // area 0.5rem past each side: the link's scrollWidth grows by 8px and not a
  // pixel is painted there. So an element whose scrollWidth says "wider" is a
  // finding only when something visible really reaches past its padding box:
  // a run of text or an element box (each cut at the nearest clipping
  // ancestor inside the element, so screen-reader text clipped to 1px is not
  // read at its full width), or, since a pseudo-element has no box the DOM can
  // measure, any pseudo-element in the subtree that draws at all (text, an
  // image, a background, a border, a shadow, an outline). That last test is
  // deliberately broad: when in doubt the finding stays.
  const drawsPseudo = (node, which) => {
    const s = getComputedStyle(node, which)
    if (s.display === 'none' || s.content === 'none' || s.content === 'normal' || s.visibility !== 'visible') return false
    if (!/^(""|'')$/.test(s.content)) return true
    if (s.backgroundImage !== 'none' || !/^(transparent|rgba\(.*,\s*0\))$/.test(s.backgroundColor)) return true
    if (['Top', 'Right', 'Bottom', 'Left'].some((side) => s[`border${side}Style`] !== 'none' && parseFloat(s[`border${side}Width`]) > 0)) return true
    if (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) return true
    return s.boxShadow !== 'none'
  }
  // The edge below mixes the box's on-screen position with its unscaled
  // clientWidth, which agree only when nothing scales or rotates it. Under a
  // transform, an individual scale or rotate, or zoom, this cannot measure in
  // one coordinate system, so it keeps the finding (the old behaviour).
  const transformed = (el) => {
    for (let a = el; a; a = a.parentElement) {
      const s = getComputedStyle(a)
      if (s.transform !== 'none' || (s.scale && s.scale !== 'none') || (s.rotate && s.rotate !== 'none') || (s.zoom && s.zoom !== '1' && s.zoom !== 'normal')) return true
    }
    return Math.abs(el.getBoundingClientRect().width - el.offsetWidth) > 1
  }
  const paintsPast = (el, tol) => {
    if (transformed(el)) return true
    const edge = el.getBoundingClientRect().left + el.clientLeft + el.clientWidth
    const cut = (node, right) => {
      for (let a = node.parentElement; a && a !== el; a = a.parentElement) {
        if (clips(a)) right = Math.min(right, a.getBoundingClientRect().right)
      }
      return right
    }
    const range = document.createRange()
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim()) continue
      range.selectNodeContents(n)
      for (const rect of range.getClientRects()) {
        if (rect.width > 0 && cut(n, rect.right) - edge > tol) return true
      }
    }
    for (const d of el.querySelectorAll('*')) {
      const s = getComputedStyle(d)
      if (s.display === 'none' || s.display === 'contents' || s.position === 'fixed') continue
      const rect = d.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0 && cut(d, rect.right) - edge > tol) return true
    }
    return [el, ...el.querySelectorAll('*')].some((node) => drawsPseudo(node, '::before') || drawsPseudo(node, '::after'))
  }
  for (const el of [scope, ...scope.querySelectorAll('*')]) {
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.display === 'contents' || style.position === 'fixed') continue
    const r = el.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) continue
    const c = container(el, style)
    if (c && !clips(c)) {
      const cr = c.getBoundingClientRect()
      const cs = getComputedStyle(c)
      const over = r.right - (cr.right - parseFloat(cs.borderRightWidth))
      if (over > tolerance) add(el, snippet(el), over)
    }
    // Content wider than the box it is in, nothing clipping it, and something
    // there that paints.
    if (!clips(el) && el.scrollWidth - el.clientWidth > tolerance && el.clientWidth > 0 && paintsPast(el, tolerance)) add(el, snippet(el), el.scrollWidth - el.clientWidth)
  }
  const out = findings.map(({ node, ...f }) => ({ kind: 'overflow', ...f }))
  const px = (n) => Math.round(n)
  const isSvg = (src) => /^data:image\/svg\+xml[;,]/i.test(src) || /\.svgz?$/i.test(src.split(/[?#]/)[0]) || /^image\/svg\+xml/i.test(types[src] || types[src.split('#')[0]] || '')
  const fileName = (src) => {
    const last = src.split(/[?#]/)[0].split('/').pop() || ''
    try { return decodeURIComponent(last) } catch { return last }
  }
  for (const img of scope.querySelectorAll('img')) {
    if (!img.naturalWidth || !img.naturalHeight) continue
    const src = img.currentSrc || img.src || ''
    if (isSvg(src)) continue
    const style = getComputedStyle(img)
    if (style.objectFit !== 'fill' || style.visibility !== 'visible' || style.display === 'none') continue
    const w = img.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const h = img.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
    if (!(w > 0) || !(h > 0)) continue
    const off = (w / h) / (img.naturalWidth / img.naturalHeight) - 1
    if (Math.abs(off) <= ratioTolerance) continue
    // Within a pixel of the right shape on either axis is rounding, not stretching.
    if (Math.abs(h - w * img.naturalHeight / img.naturalWidth) <= 1 || Math.abs(w - h * img.naturalWidth / img.naturalHeight) <= 1) continue
    const name = ((img.alt || '').replace(/\s+/g, ' ').trim() || fileName(src)).slice(0, 80)
    out.push({ kind: 'stretched', element: 'img', text: name, rendered: `${px(w)}x${px(h)}`, natural: `${img.naturalWidth}x${img.naturalHeight}`, distortion: Math.round(Math.abs(off) * 100) })
  }
  const scroll = Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)
  return { article: how, findings: out, scroll, title: document.title }
}

async function loadPuppeteer() {
  const require = createRequire(join(BROWSER_ROOT, 'package.json'))
  try {
    return (await import(pathToFileURL(require.resolve('puppeteer-core')).href)).default
  } catch {
    throw new Error(`puppeteer-core is not installed under ${BROWSER_ROOT}; ${INSTALL_HINT}`)
  }
}

/** The whole settling phase (scroll, image loads, decodes) must finish in this long, or the check is "could not run". */
export const SETTLE_DEADLINE_MS = 15000

/**
 * Lazy images (`loading="lazy"`) below the fold have no size until the reader
 * scrolls to them, and an unsized one that turns out wider than the column is
 * exactly the fault to catch. Headless Chrome does not reliably start those
 * loads on a scripted scroll, so every image is switched to eager (which
 * resumes a deferred load at once), then every image rendered at this width
 * is awaited and decoded; an image hidden by a media query never loads and is
 * not waited for. The deadline bounds the whole phase: a page that never
 * settles is reported, not waited on forever.
 */
export async function settleLazyContent(page, deadlineMs = SETTLE_DEADLINE_MS) {
  const settled = await page.evaluate(async (deadline) => {
    const until = Date.now() + deadline
    for (const img of document.images) if (img.loading === 'lazy') img.loading = 'eager'
    const shown = [...document.images].filter((img) => img.getClientRects().length > 0)
    const loaded = Promise.all(shown.map((img) => (img.complete ? Promise.resolve() : new Promise((r) => { img.addEventListener('load', r, { once: true }); img.addEventListener('error', r, { once: true }) }))))
      .then(() => Promise.all(shown.map((img) => img.decode().catch(() => {}))))
      .then(() => true)
    const expired = new Promise((r) => setTimeout(() => r(false), Math.max(0, until - Date.now())))
    return Promise.race([loaded, expired])
  }, deadlineMs)
  if (!settled) throw new Error(`the page did not finish loading its images within ${deadlineMs / 1000}s`)
}

export async function checkLayout({ url, widths = DEFAULT_WIDTHS, article = '', timeout = 30000, settleMs = SETTLE_DEADLINE_MS, chrome, puppeteer }) {
  const exe = chrome ?? (await loadChromeFinder())()
  const pp = puppeteer ?? (await loadPuppeteer())
  const profile = mkdtempSync(join(tmpdir(), 'pilcrino-layout-'))
  const findings = []
  let how = null
  let title = ''
  let finalUrl = url
  let browser = null
  // `pipe: true`: Chrome talks over a pipe instead of a port and exits by
  // itself when the pipe closes, so a SIGKILL on this process (the app's
  // abort path) cannot leave a headless Chrome behind.
  const stop = () => { browser?.close().catch(() => {}); rmSync(profile, { recursive: true, force: true }); process.exit(2) }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  try {
    browser = await pp.launch({ executablePath: exe, headless: true, pipe: true, userDataDir: profile, args: ['--no-first-run', '--no-default-browser-check', '--hide-scrollbars'] })
    const page = await browser.newPage()
    // Every response's MIME type by url (and by the url that redirected to
    // it), so the probe can tell an SVG with no extension in its address.
    const types = {}
    page.on('response', (res) => {
      const type = res.headers()['content-type'] || ''
      types[res.url()] = type
      for (const r of res.request().redirectChain()) types[r.url()] = type
    })
    for (const width of widths) {
      await page.setViewport({ width, height: 900 })
      const response = await page.goto(url, { waitUntil: 'networkidle0', timeout })
      const status = response?.status() ?? 0
      if (status >= 400) throw new Error(`the page answered HTTP ${status}`)
      finalUrl = page.url()
      await settleLazyContent(page, settleMs)
      const r = await page.evaluate(pageProbe, article, TOLERANCE_PX, RATIO_TOLERANCE, types)
      how = r.article
      title = r.title
      for (const f of r.findings) findings.push({ width, ...f })
      if (r.scroll > TOLERANCE_PX) findings.push({ width, kind: 'scroll', element: 'page', text: 'the page scrolls sideways', overflow: Math.round(r.scroll) })
    }
  } finally {
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
    if (browser) await browser.close().catch(() => {})
    rmSync(profile, { recursive: true, force: true })
  }
  return { ok: findings.length === 0, url, finalUrl, title, widths, article: how, findings }
}

/** One line per finding, for banners and logs. */
export function describeFindings(result) {
  return result.findings.map((f) => f.kind === 'stretched'
    ? `at ${f.width}px <${f.element}> "${f.text}" is drawn at ${f.rendered}, a ${f.natural} image: squashed or stretched by ${f.distortion}%`
    : f.element === 'page'
      ? `at ${f.width}px the page scrolls sideways by ${f.overflow}px`
      : `at ${f.width}px <${f.element}> "${f.text}" extends ${f.overflow}px past the article`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let args
  try { args = parseArgs(process.argv.slice(2)) } catch (err) { console.error(err.message); process.exit(2) }
  checkLayout(args).then((result) => {
    console.log(JSON.stringify(result))
    process.exit(result.ok ? 0 : 1)
  }).catch((err) => {
    console.log(JSON.stringify({ ok: false, url: args.url, error: err.message }))
    process.exit(2)
  })
}
