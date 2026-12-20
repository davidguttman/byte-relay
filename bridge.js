'use strict'

const { randomBytes } = require('node:crypto')

// One Redis pub/sub channel carries every message between relay processes.
// It exists for the minute during a deploy when two containers are both
// serving: a message published to one reaches listeners on the other.
const CHANNEL = 'bouncebyte:v1'

// The bridge is strictly optional at runtime. Each process always delivers to
// its own listeners directly; Redis is only how it reaches the other process.
// If Redis is unreachable nothing is queued and nothing fails: the relay
// behaves exactly as it does with no bridge configured.
function createBridge ({ url, onMessage, maxKeyBytes, maxBodyBytes, createClient, log = console.error }) {
  const id = randomBytes(8).toString('hex')
  const factory = createClient || require('@redis/client').createClient
  const options = {
    url,
    disableOfflineQueue: true, // never buffer messages for a Redis that is away
    socket: { connectTimeout: 5000, reconnectStrategy: retries => Math.min(5000, 250 * 2 ** Math.min(retries, 5)) }
  }
  const pub = factory(options)
  const sub = factory(options)
  let closed = false
  let up = null
  function report () {
    const now = Boolean(pub.isReady && sub.isReady)
    if (now === up) return
    up = now
    // Fixed text only: the URL holds a password and messages hold user data.
    log(now ? 'Bridge connected' : 'Bridge unavailable; delivering locally only')
  }
  for (const client of [pub, sub]) {
    client.on('error', report) // a listener is required, or the client throws
    client.on('ready', report)
    client.on('end', report)
    client.on('reconnecting', report)
  }

  function receive (raw) {
    let message
    try { message = JSON.parse(raw) } catch { return }
    if (!message || typeof message !== 'object' || message.i === id) return
    const { k: key, b: text, s: source } = message
    if (typeof key !== 'string' || !key || Buffer.byteLength(key) > maxKeyBytes) return
    if (typeof text !== 'string') return
    const body = Buffer.from(text, 'utf8')
    if (body.length > maxBodyBytes) return
    try { onMessage({ key, body, source: typeof source === 'string' && source.length <= 64 ? source : undefined }) } catch {}
  }

  async function connect (client, after) {
    try { await client.connect(); if (after) await after() } catch { report() }
  }
  connect(pub)
  connect(sub, () => sub.subscribe(CHANNEL, receive))

  return {
    id,
    isUp: () => Boolean(pub.isReady && sub.isReady),
    // Bodies are delivered as UTF-8 text anyway, so they travel as text.
    send (key, body, source) {
      if (closed || !pub.isReady) return false
      try {
        pub.publish(CHANNEL, JSON.stringify({ i: id, k: key, s: source, b: body.toString('utf8') })).catch(report)
        return true
      } catch { return false }
    },
    close () {
      if (closed) return
      closed = true
      for (const client of [pub, sub]) { try { client.destroy() } catch {} }
    }
  }
}

module.exports = { createBridge, CHANNEL }
