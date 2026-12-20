// Signature check of the bundles pushed by a hub. The private key stays
// with the owner (agent/scripts/sign.mjs), so a hub or a GitHub
// account, even taken over, can distribute an official bundle but not its
// own code.

import { createHash, createPublicKey, verify } from "node:crypto";

/** Ed25519 public keys (SPKI DER, base64) allowed to sign a bundle. Several
 *  entries make a key change possible: ship the new one before using it. */
const UPDATE_PUBLIC_KEYS: readonly string[] = [
  "MCowBQYDK2VwAyEAwi/FzqcDZexk9OrUEUcCM4QKQQSj4BQmetOSykJVYjU=",
];

/** What gets signed. Keep in sync with agent/scripts/sign.mjs. The version
 *  is part of it: a hub cannot relabel an old bundle as a new one. */
export function signedMessage(version: string, sha256: string): Buffer {
  return Buffer.from(`gpuviewr-agent-update\n${version}\n${sha256}`);
}

function parseVersion(v: string): number[] | null {
  return /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v) ? v.split(".").map(Number) : null;
}

/** True when `target` is a valid version, not older than `current`. A dev
 *  build (0.0.0-dev) is older than everything. */
export function isAllowedVersion(target: string, current: string): boolean {
  const t = parseVersion(target);
  if (!t) return false;
  const c = parseVersion(current) ?? [0, 0, 0];
  const i = t.findIndex((n, k) => n !== c[k]);
  return i === -1 || t[i]! > c[i]!;
}

export interface PushedBundle {
  bundle: Buffer;
  version: string;
  /** Base64 Ed25519 signature; empty when the hub sent none. */
  signature: string;
}

/** Why the bundle must be refused, or null when it can be installed. */
export function refusalReason(
  { bundle, version, signature }: PushedBundle,
  currentVersion: string,
  publicKeys: readonly string[] = UPDATE_PUBLIC_KEYS,
): string | null {
  if (!signature) return "the hub sent no signature (hub built without the release key?)";
  const message = signedMessage(version, createHash("sha256").update(bundle).digest("hex"));
  const sig = Buffer.from(signature, "base64");
  const signed = publicKeys.some((key) =>
    verify(null, message, createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" }), sig),
  );
  if (!signed) return "invalid signature";
  if (!isAllowedVersion(version, currentVersion)) return `version ${version} is older than ${currentVersion}`;
  return null;
}
