import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { loadCertificate } from "../../server/services/agentTls.js";
import { parseHubTargets } from "./config.js";
import { pinnedTlsOptions } from "./hubPin.js";

/** A hub with its own certificate, and what reached it. */
async function startHub() {
  const dir = mkdtempSync(join(tmpdir(), "gpvr-tls-"));
  const { key, cert, pin } = loadCertificate(dir);
  assert.equal(loadCertificate(dir).pin, pin, "the key must survive a restart");
  const seen: string[] = [];
  const server = createServer({ key, cert });
  new WebSocketServer({ server }).on("connection", (_ws, req) => seen.push(req.headers.authorization ?? ""));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const stop = () => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true });
  };
  return { url: `wss://127.0.0.1:${(server.address() as AddressInfo).port}/agent`, pin, seen, stop };
}

test("the pinned hub is accepted by IP, another key gets nothing", async () => {
  const hub = await startHub();
  const impostor = await startHub();
  try {
    const tls = await pinnedTlsOptions(hub.url, hub.pin);
    const ws = new WebSocket(hub.url, { ...tls, headers: { Authorization: "Bearer t" } });
    await once(ws, "open");
    ws.terminate();
    assert.deepEqual(hub.seen, ["Bearer t"]);

    await assert.rejects(pinnedTlsOptions(impostor.url, hub.pin), /does not match HUB_PIN/);
    // Swapped between the check and the connection.
    const late = new WebSocket(impostor.url, { ...tls, headers: { Authorization: "Bearer t" } });
    await once(late, "error");
    assert.deepEqual(impostor.seen, []);
  } finally {
    hub.stop();
    impostor.stop();
  }
});

test("parseHubTargets: pins are per hub and optional", () => {
  const pin = `${"A".repeat(43)}=`;
  const one = { HUB_URL: "wss://10.0.0.5:7511/agent", HOST_ID: "h", AGENT_TOKEN: "t" };
  assert.equal(parseHubTargets(one)[0]!.pin, null);
  assert.equal(parseHubTargets({ ...one, HUB_PIN: pin })[0]!.pin, pin);
  const two = { HUB_URLS: "wss://a/agent,wss://b/agent", HOST_IDS: "1,2", AGENT_TOKENS: "x,y", HUB_PINS: `,${pin}` };
  assert.deepEqual(parseHubTargets(two).map((t) => t.pin), [null, pin]);
});
