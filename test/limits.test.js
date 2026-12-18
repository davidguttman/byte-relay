'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough } = require('node:stream')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRelay } = require('../events')
const { createApp } = require('../app')
const { loadConfig } = require('../config')
const { parseBlocklist } = require('../blocklist')

class Response extends EventEmitter {
  constructor () { super(); this.frames = []; this.writableLength = 0; this.statusCode = 200 }
  setHeader () {}
  flushHeaders () { this.headersSent = true }
  write (frame) { this.frames.push(frame); return true }
  end (body) { this.body = body; this.writableEnded = true; this.emit('finish') }
  destroy () { this.destroyed = true; this.emit('close') }
}
function pair (key, source) {
  const req = new PassThrough()
  req.params = { key }; req.headers = {}; req.socket = { remoteAddress: source }; req.method = 'GET'
  return { req, res: new Response() }
}
function setup (overrides = {}) {
  let now = 0; let day = 100
  const timers = new Set()
  const config = { ...loadConfig({}), ...overrides }
  const relay = createRelay(config, { now: () => now, day: () => day, setInterval: fn => { timers.add(fn); return fn }, clearInterval: fn => timers.delete(fn) })
  const listen = (key, source = '192.0.2.200') => { const p = pair(key, source); relay.subscribe(p.req, p.res); return p }
  const data = p => p.res.frames.filter(f => f.startsWith('data:')).length
  return { relay, config, listen, data, advance: ms => { now += ms; for (const fn of [...timers]) fn() }, nextDay: () => { day++ } }
}
const A = '198.51.100.1'; const B = '198.51.100.2'

test('defaults are the relaunch limits', () => {
  const c = loadConfig({})
  assert.deepEqual([c.MAX_BODY_BYTES, c.MAX_CONNECTIONS_PER_CHANNEL, c.REQUESTS_PER_SOURCE_PER_SECOND, c.REQUEST_BURST_PER_SOURCE], [16384, 20, 5, 20])
  assert.deepEqual([c.SOURCE_BODY_BYTES_PER_SECOND, c.SOURCE_FANOUT_BYTES_PER_SECOND, c.SOURCE_FANOUT_BURST_BYTES, c.DAILY_FANOUT_BYTES], [32768, 65536, 1048576, 53687091200])
})

test('one publisher exhausting its delivery budget cannot starve another', () => {
  // The scenario from the audit: 20 listeners, large messages, as fast as allowed.
  const { relay, listen, data, advance } = setup()
  const listeners = Array.from({ length: 20 }, (_, i) => listen('big', `192.0.2.${i + 1}`))
  const other = listen('quiet')
  const body = Buffer.alloc(16384, 'x')
  let accepted = 0
  for (let i = 0; i < 50; i++) if (relay.publish('big', body, A) === 201) accepted++
  // 1 MiB burst / (16390-byte frame * 20 listeners) = 3 messages, then refused.
  assert.equal(accepted, 3)
  assert.equal(relay.publish('big', body, A), 429)
  assert.equal(data(listeners[0]), 3)
  // Everyone else is untouched: a different source publishes freely, even to the same channel.
  assert.equal(relay.publish('quiet', Buffer.from('hi'), B), 201)
  assert.equal(relay.publish('big', Buffer.from('hi'), B), 201)
  assert.equal(data(other), 1)
  // The global budget was barely touched: 8 MiB/s, about 1 MiB spent.
  for (let i = 0; i < 20; i++) assert.equal(relay.publish('big', Buffer.from('small'), `203.0.113.${i}`), 201)
  // Sustained rate is 64 KiB/s: after 5 s the heavy publisher has earned one more message, not three.
  advance(5000)
  assert.equal(relay.publish('big', body, A), 201)
  assert.equal(relay.publish('big', body, A), 429)
  relay.close()
})

test('a refused publish spends nothing from the shared or daily budgets', () => {
  const { relay, listen } = setup({ SOURCE_FANOUT_BYTES_PER_SECOND: 100, SOURCE_FANOUT_BURST_BYTES: 100, GLOBAL_FANOUT_BYTES_PER_SECOND: 8388608 })
  listen('c')
  const big = Buffer.alloc(200, 'x')
  for (let i = 0; i < 1000; i++) assert.equal(relay.publish('c', big, A), 429)
  assert.equal(relay.stats().dayFanoutBytes, 0)
  // Shared budget is intact for someone else.
  const { relay: r2, listen: l2 } = setup({ GLOBAL_FANOUT_BYTES_PER_SECOND: 300, SOURCE_FANOUT_BYTES_PER_SECOND: 100, SOURCE_FANOUT_BURST_BYTES: 100 })
  l2('c')
  for (let i = 0; i < 10; i++) assert.equal(r2.publish('c', big, A), 429)
  assert.equal(r2.publish('c', Buffer.alloc(80, 'x'), B), 201)
  relay.close(); r2.close()
})

test('requests allow a burst, then only the sustained rate', () => {
  const { relay, advance } = setup()
  const admit = source => { const p = pair('k', source); const ok = relay.admit(p.req, p.res); if (ok) p.res.end(); return ok }
  let ok = 0
  for (let i = 0; i < 30; i++) if (admit(A)) ok++
  assert.equal(ok, 20)
  assert.equal(admit(B), true)
  advance(1000)
  ok = 0
  for (let i = 0; i < 30; i++) if (admit(A)) ok++
  assert.equal(ok, 5)
  // Idle entries are forgotten once their buckets would be full again (16 s at defaults).
  advance(14000); assert.equal(relay.stats().rateSources, 2)
  advance(2000); assert.equal(relay.stats().rateSources, 0)
  relay.close()
})

test('uploaded bytes are metered per source before the shared ingress budget', () => {
  const { relay, advance } = setup()
  assert.equal(relay.consumeBytes(16384, A), true)
  assert.equal(relay.consumeBytes(16384, A), true)
  assert.equal(relay.consumeBytes(1, A), false)
  assert.equal(relay.consumeBytes(16384, B), true)
  advance(500)
  assert.equal(relay.consumeBytes(16384, A), true)
  assert.equal(relay.consumeBytes(16384, A), false)
  relay.close()
})

test('the daily delivery cap fails closed and resets on the next UTC day', () => {
  const { relay, listen, data, advance, nextDay } = setup({ DAILY_FANOUT_BYTES: 100 })
  const l = listen('c')
  const body = Buffer.alloc(33, 'x') // 41-byte frame
  assert.equal(relay.publish('c', body, A), 201)
  assert.equal(relay.publish('c', body, B), 201)
  assert.equal(relay.stats().dayFanoutBytes, 82)
  assert.equal(relay.publish('c', body, B), 429)
  advance(60000)
  assert.equal(relay.publish('c', body, `203.0.113.9`), 429)
  // Listeners stay connected and keep getting heartbeats while capped.
  assert.ok(l.res.frames.includes(':heartbeat\n\n'))
  assert.equal(relay.stats().connections, 1)
  // Publishing to nobody costs nothing and is still accepted.
  assert.equal(relay.publish('empty', body, A), 201)
  nextDay()
  assert.equal(relay.stats().dayFanoutBytes, 0)
  assert.equal(relay.publish('c', body, A), 201)
  assert.equal(data(l), 3)
  relay.close()
})

test('blocklist parsing accepts addresses, ranges and channels and rejects typos', () => {
  const list = parseBlocklist('# comment\n\n198.51.100.1\n203.0.113.0/24\r\n2001:db8:1:2:3::9\n2001:db8:ff00::/40\nchannel:bad channel/üñí\n  channel:x  \n')
  assert.equal(list.entries, 6)
  assert.equal(list.source('198.51.100.1'), true)
  assert.equal(list.source('198.51.100.2'), false)
  assert.equal(list.source('203.0.113.77'), true)
  assert.equal(list.source('2001:db8:1:2::/64'), true) // a single v6 address blocks its /64
  assert.equal(list.source('2001:db8:1:3::/64'), false)
  assert.equal(list.source('2001:db8:ff12:0::/64'), true)
  assert.equal(list.source('unknown'), false)
  assert.equal(list.channel('bad channel/üñí'), true)
  assert.equal(list.channel('x'), true)
  assert.equal(list.channel('X'), false)
  assert.equal(parseBlocklist('').entries, 0)
  for (const bad of ['0.0.0.0/0', '10.0.0.0/7', '::/0', '1.2.3.4/33', 'example.com', 'channel:', '1.2.3.4 # trailing', '1.2.3.4/', Array(10002).fill('1.2.3.4').join('\n'), 'x'.repeat(1048577)]) {
    assert.throws(() => parseBlocklist(bad), /Invalid blocklist/, bad.slice(0, 30))
  }
})

test('blocking drops live connections and refuses new ones, for sources and channels', () => {
  const { relay, listen } = setup()
  const bad = listen('fine', A); const good = listen('fine', B); const onBadChannel = listen('evil', B)
  relay.setBlocklist(parseBlocklist(`${A}\nchannel:evil\n`))
  assert.equal(bad.res.destroyed, true)
  assert.equal(onBadChannel.res.destroyed, true)
  assert.equal(good.res.destroyed, undefined)
  assert.deepEqual([relay.stats().connections, relay.stats().blocklistEntries], [1, 2])
  const again = pair('fine', A)
  assert.equal(relay.admit(again.req, again.res), false); assert.equal(again.res.statusCode, 403)
  assert.equal(listen('evil', B).res.statusCode, 403)
  assert.equal(relay.publish('evil', Buffer.from('x'), B), 403)
  assert.equal(relay.publish('fine', Buffer.from('x'), B), 201)
  // A blocked flood never touches the shared request budget.
  for (let i = 0; i < 1000; i++) { const p = pair('fine', A); relay.admit(p.req, p.res) }
  const ok = pair('fine', B); assert.equal(relay.admit(ok.req, ok.res), true); ok.res.end()
  relay.setBlocklist(parseBlocklist(''))
  const back = pair('fine', A); assert.equal(relay.admit(back.req, back.res), true); back.res.end()
  relay.close()
})

function request (app, method, url, chunks = [], remoteAddress = '127.0.0.1') {
  const req = new http.IncomingMessage({ remoteAddress })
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

test('over HTTP the publisher, not the listener, is charged; and 16 KiB is the default cap', async () => {
  const app = createApp({ env: { SOURCE_FANOUT_BYTES_PER_SECOND: '40', SOURCE_FANOUT_BURST_BYTES: '40' } })
  try {
    const sub = await request(app, 'GET', '/c', [], '192.0.2.1')
    assert.equal((await request(app, 'POST', '/c', ['x'.repeat(20)], '192.0.2.2')).res.statusCode, 201)
    assert.equal((await request(app, 'POST', '/c', ['x'.repeat(20)], '192.0.2.2')).res.statusCode, 429)
    assert.equal((await request(app, 'POST', '/c', ['from the listener'], '192.0.2.1')).res.statusCode, 201)
    assert.equal((await request(app, 'POST', '/c', ['from a third'], '192.0.2.3')).res.statusCode, 201)
    assert.equal((await request(app, 'POST', '/c', ['x'.repeat(16385)], '192.0.2.4')).res.statusCode, 413)
    assert.equal(sub.res.getHeader('content-type'), 'text/event-stream; charset=utf-8')
  } finally { app.locals.relay.close() }
})

test('the blocklist file is required at startup, reloads on change, and survives a bad edit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-blocklist-'))
  const file = path.join(dir, 'blocklist.txt')
  try {
    assert.throws(() => createApp({ env: { BLOCKLIST_FILE: file } }))
    assert.throws(() => loadConfig({ BLOCKLIST_FILE: 'relative.txt' }), /Invalid BLOCKLIST_FILE/)
    fs.writeFileSync(file, '# nothing yet\n')
    const app = createApp({ env: { BLOCKLIST_FILE: file } })
    try {
      assert.equal(app.locals.reloadBlocklist(), false) // unchanged
      assert.equal((await request(app, 'POST', '/c', ['x'], '192.0.2.9')).res.statusCode, 201)
      fs.writeFileSync(file, '192.0.2.9\nchannel:nope\n')
      assert.equal(app.locals.reloadBlocklist(), true)
      const blocked = await request(app, 'POST', '/c', ['x'], '192.0.2.9')
      assert.equal(blocked.res.statusCode, 403); assert.equal(blocked.body, 'Blocked')
      assert.equal((await request(app, 'GET', '/', [], '192.0.2.9')).res.statusCode, 403)
      assert.equal((await request(app, 'GET', '/nope', [], '192.0.2.10')).res.statusCode, 403)
      assert.equal((await request(app, 'POST', '/c', ['x'], '192.0.2.10')).res.statusCode, 201)
      fs.writeFileSync(file, '192.0.2.9\nthis is not valid at all\n')
      assert.throws(() => app.locals.reloadBlocklist(), /Invalid blocklist/)
      assert.equal((await request(app, 'POST', '/c', ['x'], '192.0.2.9')).res.statusCode, 403) // previous list still enforced
      assert.equal(app.locals.relay.stats().blocklistEntries, 2)
    } finally { app.locals.relay.close() }
    const none = createApp({ env: {} })
    try { assert.equal(none.locals.reloadBlocklist(), false) } finally { none.locals.relay.close() }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
