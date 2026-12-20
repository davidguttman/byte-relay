'use strict'

const { performance } = require('node:perf_hooks')
const { encodeData } = require('./ssestream')
const { createSourceResolver } = require('./source')
const blocklist = require('./blocklist')

const messages = {
  400: 'Bad request', 403: 'Blocked', 404: 'Not found', 405: 'Method not allowed',
  408: 'Request timeout', 413: 'Payload too large', 415: 'Unsupported content encoding',
  429: 'Rate or capacity limit exceeded', 500: 'Internal server error', 503: 'Service unavailable'
}
function reject (res, status) {
  if (res.destroyed || res.writableEnded) return
  if (res.headersSent) { res.destroy(); return }
  res.statusCode = status
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Connection', 'close')
  if (status === 429) res.setHeader('Retry-After', '1')
  res.end(messages[status] || messages[500])
}

function createRelay (config, clock = {}) {
  const now = clock.now || (() => performance.now())
  const today = clock.day || (() => Math.floor(Date.now() / 86400000)) // UTC day number
  const channels = new Map()
  const sources = new Map()
  const rates = new Map()
  const connections = new Set()
  const requests = new Set()
  let closed = false
  let blocked = blocklist.empty
  let bridge = null
  let day = today()
  let dayBytes = 0
  // A bucket holds at most `capacity` tokens (the burst) and refills at
  // `perSecond`. With one argument the burst is one second's worth.
  function bucket (capacity, perSecond = capacity) { return { capacity, perSecond, tokens: capacity, at: now() } }
  const globalRate = bucket(config.GLOBAL_REQUESTS_PER_SECOND)
  const ingress = bucket(config.GLOBAL_BODY_BYTES_PER_SECOND)
  const egress = bucket(config.GLOBAL_FANOUT_BYTES_PER_SECOND)
  function refresh (b) {
    const time = now()
    b.tokens = Math.min(b.capacity, b.tokens + Math.max(0, time - b.at) * b.perSecond / 1000)
    b.at = time
  }
  function take (b, amount) {
    refresh(b)
    if (amount > b.tokens) return false
    b.tokens -= amount
    return true
  }
  // All-or-nothing across several buckets, so a request refused by one budget
  // does not drain another.
  function takeAll (pairs) {
    for (const [b, amount] of pairs) { refresh(b); if (amount > b.tokens) return false }
    for (const [b, amount] of pairs) b.tokens -= amount
    return true
  }

  // Per-source budgets: requests, uploaded bytes, and delivered bytes (a
  // publisher is charged its message size times the number of listeners).
  const requestBurst = Math.max(config.REQUEST_BURST_PER_SOURCE, config.REQUESTS_PER_SOURCE_PER_SECOND)
  const bodyBurst = Math.max(config.SOURCE_BODY_BYTES_PER_SECOND, config.MAX_BODY_BYTES)
  const fanoutBurst = Math.max(config.SOURCE_FANOUT_BURST_BYTES, config.SOURCE_FANOUT_BYTES_PER_SECOND)
  // An idle entry is forgotten once every bucket in it would be full again.
  const rateTtl = 1000 * Math.max(
    requestBurst / config.REQUESTS_PER_SOURCE_PER_SECOND,
    bodyBurst / config.SOURCE_BODY_BYTES_PER_SECOND,
    fanoutBurst / config.SOURCE_FANOUT_BYTES_PER_SECOND)
  function pruneRates () {
    const time = now()
    for (const [source, rate] of rates) if (time - rate.seen >= rateTtl) rates.delete(source)
  }
  function rateOf (source) {
    let rate = rates.get(source)
    if (!rate) {
      if (rates.size >= config.MAX_RATE_SOURCES) pruneRates()
      if (rates.size >= config.MAX_RATE_SOURCES) return null
      rate = {
        requests: bucket(requestBurst, config.REQUESTS_PER_SOURCE_PER_SECOND),
        body: bucket(bodyBurst, config.SOURCE_BODY_BYTES_PER_SECOND),
        fanout: bucket(fanoutBurst, config.SOURCE_FANOUT_BYTES_PER_SECOND),
        seen: now()
      }
      rates.set(source, rate)
    }
    rate.seen = now()
    return rate
  }
  const resolveSource = createSourceResolver(config.TRUSTED_PROXY_CIDRS)
  function sourceOf (req) { return req.relaySource || (req.relaySource = resolveSource(req)) }
  function sourceState (source) {
    if (!sources.has(source)) sources.set(source, { connections: 0, requests: 0 })
    return sources.get(source)
  }
  function pruneSource (source, state) { if (!state.connections && !state.requests) sources.delete(source) }

  function admit (req, res) {
    if (closed) { reject(res, 503); return false }
    const source = sourceOf(req)
    // Blocked sources are refused before they can spend anyone's budget.
    if (blocked.source(source)) { reject(res, 403); return false }
    if (!take(globalRate, 1)) { reject(res, 429); return false }
    const rate = rateOf(source)
    if (!rate || !take(rate.requests, 1)) { reject(res, 429); return false }
    const state = sources.get(source)
    if (requests.size >= config.MAX_REQUESTS || (state && state.requests >= config.MAX_REQUESTS_PER_SOURCE)) {
      reject(res, 429); return false
    }
    const current = sourceState(source)
    current.requests++
    const ticket = { started: now(), res, release }
    requests.add(ticket)
    function release () {
      if (!requests.delete(ticket)) return
      current.requests--
      pruneSource(source, current)
      req.off('aborted', release); req.off('error', release); req.off('close', requestClosed)
      res.off('close', release); res.off('finish', release); res.off('error', release)
    }
    function requestClosed () { if (!req.complete) { release(); if (!res.destroyed) res.destroy() } }
    req.once('aborted', release); req.once('error', release); req.once('close', requestClosed)
    res.once('close', release); res.once('finish', release); res.once('error', release)
    req.releaseAdmission = release
    return true
  }

  function subscribe (req, res) {
    if (closed) { reject(res, 503); return }
    const key = req.params.key
    const source = sourceOf(req)
    if (blocked.channel(key) || blocked.source(source)) { reject(res, 403); return }
    const state = sources.get(source)
    if (connections.size >= config.MAX_CONNECTIONS ||
      (state && state.connections >= config.MAX_CONNECTIONS_PER_SOURCE) ||
      (channels.get(key)?.size || 0) >= config.MAX_CONNECTIONS_PER_CHANNEL) {
      reject(res, 429); return
    }
    const current = sourceState(source)
    current.connections++
    let backpressured = false
    const client = { req, res, key, source, started: now(), heartbeat: now(), cleanup, send }
    connections.add(client)
    if (!channels.has(key)) channels.set(key, new Set())
    channels.get(key).add(client)
    function cleanup () {
      if (!connections.delete(client)) return
      const members = channels.get(key)
      members.delete(client)
      if (!members.size) channels.delete(key)
      current.connections--
      pruneSource(source, current)
      req.off('aborted', disconnect); req.off('error', disconnect); req.off('close', requestClosed)
      res.off('close', disconnect); res.off('error', disconnect); res.off('finish', disconnect)
      res.off('drain', drained)
    }
    function disconnect () { cleanup(); if (!res.destroyed) res.destroy() }
    function drained () { backpressured = false }
    function send (frame, bytes = Buffer.byteLength(frame)) {
      if (!connections.has(client)) return
      // A false write already accepted this frame; auto-corking can produce it
      // even for healthy readers. Let Node drain that one bounded backlog, but
      // disconnect on another send while blocked instead of queueing more data.
      if (res.destroyed || res.writableEnded || backpressured ||
        res.writableLength + bytes > config.MAX_BACKLOG_BYTES) { disconnect(); return }
      try { backpressured = !res.write(frame) } catch { disconnect() }
    }
    function requestClosed () { if (!req.complete) disconnect() }
    req.once('aborted', disconnect); req.once('error', disconnect); req.once('close', requestClosed)
    res.once('close', disconnect); res.once('error', disconnect); res.once('finish', disconnect)
    res.on('drain', drained)
    req.releaseAdmission?.()
    try {
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache, no-transform')
      res.setHeader('Connection', 'keep-alive')
      res.setHeader('X-Accel-Buffering', 'no')
      res.flushHeaders()
      send(':ok\n\n')
    } catch { disconnect() }
  }

  // `source` is the publisher's source key. The HTTP layer always passes it.
  function publish (key, body, source) {
    if (closed) return 503
    if (blocked.channel(key)) return 403
    if (body.length > config.MAX_BODY_BYTES) return 413
    const status = fanout(key, body, source)
    // Only messages this process accepted are offered to the other process,
    // which applies its own budgets before delivering to its own listeners.
    if (status === 201 && bridge) bridge(key, body, source)
    return status
  }

  // A message accepted by another relay process. Over budget here means it is
  // dropped here; the publisher already has its answer from the other process.
  function deliverRemote ({ key, body, source }) {
    if (closed || blocked.channel(key) || (source !== undefined && blocked.source(source))) return
    if (body.length > config.MAX_BODY_BYTES) return
    fanout(key, body, source)
  }

  function fanout (key, body, source) {
    const members = channels.get(key)
    if (!members?.size) return 201
    const frame = encodeData(body) // Once, not once per subscriber.
    const bytes = Buffer.byteLength(frame)
    const cost = bytes * members.size
    if (today() !== day) { day = today(); dayBytes = 0 }
    if (dayBytes + cost > config.DAILY_FANOUT_BYTES) return 429
    const budgets = [[egress, cost]]
    if (source !== undefined) {
      const rate = rateOf(source)
      if (!rate) return 429
      budgets.unshift([rate.fanout, cost])
    }
    if (!takeAll(budgets)) return 429
    dayBytes += cost
    for (const client of members) client.send(frame, bytes)
    return 201
  }

  function consumeBytes (bytes, source) {
    const budgets = [[ingress, bytes]]
    if (source !== undefined) {
      const rate = rateOf(source)
      if (!rate) return false
      budgets.unshift([rate.body, bytes])
    }
    return takeAll(budgets)
  }

  // Replaces the blocklist and drops anything already connected that it covers.
  function setBlocklist (next) {
    blocked = next || blocklist.empty
    for (const client of connections) {
      if (blocked.channel(client.key) || blocked.source(client.source)) { client.cleanup(); client.res.destroy() }
    }
  }

  const interval = (clock.setInterval || setInterval)(() => {
    pruneRates()
    const time = now()
    for (const ticket of requests) {
      if (time - ticket.started >= config.BODY_TIMEOUT_MS) { reject(ticket.res, 408); ticket.release() }
    }
    for (const client of connections) {
      if (time - client.started >= config.MAX_CONNECTION_MS) {
        client.cleanup(); client.res.destroy()
      } else if (time - client.heartbeat >= config.HEARTBEAT_MS) {
        client.heartbeat = time
        if (take(egress, 12)) client.send(':heartbeat\n\n', 12)
      }
    }
  }, Math.min(1000, config.HEARTBEAT_MS, config.MAX_CONNECTION_MS, config.BODY_TIMEOUT_MS))
  interval.unref?.()

  return {
    admit, subscribe, publish, deliverRemote, consumeBytes, setBlocklist, sourceOf,
    setBridge (send) { bridge = send },
    stats: () => ({ connections: connections.size, channels: channels.size, sources: sources.size, requests: requests.size, rateSources: rates.size, blocklistEntries: blocked.entries, dayFanoutBytes: today() === day ? dayBytes : 0 }),
    close () {
      closed = true
      ;(clock.clearInterval || clearInterval)(interval)
      for (const client of connections) { client.cleanup(); client.res.destroy() }
      for (const ticket of requests) { reject(ticket.res, 503); ticket.release() }
      rates.clear()
    }
  }
}
module.exports = { createRelay, reject }
