import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Encode, newRecoveryCodes, newTotpSecret, normalizeRecoveryCode, stepAt, totpCode, verifyTotp } from './totp.js';

const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

test('totpCode: matches the RFC 6238 test vectors (last 6 digits)', () => {
  assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']] as const) {
    assert.equal(totpCode(RFC_SECRET, stepAt(seconds * 1000)), code);
  }
});

test('verifyTotp: one step of drift either way, each code once, no other shape', () => {
  const now = 1_700_000_000_000;
  const step = stepAt(now);
  for (const s of [step - 1, step, step + 1]) assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, s), null, now), s);
  for (const s of [step - 2, step + 2]) assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, s), null, now), null);
  assert.equal(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step), step, now), null);
  for (const bad of ['', '12345', '1234567', 'abcdef']) assert.equal(verifyTotp(RFC_SECRET, bad, null, now), null);
  // A secret that could not be decrypted must never match anything.
  assert.equal(verifyTotp('', totpCode('', step), null, now), null);
});

test('secrets are 160 bits, recovery codes are distinct and read back loosely', () => {
  assert.match(newTotpSecret(), /^[A-Z2-7]{32}$/);
  const codes = newRecoveryCodes();
  assert.equal(new Set(codes).size, 10);
  assert.match(codes[0], /^[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{2}$/);
  assert.equal(normalizeRecoveryCode(` ${codes[0].toUpperCase().replaceAll('-', ' ')} `), codes[0].replaceAll('-', ''));
  assert.equal(normalizeRecoveryCode('123456'), null);
});
