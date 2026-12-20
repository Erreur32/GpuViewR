// The real agent/scripts/sign.mjs, run on a copy that trusts a throwaway key.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const agent = resolve(import.meta.dirname, "..");
const copy = mkdtempSync(join(tmpdir(), "gpuviewr-sign-test-"));
const at = (path: string) => join(copy, path);
after(() => rmSync(copy, { recursive: true, force: true }));

function newKey(name: string): string {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(at(name), privateKey.export({ type: "pkcs8", format: "pem" }));
  return publicKey.export({ type: "spki", format: "der" }).toString("base64");
}

const trusted = newKey("trusted.key");
newKey("foreign.key");
for (const dir of ["scripts", "src", "dist"]) mkdirSync(at(dir));
cpSync(join(agent, "scripts/sign.mjs"), at("scripts/sign.mjs"));
const source = readFileSync(join(agent, "src/updateSignature.ts"), "utf8");
writeFileSync(at("src/updateSignature.ts"), source.replace(/"MCowBQYDK2VwAyEA[^"]+"/, JSON.stringify(trusted)));
const setBundle = (code: string) => writeFileSync(at("dist/agent.mjs"), code);
const setVersion = (version: string) => writeFileSync(at("package.json"), JSON.stringify({ version, type: "module" }));
setVersion("1.2.3");
setBundle("console.log('agent')");

function run(action: string, key = "trusted.key") {
  const r = spawnSync(process.execPath, ["--no-warnings", at("scripts/sign.mjs"), action], {
    encoding: "utf8",
    env: { ...process.env, AGENT_SIGNING_KEY: at(key) },
  });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr };
}

test("prepare, sign, check", { skip: process.platform === "win32" }, () => {
  assert.deepEqual(run("pending"), { code: 0, out: "", err: "" }, "no signature file yet");
  assert.equal(run("prepare").code, 0);
  assert.equal(run("pending").out, "v1.2.3");
  assert.match(run("check").err, /no signature/);

  assert.match(run("sign", "foreign.key").err, /invalid signature/);
  assert.equal(run("pending").out, "v1.2.3", "a foreign key leaves it waiting");

  assert.equal(run("sign").code, 0);
  assert.equal(run("pending").out, "");
  assert.equal(run("check").code, 0);
  assert.deepEqual(JSON.parse(readFileSync(at("dist/agent.mjs.sig"), "utf8")), JSON.parse(readFileSync(at("signature.json"), "utf8")));
  assert.match(run("prepare").out, /signed already/);
  assert.equal(run("pending").out, "");

  setVersion("1.2.4");
  assert.match(run("check").err, /is for 1\.2\.3/);
  setVersion("1.2.3");
  setBundle("console.log('evil')");
  assert.match(run("check").err, /is for 1\.2\.3/);
  assert.equal(run("prepare").code, 0);
  setBundle("console.log('changed again')");
  assert.match(run("sign").err, /changed since/);
});
