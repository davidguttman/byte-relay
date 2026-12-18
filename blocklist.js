'use strict'

const net = require('node:net')

const MAX_ENTRIES = 10000
const MAX_BYTES = 1048576

// One entry per line. "#" starts a comment. An entry is an address, a CIDR, or
// "channel:<name>" (the rest of the line, exactly as it appears in the URL
// after decoding). IPv6 entries narrower than /64 are widened to /64, because
// that is the unit the relay identifies sources by.
function parseBlocklist (text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) throw new Error('Invalid blocklist')
  const sources = new net.BlockList()
  const channels = new Set()
  let entries = 0
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (++entries > MAX_ENTRIES) throw new Error('Invalid blocklist')
    if (line.startsWith('channel:')) {
      const name = line.slice(8)
      if (!name) throw new Error('Invalid blocklist')
      channels.add(name)
      continue
    }
    const [address, bits, extra] = line.split('/')
    const family = net.isIP(address)
    if (!family || extra !== undefined || (bits !== undefined && !/^(0|[1-9]\d{0,2})$/.test(bits))) throw new Error('Invalid blocklist')
    const width = family === 4 ? 32 : 128
    let prefix = bits === undefined ? width : Number(bits)
    // Refuse ranges broad enough to be a typo that takes the service down.
    if (prefix > width || prefix < (family === 4 ? 8 : 16)) throw new Error('Invalid blocklist')
    if (family === 6 && prefix > 64) prefix = 64
    sources.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6')
  }
  return {
    entries,
    channel: name => channels.has(name),
    // `key` is a relay source key: an IPv4 address or "<prefix>::/64".
    source (key) {
      const address = key.endsWith('::/64') ? key.slice(0, -3) : key
      const family = net.isIP(address)
      return family !== 0 && sources.check(address, family === 4 ? 'ipv4' : 'ipv6')
    }
  }
}

const empty = Object.freeze({ entries: 0, channel: () => false, source: () => false })

module.exports = { parseBlocklist, empty }
