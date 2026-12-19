import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { isAllowedVersion, refusalReason, signedMessage } from "./updateSignature.js";

const release = generateKeyPairSync("ed25519");
const attacker = generateKeyPairSync("ed25519");
const spki = (k: KeyObject) => k.export({ type: "spki", format: "der" }).toString("base64");
const KEYS = [spki(release.publicKey)];
const bundle = Buffer.from("console.log('agent')");

function signBundle(version: string, key = release.privateKey, data = bundle): string {
  const sha256 = createHash("sha256").update(data).digest("hex");
  return sign(null, signedMessage(version, sha256), key).toString("base64");
}

test("a bundle signed by the release key is accepted, newer or same version", () => {
  assert.equal(refusalReason({ bundle, version: "0.16.1", signature: signBundle("0.16.1") }, "0.16.0", KEYS), null);
  assert.equal(refusalReason({ bundle, version: "0.16.0", signature: signBundle("0.16.0") }, "0.16.0", KEYS), null);
});

test("missing, foreign or garbage signatures are refused", () => {
  assert.match(refusalReason({ bundle, version: "1.0.0", signature: "" }, "0.16.0", KEYS) ?? "", /no signature/);
  for (const signature of [signBundle("1.0.0", attacker.privateKey), "not-base64!", "AAAA"]) {
    assert.equal(refusalReason({ bundle, version: "1.0.0", signature }, "0.16.0", KEYS), "invalid signature");
  }
});

test("a modified bundle is refused", () => {
  const other = Buffer.from("console.log('evil')");
  assert.equal(refusalReason({ bundle: other, version: "1.0.0", signature: signBundle("1.0.0") }, "0.16.0", KEYS), "invalid signature");
});

test("an old signed bundle is refused, also relabelled as newer", () => {
  const signature = signBundle("0.15.0");
  assert.match(refusalReason({ bundle, version: "0.15.0", signature }, "0.16.0", KEYS) ?? "", /older/);
  assert.equal(refusalReason({ bundle, version: "9.0.0", signature }, "0.16.0", KEYS), "invalid signature");
});

test("after a key change both keys are accepted", () => {
  const signature = signBundle("1.0.0", attacker.privateKey);
  assert.equal(refusalReason({ bundle, version: "1.0.0", signature }, "0.16.0", [...KEYS, spki(attacker.publicKey)]), null);
});

test("isAllowedVersion", () => {
  assert.equal(isAllowedVersion("0.10.0", "0.9.9"), true);
  assert.equal(isAllowedVersion("0.9.9", "0.10.0"), false);
  assert.equal(isAllowedVersion("1.0.0", "0.0.0-dev"), true);
  assert.equal(isAllowedVersion("1.0.0-rc1", "0.9.0"), false);
  assert.equal(isAllowedVersion("?", "0.9.0"), false);
});
