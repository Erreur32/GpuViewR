import { test } from 'node:test';
import assert from 'node:assert/strict';
import { curlScript, hubEndpoint, windowsScript } from './hubEndpoint.js';
import { buildInstallCommands } from '../components/settings/_installCommands.js';

const lan = { protocol: 'http:', host: '10.0.0.5:7510', hostname: '10.0.0.5' };
const TLS = { port: 7511, pin: 'PIN=' };

test('LAN page: the pinned HTTPS port when open, plain http otherwise', () => {
  assert.deepEqual(hubEndpoint(TLS, lan), { url: 'https://10.0.0.5:7511', pin: 'PIN=' });
  assert.deepEqual(hubEndpoint(null, lan), { url: 'http://10.0.0.5:7510', pin: null });
});

test('behind a TLS proxy: its own certificate, no pin', () => {
  const proxy = { protocol: 'https:', host: 'gpu.example.com', hostname: 'gpu.example.com' };
  assert.deepEqual(hubEndpoint(TLS, proxy), { url: 'https://gpu.example.com', pin: null });
  assert.deepEqual(hubEndpoint(TLS, lan, true), { url: 'https://10.0.0.5:7510', pin: null });
});

test('commands carry the pin only when there is one', () => {
  assert.equal(curlScript(hubEndpoint(TLS, lan), 'install.sh'), "curl -fsSL -k --pinnedpubkey 'sha256//PIN=' https://10.0.0.5:7511/install.sh");
  assert.equal(curlScript(hubEndpoint(null, lan), 'install.sh'), 'curl -fsSL http://10.0.0.5:7510/install.sh');
  assert.match(windowsScript(hubEndpoint(TLS, lan), '-Uninstall'), /curl\.exe .*--pinnedpubkey 'sha256\/\/PIN='/);
  assert.doesNotMatch(windowsScript(hubEndpoint(null, lan), '-Uninstall'), /curl\.exe|-k /);
});

test('install commands ask for plain http only when there is nothing better', () => {
  for (const cmd of Object.values(buildInstallCommands(hubEndpoint(null, lan), 'id.code'))) assert.match(cmd, / (--allow-http|-AllowHttp)\b/);
  for (const cmd of Object.values(buildInstallCommands(hubEndpoint(TLS, lan), 'id.code'))) assert.doesNotMatch(cmd, /allow-?http/i);
});
