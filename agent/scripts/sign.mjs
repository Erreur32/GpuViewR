// Signs dist/agent.mjs for hub-pushed updates, checked by
// agent/src/updateSignature.ts. Usage: node scripts/sign.mjs <key.pem>
// Writes dist/agent.mjs.sig: { version, sha256, signature }.

import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const keyFile = process.argv[2];
if (!keyFile) throw new Error('Usage: node scripts/sign.mjs <private-key.pem>');

const file = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const { version } = JSON.parse(readFileSync(file('package.json'), 'utf8'));
const key = createPrivateKey(readFileSync(keyFile));
if (key.asymmetricKeyType !== 'ed25519') throw new Error('The signing key must be Ed25519');

const bundle = readFileSync(file('dist/agent.mjs'));
// A key the agents don't know would make them refuse every update.
const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
if (!bundle.includes(publicKey)) throw new Error('This key is not in UPDATE_PUBLIC_KEYS (src/updateSignature.ts)');

const sha256 = createHash('sha256').update(bundle).digest('hex');
// Keep in sync with signedMessage() in src/updateSignature.ts.
const signature = sign(null, Buffer.from(`gpuviewr-agent-update\n${version}\n${sha256}`), key).toString('base64');
writeFileSync(file('dist/agent.mjs.sig'), JSON.stringify({ version, sha256, signature }));
console.log(`Signed agent ${version} (${sha256.slice(0, 12)})`);
