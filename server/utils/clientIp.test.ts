import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIpFromChain, clientKey, parseTrustedProxies } from './clientIp.js';

const LOCAL = parseTrustedProxies('loopback');

test('clientIpFromChain: the header of an undeclared peer is ignored', () => {
  assert.equal(clientIpFromChain('198.51.100.4', '1.2.3.4', LOCAL), '198.51.100.4');
  assert.equal(clientIpFromChain('172.18.0.1', '1.2.3.4', LOCAL), '172.18.0.1');
});

test('clientIpFromChain: read from the right, a forged left part is ignored', () => {
  assert.equal(clientIpFromChain('127.0.0.1', '6.6.6.6, 203.0.113.9', LOCAL), '203.0.113.9');
  assert.equal(clientIpFromChain('::ffff:127.0.0.1', undefined, LOCAL), '127.0.0.1');
  assert.equal(clientIpFromChain('127.0.0.1', '6.6.6.6, not-an-ip', LOCAL), '127.0.0.1');
  const two = parseTrustedProxies('loopback, 10.0.0.0/8');
  assert.equal(clientIpFromChain('127.0.0.1', '6.6.6.6, 203.0.113.9, 10.1.2.3', two), '203.0.113.9');
});

test('parseTrustedProxies: addresses, ranges, presets; anything else throws', () => {
  const list = parseTrustedProxies('uniquelocal, 198.51.100.4');
  assert.equal(list.check('172.18.0.1'), true);
  assert.equal(list.check('198.51.100.4'), true);
  assert.equal(list.check('198.51.100.5'), false);
  assert.equal(list.check('fd00::1', 'ipv6'), true);
  for (const bad of ['1', 'true', '10.0.0.0/33', '10.0.0.0/', '10.0.0.0/8/8', 'proxy.lan']) {
    assert.throws(() => parseTrustedProxies(bad), undefined, bad);
  }
});

test('clientKey: an IPv6 /64 is one client', () => {
  assert.equal(clientKey('2001:db8:1:2:aaaa::1'), clientKey('2001:db8:1:2:bbbb::2'));
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'));
  assert.equal(clientKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(clientKey('203.0.113.9'), '203.0.113.9');
});
