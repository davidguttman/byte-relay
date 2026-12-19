'use strict'

const net = require('node:net')

// Quotas are keyed by a "source": an IPv4 address or an IPv6 /64 (one
// subscriber network), so a single IPv6 customer cannot mint unlimited sources.
function normalize (address) {
  if (typeof address !== 'string' || address.length > 64) return null
  let value = address.trim()
  const zone = value.indexOf('%')
  if (zone !== -1) value = value.slice(0, zone)
  if (/^::ffff:/i.test(value) && net.isIPv4(value.slice(7))) value = value.slice(7)
  const family = net.isIP(value)
  if (!family) return null
  return { address: value, family: family === 4 ? 'ipv4' : 'ipv6' }
}

function prefix64 (address) {
  let value = address
  const last = value.lastIndexOf(':')
  const tail = value.slice(last + 1)
  if (tail.includes('.')) {
    const [a, b, c, d] = tail.split('.').map(Number)
    value = `${value.slice(0, last + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const [head, rest] = value.split('::')
  const left = head ? head.split(':') : []
  const right = rest ? rest.split(':') : []
  const groups = rest === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
  return groups.slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(':') + '::/64'
}

function keyOf (source) {
  if (!source) return 'unknown'
  return source.family === 'ipv4' ? source.address : prefix64(source.address)
}

// With no trusted proxies (the default) only the socket peer is used and
// X-Forwarded-For is ignored. With TRUSTED_PROXY_CIDRS, the header is honored
// only when the socket peer itself is a listed proxy, and it is read right to
// left: the first hop that is not a listed proxy is the client. Anything a
// client writes into the header sits to the left of what the proxy appended,
// so it cannot choose its own identity. A malformed hop falls back to the
// proxy's shared bucket instead of guessing.
function createSourceResolver (cidrs = []) {
  if (!cidrs.length) return req => keyOf(normalize(req.socket.remoteAddress))
  const trusted = new net.BlockList()
  for (const { address, prefix, family } of cidrs) trusted.addSubnet(address, prefix, family)
  return req => {
    const peer = normalize(req.socket.remoteAddress)
    if (!peer || !trusted.check(peer.address, peer.family)) return keyOf(peer)
    const header = req.headers['x-forwarded-for']
    if (typeof header !== 'string' || header.length > 1024) return keyOf(peer)
    const hops = header.split(',')
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = normalize(hops[i])
      if (!hop) return keyOf(peer)
      if (!trusted.check(hop.address, hop.family)) return keyOf(hop)
    }
    return keyOf(peer)
  }
}

module.exports = { createSourceResolver, normalize, keyOf }
