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
import { hubCertTlsOptions } from "./hubCert.js";

/** A hub with its own certificate, and the tokens that reached it. */
async function startHub() {
  const dir = mkdtempSync(join(tmpdir(), "gpvr-tls-"));
  const { key, cert, der, pin } = loadCertificate(dir);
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
  return { url: `wss://127.0.0.1:${(server.address() as AddressInfo).port}/agent`, der, seen, stop };
}

test("the hub of HUB_CERT is accepted by IP, another one never gets the token", async () => {
  const hub = await startHub();
  const impostor = await startHub();
  const options = { ...hubCertTlsOptions(hub.der), headers: { Authorization: "Bearer t" } };
  try {
    const ws = new WebSocket(hub.url, options);
    await once(ws, "open");
    ws.terminate();
    assert.deepEqual(hub.seen, ["Bearer t"]);

    const wrong = new WebSocket(impostor.url, options);
    await once(wrong, "error");
    assert.deepEqual(impostor.seen, []);
  } finally {
    hub.stop();
    impostor.stop();
  }
});

test("parseHubTargets: certificates are per hub and optional", async () => {
  const hub = await startHub();
  hub.stop();
  const one = { HUB_URL: "wss://10.0.0.5:7511/agent", HOST_ID: "h", AGENT_TOKEN: "t" };
  assert.equal(parseHubTargets(one)[0]!.tls, null);
  assert.ok(parseHubTargets({ ...one, HUB_CERT: hub.der })[0]!.tls?.ca);
  const two = { HUB_URLS: "wss://a/agent,wss://b/agent", HOST_IDS: "1,2", AGENT_TOKENS: "x,y", HUB_CERTS: `,${hub.der}` };
  assert.deepEqual(parseHubTargets(two).map((t) => t.tls !== null), [false, true]);
});
