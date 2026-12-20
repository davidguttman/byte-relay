'use strict'

const net = require('node:net')

// Explicit upper bounds prevent accidental effectively-unlimited deployments.
const limits = {
  PORT: [3000, 65535],
  MAX_KEY_BYTES: [256, 4096],
  MAX_BODY_BYTES: [16384, 1048576],
  MAX_CONNECTIONS: [1000, 10000],
  MAX_CONNECTIONS_PER_SOURCE: [20, 10000],
  MAX_CONNECTIONS_PER_CHANNEL: [20, 10000],
  MAX_REQUESTS: [100, 1000],
  MAX_REQUESTS_PER_SOURCE: [10, 1000],
  GLOBAL_REQUESTS_PER_SECOND: [200, 10000],
  REQUESTS_PER_SOURCE_PER_SECOND: [5, 1000],
  REQUEST_BURST_PER_SOURCE: [20, 1000],
  SOURCE_BODY_BYTES_PER_SECOND: [32768, 104857600],
  SOURCE_FANOUT_BYTES_PER_SECOND: [65536, 1073741824],
  SOURCE_FANOUT_BURST_BYTES: [1048576, 1073741824],
  MAX_RATE_SOURCES: [10000, 100000],
  GLOBAL_BODY_BYTES_PER_SECOND: [1048576, 104857600],
  GLOBAL_FANOUT_BYTES_PER_SECOND: [8388608, 1073741824],
  // 50 GiB a day by default; resets at 00:00 UTC and on restart.
  DAILY_FANOUT_BYTES: [53687091200, 10995116277760],
  MAX_BACKLOG_BYTES: [524288, 8388608],
  HEARTBEAT_MS: [15000, 60000],
  MAX_CONNECTION_MS: [300000, 3600000],
  BODY_TIMEOUT_MS: [10000, 60000],
  HEADERS_TIMEOUT_MS: [10000, 60000]
}

// Reverse proxies whose X-Forwarded-For is believed. Empty means none. Each
// entry is an address or CIDR. Broad ranges are refused: this must name the
// proxy, not "the internet".
function parseTrustedProxies (value) {
  if (value === undefined || value === '') return Object.freeze([])
  const fail = () => { throw new Error('Invalid TRUSTED_PROXY_CIDRS: expected up to 16 comma-separated addresses or CIDRs (IPv4 /8 or longer, IPv6 /32 or longer)') }
  if (typeof value !== 'string' || value.length > 1024) fail()
  const entries = value.split(',').map(entry => entry.trim())
  if (entries.length > 16) fail()
  return Object.freeze(entries.map(entry => {
    const [address, bits, extra] = entry.split('/')
    const family = net.isIP(address)
    if (!family || extra !== undefined) fail()
    const width = family === 4 ? 32 : 128
    if (bits !== undefined && !/^(0|[1-9]\d{0,2})$/.test(bits)) fail()
    const prefix = bits === undefined ? width : Number(bits)
    if (prefix > width || prefix < (family === 4 ? 8 : 32)) fail()
    return Object.freeze({ address, prefix, family: family === 4 ? 'ipv4' : 'ipv6' })
  }))
}

// Optional path to a blocklist file (see blocklist.js). Re-read when it changes.
function parsePath (value) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string' || value.length > 1024 || !value.startsWith('/') || value.includes('\0')) throw new Error('Invalid BLOCKLIST_FILE: expected an absolute path')
  return value
}

// Optional Redis used only to pass messages between two relay processes that
// overlap during a deploy. The value contains a password: never log it.
function parseRedis (value) {
  if (value === undefined || value === '') return ''
  let url
  try { url = new URL(value) } catch { throw new Error('Invalid REDIS_URL: expected redis:// or rediss://') }
  if (!/^rediss?:$/.test(url.protocol) || !url.hostname || value.length > 2048) throw new Error('Invalid REDIS_URL: expected redis:// or rediss://')
  return value
}

// Public origin shown in the documentation pages' examples.
function parseOrigin (value) {
  if (value === undefined || value === '') return 'https://bouncebyte.dev'
  let url
  try { url = new URL(value) } catch { throw new Error('Invalid SITE_ORIGIN: expected an http(s) origin') }
  if (!/^https?:$/.test(url.protocol) || url.origin !== value || value.length > 255) throw new Error('Invalid SITE_ORIGIN: expected an http(s) origin')
  return value
}

// Optional abuse/contact address shown on the documentation pages.
function parseContact (value) {
  if (value === undefined || value === '') return ''
  if (typeof value !== 'string' || value.length > 254 || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value)) {
    throw new Error('Invalid SITE_CONTACT: expected an email address')
  }
  return value
}

function loadConfig (env = process.env) {
  const config = {}
  for (const [name, [fallback, max]] of Object.entries(limits)) {
    const value = env[name] === undefined ? String(fallback) : env[name]
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) {
      throw new Error(`Invalid ${name}: expected integer between 1 and ${max}`)
    }
    config[name] = Number(value)
  }
  config.TRUSTED_PROXY_CIDRS = parseTrustedProxies(env.TRUSTED_PROXY_CIDRS)
  config.BLOCKLIST_FILE = parsePath(env.BLOCKLIST_FILE)
  config.REDIS_URL = parseRedis(env.REDIS_URL)
  config.SITE_ORIGIN = parseOrigin(env.SITE_ORIGIN)
  config.SITE_CONTACT = parseContact(env.SITE_CONTACT)
  return Object.freeze(config)
}

module.exports = { loadConfig }
