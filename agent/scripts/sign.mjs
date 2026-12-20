// The release signature of the agent bundle, kept in agent/signature.json and
// checked by the agents (src/updateSignature.ts). The private key never goes
// to GitHub: someone who takes over the account cannot sign.
//   prepare  dist/agent.mjs is final: ask for its signature
//   pending  print the version waiting for a signature, nothing if none
//   sign     sign it: openssl asks for the passphrase in the terminal, or
//            reads it from the file named by AGENT_SIGNING_PASS_FILE
//   check    refuse a bundle that is not the signed one, then write
//            dist/agent.mjs.sig for the hub (image build)

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { refusalReason, signedMessage } from '../src/updateSignature.ts';

// Full path: the passphrase is typed into it.
const OPENSSL = '/usr/bin/openssl';
const root = resolve(import.meta.dirname, '..');
const BUNDLE = join(root, 'dist', 'agent.mjs');
const SIGNATURE = join(root, 'signature.json');

const readBundle = () => {
  const bundle = readFileSync(BUNDLE);
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  return { bundle, version, sha256: createHash('sha256').update(bundle).digest('hex') };
};
const readSignature = () => JSON.parse(readFileSync(SIGNATURE, 'utf8'));
const save = (file, content) => writeFileSync(file, `${JSON.stringify(content, null, 2)}\n`);

/** Throws unless the agents would accept this signature. */
function assertAccepted({ bundle, version }, signature) {
  const reason = refusalReason({ bundle, version, signature }, version);
  if (reason) throw new Error(`agents would refuse it: ${reason}`);
}

function opensslSign(message) {
  const work = mkdtempSync(join(tmpdir(), 'gpuviewr-sign-'));
  try {
    const file = join(work, 'message');
    writeFileSync(file, message);
    const key = process.env.AGENT_SIGNING_KEY || join(homedir(), '.config', 'agent-signing', 'gpuviewr.key');
    // The path only: the passphrase itself never shows in the process list.
    const passFile = process.env.AGENT_SIGNING_PASS_FILE;
    const passin = passFile ? ['-passin', `file:${passFile}`] : [];
    return execFileSync(OPENSSL, ['pkeyutl', '-sign', '-rawin', '-inkey', key, ...passin, '-in', file], {
      stdio: ['inherit', 'pipe', 'inherit'],
    }).toString('base64');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const actions = {
  prepare() {
    const { version, sha256 } = readBundle();
    const current = existsSync(SIGNATURE) ? readSignature() : {};
    if (current.signature && current.version === version && current.sha256 === sha256) {
      console.log(`Agent ${version} is signed already`);
      return;
    }
    save(SIGNATURE, { version, sha256, signature: '' });
    console.log(`Agent ${version} (${sha256.slice(0, 12)}) waits for its signature`);
  },
  pending() {
    if (!existsSync(SIGNATURE)) return;
    const { version, signature } = readSignature();
    if (!signature) console.log(`v${version}`);
  },
  sign() {
    const built = readBundle();
    const { version, sha256, signature } = readSignature();
    if (signature) throw new Error('nothing waits for a signature');
    if (version !== built.version || sha256 !== built.sha256) throw new Error('the agent changed since "prepare"');
    const made = opensslSign(signedMessage(version, sha256));
    assertAccepted(built, made);
    save(SIGNATURE, { version, sha256, signature: made });
    console.log(`Agent ${version} (${sha256.slice(0, 12)}) signed`);
  },
  check() {
    const built = readBundle();
    const signed = readSignature();
    if (signed.version !== built.version || signed.sha256 !== built.sha256) {
      throw new Error(`signature.json is for ${signed.version} (${signed.sha256}), not ${built.version} (${built.sha256})`);
    }
    assertAccepted(built, signed.signature);
    save(`${BUNDLE}.sig`, signed);
    console.log(`Agent ${built.version} (${built.sha256.slice(0, 12)}): signature OK`);
  },
};

const action = process.argv[2] ?? '';
if (!Object.hasOwn(actions, action)) {
  console.error(`Usage: node agent/scripts/sign.mjs <${Object.keys(actions).join('|')}>`);
  process.exit(2);
}
try {
  actions[action]();
} catch (err) {
  console.error(`Agent signature, ${action}: ${err.message}`);
  process.exit(1);
}
