import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheTtlMs, updateService } from './updateService.js';

const DAY = 24 * 3_600_000;
const SETTLED = { updateAvailable: false, dockerReady: true };

test('cacheTtlMs: up to date or behind keeps the configured frequency', () => {
  assert.equal(cacheTtlMs({ ...SETTLED, currentVersion: '0.11.9', latestVersion: '0.11.9' }, 24), DAY);
  assert.equal(cacheTtlMs({ currentVersion: '0.11.8', latestVersion: '0.11.9', updateAvailable: true, dockerReady: true }, 24), DAY);
  assert.equal(cacheTtlMs({ ...SETTLED, currentVersion: '0.11.9', latestVersion: null }, 24), DAY);
});

test('cacheTtlMs: running ahead of the newest tag re-checks after 10 min', () => {
  assert.equal(cacheTtlMs({ ...SETTLED, currentVersion: '0.11.9', latestVersion: '0.11.8' }, 24), 10 * 60_000);
});

test('cacheTtlMs: a release still being published re-checks after 10 min', () => {
  assert.equal(cacheTtlMs({ currentVersion: '1.0.0', latestVersion: '1.1.0', updateAvailable: true, dockerReady: false }, 24), 10 * 60_000);
});

test('dockerImageAvailable: true only once latest is that version', async (t) => {
  let digests: Record<string, string> = {};
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/token?')) return Response.json({ token: 'x' });
    const digest = digests[url.split('/').pop() as string];
    return new Response(null, digest
      ? { status: 200, headers: { 'docker-content-digest': digest } }
      : { status: 404 });
  });

  digests = { latest: 'sha256:old' };
  assert.equal(await updateService.dockerImageAvailable('1.1.0'), false, 'image missing');
  digests = { latest: 'sha256:old', '1.1.0': 'sha256:new' };
  assert.equal(await updateService.dockerImageAvailable('1.1.0'), false, 'latest not moved yet');
  digests = { latest: 'sha256:new', '1.1.0': 'sha256:new' };
  assert.equal(await updateService.dockerImageAvailable('1.1.0'), true);
  digests = {};
  assert.equal(await updateService.dockerImageAvailable('1.1.0'), false, 'nothing published');
});
