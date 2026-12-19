'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createSourceResolver } = require('../source')
const { loadConfig } = require('../config')

const req = (peer, xff) => ({ socket: { remoteAddress: peer }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } })
const proxies = value => loadConfig({ TRUSTED_PROXY_CIDRS: value }).TRUSTED_PROXY_CIDRS

test('without trusted proxies the socket peer is the source and XFF is ignored', () => {
  const source = createSourceResolver([])
  assert.equal(source(req('203.0.113.9', '1.2.3.4')), '203.0.113.9')
  assert.equal(source(req('::ffff:203.0.113.9')), '203.0.113.9')
  assert.equal(source(req(undefined)), 'unknown')
  assert.deepEqual(loadConfig({}).TRUSTED_PROXY_CIDRS, [])
})

test('IPv6 sources are grouped per /64 in every spelling', () => {
  const source = createSourceResolver([])
  const expected = '2001:db8:0:1::/64'
  for (const address of ['2001:db8:0:1::1', '2001:0db8:0000:0001:ffff:ffff:ffff:ffff', '2001:DB8:0:1:a::b', '2001:db8:0:1::%eth0']) {
    assert.equal(source(req(address)), expected, address)
  }
  assert.equal(source(req('2001:db8:0:2::1')), '2001:db8:0:2::/64')
  assert.equal(source(req('::1')), '0:0:0:0::/64')
  assert.equal(source(req('64:ff9b::192.0.2.33')), '64:ff9b:0:0::/64')
})

test('XFF is honored only from a listed proxy, right to left, never client-chosen', () => {
  const source = createSourceResolver(proxies('10.0.1.0/24, fd00:1::/64'))
  // Direct client that is not a proxy cannot pick an identity.
  assert.equal(source(req('198.51.100.7', '1.2.3.4')), '198.51.100.7')
  // The proxy appended the real peer on the right; the client's forgery is left of it.
  assert.equal(source(req('10.0.1.5', '1.2.3.4, 198.51.100.7')), '198.51.100.7')
  assert.equal(source(req('10.0.1.5', '198.51.100.7')), '198.51.100.7')
  // Chained trusted proxies are skipped.
  assert.equal(source(req('::ffff:10.0.1.5', '198.51.100.7, 10.0.1.9')), '198.51.100.7')
  assert.equal(source(req('fd00:1::2', '2001:db8:9:9::5')), '2001:db8:9:9::/64')
  // Missing, malformed, oversized or all-proxy headers share the proxy bucket.
  assert.equal(source(req('10.0.1.5')), '10.0.1.5')
  assert.equal(source(req('10.0.1.5', '198.51.100.7, not-an-ip')), '10.0.1.5')
  assert.equal(source(req('10.0.1.5', '10.0.1.6, 10.0.1.7')), '10.0.1.5')
  assert.equal(source(req('10.0.1.5', '1.1.1.1,'.repeat(200))), '10.0.1.5')
  assert.equal(source(req('10.0.1.5', ['1.2.3.4'])), '10.0.1.5')
})

test('trusted proxy configuration fails closed on malformed or over-broad values', () => {
  assert.deepEqual(proxies('10.0.1.5'), [{ address: '10.0.1.5', prefix: 32, family: 'ipv4' }])
  assert.deepEqual(proxies('fd00::/64'), [{ address: 'fd00::', prefix: 64, family: 'ipv6' }])
  for (const bad of ['0.0.0.0/0', '10.0.0.0/7', '::/0', '2000::/3', '10.0.0.1/33', 'fd00::/129', '10.0.0.1/', '10.0.0.1/8/8', 'proxy', '10.0.0.1,', ' ', '10.0.0.1/08', Array(18).fill('10.0.0.1').join(',')]) {
    assert.throws(() => proxies(bad), /Invalid TRUSTED_PROXY_CIDRS/, bad)
  }
})
