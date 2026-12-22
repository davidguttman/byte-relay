'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { createApp } = require('../app')
const { loadSite } = require('../site')
const { loadConfig } = require('../config')

function request (app, method, url, chunks = []) {
  const req = new http.IncomingMessage({ remoteAddress: '127.0.0.1' })
  Object.assign(req, { method, url, headers: {}, httpVersionMajor: 1, httpVersionMinor: 1 })
  const res = new http.ServerResponse(req)
  const output = []
  res.write = chunk => { output.push(Buffer.from(chunk)); return true }
  res.flushHeaders = () => {}
  res.end = chunk => { if (chunk) output.push(Buffer.from(chunk)); res.finished = true; res.emit('finish'); return res }
  res.destroy = () => { res.emit('close'); return res }
  app(req, res)
  for (const chunk of chunks) req.push(Buffer.from(chunk))
  req.complete = true
  req.push(null)
  return new Promise(resolve => setImmediate(() => resolve({ res, body: Buffer.concat(output).toString() })))
}
const pages = ['/', '/about/faq', '/about/terms', '/about/privacy']

test('documentation pages are served with a strict policy and no leftover tokens', async () => {
  const app = createApp({ env: {} })
  try {
    for (const path of pages) {
      const { res, body } = await request(app, 'GET', path)
      assert.equal(res.statusCode, 200, path)
      assert.equal(res.getHeader('content-type'), 'text/html; charset=utf-8')
      assert.match(res.getHeader('content-security-policy'), /^default-src 'none'; style-src 'self'; script-src 'self'/)
      assert.equal(res.getHeader('x-frame-options'), 'DENY')
      assert.equal(res.getHeader('cache-control'), 'public, max-age=300')
      assert.equal(res.getHeader('content-length'), Buffer.byteLength(body))
      assert.doesNotMatch(body, /\{\{|\}\}|undefined|NaN/, path)
      // No inline script or style, and nothing loaded from another origin.
      assert.doesNotMatch(body, /<script(?![^>]* src="\/about\/demo\.js")|<style|style="|\son\w+=/i, path)
      assert.doesNotMatch(body, /(?:src|href)="(?!\/|#|data:,|mailto:|https:\/\/github\.com\/davidguttman\/byte-relay)/, path)
    }
    assert.equal((await request(app, 'GET', '/about/site.css')).res.getHeader('content-type'), 'text/css; charset=utf-8')
    assert.equal((await request(app, 'GET', '/about/demo.js')).res.getHeader('content-type'), 'text/javascript; charset=utf-8')
    assert.match((await request(app, 'GET', '/robots.txt')).body, /Disallow: \/\n$/)
    assert.equal(app.locals.relay.stats().requests, 0)
    assert.equal(app.locals.relay.stats().connections, 0)
  } finally { app.locals.relay.close() }
})

test('every internal link and anchor on the pages resolves', () => {
  const site = loadSite(loadConfig({}))
  for (const path of pages) {
    const html = site.get(path).body.toString()
    for (const [, target] of html.matchAll(/href="(\/[^"]*|#[^"]*)"/g)) {
      const [route, anchor] = target.startsWith('#') ? [path, target.slice(1)] : target.split('#')
      assert.ok(site.has(route), `${path} links to missing ${target}`)
      if (anchor) assert.match(site.get(route).body.toString(), new RegExp(`id="${anchor}"`), `${path} links to missing ${target}`)
    }
  }
})

test('pages state the limits the process is actually running with', async () => {
  const app = createApp({ env: { MAX_BODY_BYTES: '131072', MAX_CONNECTIONS_PER_CHANNEL: '250', MAX_CONNECTIONS_PER_SOURCE: '33', REQUESTS_PER_SOURCE_PER_SECOND: '44', MAX_CONNECTION_MS: '3600000', HEARTBEAT_MS: '30000', SITE_ORIGIN: 'http://localhost:3000', SITE_CONTACT: 'abuse@example.com' } })
  try {
    const home = (await request(app, 'GET', '/')).body
    for (const text of ['128 KiB', '<td>250</td>', '<td>33</td>', '44 per second, with bursts of 44', '1 hour, then reconnect', 'every 30 seconds', 'curl -N http://localhost:3000/']) assert.ok(home.includes(text), text)
    assert.doesNotMatch(home, /bouncebyte\.dev/)
    assert.match((await request(app, 'GET', '/about/terms')).body, /<a href="mailto:abuse@example\.com">abuse@example\.com<\/a>/)
    assert.match((await request(app, 'GET', '/about/faq')).body, /point at <code>localhost:3000<\/code>/)
  } finally { app.locals.relay.close() }
  assert.match((await (async () => { const a = createApp({ env: {} }); try { return (await request(a, 'GET', '/about/privacy')).body } finally { a.locals.relay.close() } })()), /github\.com\/davidguttman\/byte-relay\/issues">the issue tracker/)
})

test('site paths are not channels, stay GET-only, and remain under admission limits', async () => {
  const app = createApp({ env: {} })
  try {
    assert.equal((await request(app, 'POST', '/', ['x'])).res.statusCode, 405)
    assert.equal((await request(app, 'POST', '/robots.txt', ['x'])).res.statusCode, 405)
    assert.equal((await request(app, 'POST', '/favicon.ico', ['x'])).res.statusCode, 405)
    const icon = await request(app, 'GET', '/favicon.ico')
    assert.equal(icon.res.statusCode, 200)
    assert.equal(icon.res.getHeader('content-type'), 'image/x-icon')
    assert.equal(icon.res.getHeader('content-length'), require('node:fs').statSync(require('node:path').join(__dirname, '../site/favicon.ico')).size)
    const svg = await request(app, 'GET', '/about/icon.svg')
    assert.equal(svg.res.getHeader('content-type'), 'image/svg+xml')
    assert.match(svg.body, /^<svg /)
    assert.equal(app.locals.relay.stats().connections, 0)
    for (const path of ['/about', '/about/', '/about/faq/', '/about/nope']) {
      const result = await request(app, 'GET', path)
      if (path === '/about') { assert.equal(result.res.getHeader('content-type'), 'text/event-stream; charset=utf-8'); result.res.destroy(); continue }
      assert.equal(result.res.statusCode, 404, path)
    }
  } finally { app.locals.relay.close() }
  const limited = createApp({ env: { GLOBAL_REQUESTS_PER_SECOND: '1' } })
  try {
    assert.equal((await request(limited, 'GET', '/')).res.statusCode, 200)
    assert.equal((await request(limited, 'GET', '/about/faq')).res.statusCode, 429)
  } finally { limited.locals.relay.close() }
})

test('site configuration fails closed', () => {
  for (const env of [{ SITE_ORIGIN: 'bouncebyte.dev' }, { SITE_ORIGIN: 'https://bouncebyte.dev/' }, { SITE_ORIGIN: 'javascript:alert(1)' }, { SITE_CONTACT: 'nope' }, { SITE_CONTACT: 'a@b.co"><script>' }]) {
    assert.throws(() => loadConfig(env), /Invalid SITE_/, JSON.stringify(env))
  }
})
