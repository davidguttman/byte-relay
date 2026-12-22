'use strict'

const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, 'site')
const REPO = 'https://github.com/davidguttman/byte-relay'
// Date the terms and privacy text last changed. Update it when they do.
const UPDATED = '19 December 2026'

// Channels are exactly one path segment, so "/" and anything under "/about/"
// can never collide with a channel. /robots.txt and /favicon.ico are the only
// single-segment names taken away from the channel namespace; both are served.
const pages = [
  ['/', 'index.html', 'BounceByte: POST to a URL, anyone listening gets it', 'A free, anonymous relay for small messages. Subscribe with Server-Sent Events, publish with an HTTP POST. No accounts, no keys, nothing stored.', true],
  ['/about/faq', 'faq.html', 'FAQ · BounceByte', 'How BounceByte works, what it guarantees, and what it does not.'],
  ['/about/terms', 'terms.html', 'Terms of use · BounceByte', 'The rules for using BounceByte.'],
  ['/about/privacy', 'privacy.html', 'Privacy · BounceByte', 'What BounceByte sees, keeps and logs.']
]
const CSP = "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
function bytes (n) { return n % 1048576 === 0 ? `${n / 1048576} MiB` : n % 1024 === 0 ? `${n / 1024} KiB` : `${n} bytes` }
function duration (ms) {
  const seconds = Math.round(ms / 1000)
  if (seconds % 3600 === 0) return seconds === 3600 ? '1 hour' : `${seconds / 3600} hours`
  if (seconds % 60 === 0) return seconds === 60 ? '1 minute' : `${seconds / 60} minutes`
  return `${seconds} seconds`
}

function layout ({ title, description, body, script }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="/about/icon.svg" type="image/svg+xml">
<link rel="alternate icon" href="/favicon.ico" sizes="any">
<link rel="stylesheet" href="/about/site.css">
</head>
<body>
<header>
<a class="brand" href="/">BounceByte</a>
<nav><a href="/about/faq">FAQ</a><a href="/about/terms">Terms</a><a href="/about/privacy">Privacy</a><a href="${REPO}">Source</a></nav>
</header>
<main>
${body}
</main>
<footer>
<p>Free, anonymous, best effort. Nothing stored. <a href="/about/terms">Terms</a> · <a href="/about/privacy">Privacy</a> · <a href="${REPO}">Source (MIT)</a></p>
</footer>
${script ? '<script src="/about/demo.js" defer></script>\n' : ''}</body>
</html>
`
}

function loadSite (config) {
  const contact = config.SITE_CONTACT
    ? `<a href="mailto:${escapeHtml(config.SITE_CONTACT)}">${escapeHtml(config.SITE_CONTACT)}</a>`
    : `<a href="${REPO}/issues">the issue tracker</a>`
  const values = {
    ORIGIN: escapeHtml(config.SITE_ORIGIN),
    HOST: escapeHtml(new URL(config.SITE_ORIGIN).host),
    REPO,
    UPDATED,
    CONTACT: contact,
    MAX_BODY: bytes(config.MAX_BODY_BYTES),
    MAX_KEY_BYTES: String(config.MAX_KEY_BYTES),
    PER_CHANNEL: String(config.MAX_CONNECTIONS_PER_CHANNEL),
    PER_SOURCE: String(config.MAX_CONNECTIONS_PER_SOURCE),
    RATE: String(config.REQUESTS_PER_SOURCE_PER_SECOND),
    BURST: String(Math.max(config.REQUEST_BURST_PER_SOURCE, config.REQUESTS_PER_SOURCE_PER_SECOND)),
    SOURCE_FANOUT: bytes(config.SOURCE_FANOUT_BYTES_PER_SECOND),
    SOURCE_FANOUT_BURST: bytes(Math.max(config.SOURCE_FANOUT_BURST_BYTES, config.SOURCE_FANOUT_BYTES_PER_SECOND)),
    LIFETIME: duration(config.MAX_CONNECTION_MS),
    HEARTBEAT: duration(config.HEARTBEAT_MS)
  }
  // Unknown tokens fail startup rather than shipping "{{TYPO}}" to visitors.
  const fill = text => text.replace(/\{\{([A-Z_]+)\}\}/g, (match, name) => {
    if (!(name in values)) throw new Error(`Unknown site token ${name}`)
    return values[name]
  })
  const read = file => fs.readFileSync(path.join(root, file), 'utf8')
  const site = new Map()
  const add = (route, type, text) => site.set(route, { type, body: Buffer.from(text) })
  for (const [route, file, title, description, script] of pages) {
    add(route, 'text/html; charset=utf-8', layout({ title, description, body: fill(read(file)), script }))
  }
  add('/about/site.css', 'text/css; charset=utf-8', read('site.css'))
  add('/about/demo.js', 'text/javascript; charset=utf-8', read('demo.js'))
  add('/about/icon.svg', 'image/svg+xml', read('icon.svg'))
  // Binary: read without an encoding.
  site.set('/favicon.ico', { type: 'image/x-icon', body: fs.readFileSync(path.join(root, 'favicon.ico')) })
  add('/robots.txt', 'text/plain; charset=utf-8', 'User-agent: *\nAllow: /$\nAllow: /about/\nDisallow: /\n')
  return site
}

function sendPage (res, page) {
  res.statusCode = 200
  res.setHeader('Content-Type', page.type)
  res.setHeader('Content-Length', page.body.length)
  res.setHeader('Cache-Control', 'public, max-age=300')
  res.setHeader('Content-Security-Policy', CSP)
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  res.end(page.body)
}

module.exports = { loadSite, sendPage, RESERVED: Object.freeze([]) }
