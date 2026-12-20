'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const http = require('node:http')
const { createApp } = require('../app')
const { createBridge, CHANNEL } = require('../bridge')
const { loadConfig } = require('../config')
const { parseBlocklist } = require('../blocklist')

// An in-memory stand-in for Redis pub/sub shared by every fake client made from it.
function fakeRedis () {
  const listeners = new Set(); const clients = []; const seenOptions = []
  const bus = { up: true, published: [], clients, seenOptions }
  bus.createClient = options => {
    seenOptions.push(options)
    const client = new EventEmitter()
    Object.assign(client, {
      isReady: false,
      destroyed: false,
      async connect () { if (!bus.up) throw new Error('ECONNREFUSED'); client.isReady = true; client.emit('ready') },
      async subscribe (channel, fn) { assert.equal(channel, CHANNEL); client.listener = fn; listeners.add(fn) },
      async publish (channel, payload) {
        if (bus.failPublish) throw new Error('socket closed')
        bus.published.push(payload)
        for (const fn of [...listeners]) fn(payload)
      },
      destroy () { client.destroyed = true; client.isReady = false; listeners.delete(client.listener) }
    })
    clients.push(client)
    return client
  }
  bus.inject = payload => { for (const fn of [...listeners]) fn(payload) }
  bus.drop = () => { for (const c of clients) { c.isReady = false; c.emit('reconnecting') } }
  return bus
}
function request (app, method, url, chunks = [], remoteAddress = '192.0.2.1') {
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
  return new Promise(resolve => setImmediate(() => setImmediate(() => resolve({ res, text: () => Buffer.concat(output).toString() }))))
}
const tick = () => new Promise(resolve => setImmediate(resolve))
async function pair (env = {}, bus = fakeRedis()) {
  const make = () => createApp({ env: { REDIS_URL: 'redis://default:hunter2@redis.internal:6379/0', ...env }, createRedisClient: bus.createClient })
  const a = make(); const b = make()
  await tick(); await tick()
  return { a, b, bus, close () { for (const app of [a, b]) { app.locals.bridge.close(); app.locals.relay.close() } } }
}

test('a message published to one process reaches listeners on the other exactly once', async () => {
  const { a, b, bus, close } = await pair()
  try {
    assert.equal(a.locals.bridge.isUp(), true)
    const onA = await request(a, 'GET', '/room')
    const onB = await request(b, 'GET', '/room')
    assert.equal((await request(b, 'POST', '/room', ['héllo\nwörld'], '192.0.2.7')).res.statusCode, 201)
    await tick()
    for (const listener of [onA, onB]) assert.equal(listener.text(), ':ok\n\ndata: héllo\ndata: wörld\n\n')
    assert.equal((await request(a, 'POST', '/room', ['second'])).res.statusCode, 201)
    await tick()
    for (const listener of [onA, onB]) assert.equal(listener.text().match(/data: second/g).length, 1)
    assert.equal(bus.published.length, 2)
    // Nobody listening anywhere is still accepted and still offered to the other side.
    assert.equal((await request(a, 'POST', '/empty', ['x'])).res.statusCode, 201)
    assert.equal(bus.published.length, 3)
  } finally { close() }
})

test('without Redis the relay behaves exactly as if no bridge were configured', async () => {
  const bus = fakeRedis(); bus.up = false
  const logs = []; const original = console.error; console.error = line => logs.push(line)
  try {
    const { a, close } = await pair({}, bus)
    try {
      assert.equal(a.locals.bridge.isUp(), false)
      const listener = await request(a, 'GET', '/room')
      assert.equal((await request(a, 'POST', '/room', ['local'])).res.statusCode, 201)
      assert.match(listener.text(), /data: local/)
      assert.equal(bus.published.length, 0) // nothing queued for later
    } finally { close() }
    // Dropping mid-run, and a publish that rejects, are both swallowed.
    const live = await pair()
    try {
      live.bus.failPublish = true
      assert.equal((await request(live.a, 'POST', '/room', ['x'])).res.statusCode, 201)
      await tick()
      live.bus.drop()
      assert.equal(live.a.locals.bridge.send('room', Buffer.from('x'), '192.0.2.1'), false)
      assert.equal((await request(live.a, 'POST', '/room', ['y'])).res.statusCode, 201)
    } finally { live.close() }
  } finally { console.error = original }
  assert.ok(logs.includes('Bridge unavailable; delivering locally only'))
  assert.ok(logs.includes('Bridge connected'))
  for (const line of logs) assert.doesNotMatch(String(line), /hunter2|redis:\/\/|ECONNREFUSED/)
})

test('messages from the other process are validated and obey this process\'s blocklist and budgets', async () => {
  const { a, b, bus, close } = await pair({ SOURCE_FANOUT_BYTES_PER_SECOND: '40', SOURCE_FANOUT_BURST_BYTES: '40', MAX_BODY_BYTES: '64', MAX_KEY_BYTES: '16' })
  try {
    const listener = await request(a, 'GET', '/room')
    const count = () => (listener.text().match(/data:/g) || []).length
    for (const bad of ['not json', 'null', '[]', '{}', JSON.stringify({ i: 'x', k: 'room' }), JSON.stringify({ i: 'x', k: '', b: 'x' }), JSON.stringify({ i: 'x', k: 'k'.repeat(17), b: 'x' }), JSON.stringify({ i: 'x', k: 'room', b: 'x'.repeat(65) }), JSON.stringify({ i: 'x', k: 'room', b: 5 }), JSON.stringify({ i: a.locals.bridge.id, k: 'room', b: 'own echo' })]) bus.inject(bad)
    assert.equal(count(), 0)
    bus.inject(JSON.stringify({ i: 'other', k: 'room', b: 'ok', s: '198.51.100.9' }))
    assert.equal(count(), 1)
    // The receiving process charges the publisher's delivery budget itself.
    bus.inject(JSON.stringify({ i: 'other', k: 'room', b: 'x'.repeat(20), s: '198.51.100.9' }))
    bus.inject(JSON.stringify({ i: 'other', k: 'room', b: 'x'.repeat(20), s: '198.51.100.9' }))
    assert.equal(count(), 2)
    // A message refused by the sender's own budget is never offered to the other side.
    const before = bus.published.length
    const sub = await request(b, 'GET', '/busy', [], '192.0.2.50')
    assert.equal((await request(b, 'POST', '/busy', ['x'.repeat(30)], '192.0.2.9')).res.statusCode, 201)
    assert.equal((await request(b, 'POST', '/busy', ['x'.repeat(30)], '192.0.2.9')).res.statusCode, 429)
    assert.equal(bus.published.length, before + 1)
    assert.ok(sub.text().includes('data:'))
    // Blocked channels and sources are dropped on arrival.
    a.locals.relay.setBlocklist(parseBlocklist('channel:room2\n203.0.113.5\n'))
    const l2 = await request(a, 'GET', '/other')
    bus.inject(JSON.stringify({ i: 'other', k: 'room2', b: 'x' }))
    bus.inject(JSON.stringify({ i: 'other', k: 'other', b: 'from blocked', s: '203.0.113.5' }))
    bus.inject(JSON.stringify({ i: 'other', k: 'other', b: 'fine', s: '203.0.113.6' }))
    assert.equal(l2.text(), ':ok\n\ndata: fine\n\n')
  } finally { close() }
})

test('bridge client options never queue offline, and close destroys both connections', async () => {
  const bus = fakeRedis()
  const bridge = createBridge({ url: 'redis://h:6379', onMessage () {}, maxKeyBytes: 256, maxBodyBytes: 16384, createClient: bus.createClient, log () {} })
  await tick(); await tick()
  assert.equal(bus.clients.length, 2)
  for (const options of bus.seenOptions) {
    assert.equal(options.disableOfflineQueue, true)
    assert.ok(options.socket.reconnectStrategy(0) >= 250)
    assert.ok(options.socket.reconnectStrategy(1000) <= 5000)
  }
  assert.equal(bridge.send('k', Buffer.from('x')), true)
  bridge.close(); bridge.close()
  assert.deepEqual(bus.clients.map(c => c.destroyed), [true, true])
  assert.equal(bridge.send('k', Buffer.from('x')), false)
})

test('REDIS_URL is optional and validated; no bridge exists without it', () => {
  assert.equal(loadConfig({}).REDIS_URL, '')
  for (const bad of ['localhost:6379', 'http://redis:6379', 'redis://', 'redis:///0']) assert.throws(() => loadConfig({ REDIS_URL: bad }), /Invalid REDIS_URL/, bad)
  assert.equal(loadConfig({ REDIS_URL: 'rediss://default:pw@host:6380/1' }).REDIS_URL, 'rediss://default:pw@host:6380/1')
  const app = createApp({ env: {} })
  try { assert.equal(app.locals.bridge, undefined) } finally { app.locals.relay.close() }
})
