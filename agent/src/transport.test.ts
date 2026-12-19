import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { createTransport } from "./transport.js";
import { loadConfig } from "./config.js";

const TOKEN = "fixture-token-not-secret";
const HOST_ID = "fixture-host";

/** Starts a fake hub, runs an agent against it until `done` resolves. */
async function withHub(
  headerAuth: boolean,
  onRequest: (req: IncomingMessage) => boolean,
  done: (wss: WebSocketServer) => Promise<void>,
): Promise<void> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  if (headerAuth) wss.on("headers", (h) => h.push("X-GpuViewR-Auth: header"));
  wss.on("connection", (ws, req) => {
    if (onRequest(req)) ws.send(JSON.stringify({ type: "welcome", hub_version: "t", protocol_ver: 1 }));
    else ws.close(4001, "Unauthorized");
  });
  await once(wss, "listening");
  const { port } = wss.address() as AddressInfo;
  Object.assign(process.env, { HUB_URL: `ws://127.0.0.1:${port}/agent`, HOST_ID, AGENT_TOKEN: TOKEN });
  const transport = createTransport(loadConfig());
  transport.start();
  try {
    await done(wss);
  } finally {
    transport.stop();
    for (const c of wss.clients) c.terminate();
    wss.close();
  }
}

/** Resolves with the first hello frame any connection sends. */
function firstHello(wss: WebSocketServer): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as Record<string, unknown>;
        if (frame.type === "hello") resolve(frame);
      });
    });
  });
}

test("token goes in the headers, never in the URL", async () => {
  const urls: string[] = [];
  await withHub(
    true,
    (req) => {
      urls.push(req.url ?? "");
      return req.headers.authorization === `Bearer ${TOKEN}` && req.headers["x-gpuviewr-host"] === HOST_ID;
    },
    async (wss) => {
      const hello = await firstHello(wss);
      assert.equal((hello.capabilities as { hub_updates?: boolean }).hub_updates, true);
    },
  );
  assert.deepEqual(urls, ["/agent"]);
});

test("older hub: falls back to the query string after one refusal", async () => {
  const urls: string[] = [];
  await withHub(
    false,
    (req) => {
      urls.push(req.url ?? "");
      return new URL(req.url ?? "/", "http://x").searchParams.get("token") === TOKEN;
    },
    async (wss) => {
      await firstHello(wss);
    },
  );
  assert.equal(urls.length, 2);
  assert.equal(urls[0], "/agent");
});

test("a bad token on a header-auth hub is never retried in the URL", async () => {
  const urls: string[] = [];
  await withHub(
    true,
    (req) => {
      urls.push(req.url ?? "");
      return false;
    },
    async (wss) => {
      await once(wss, "connection");
      await once(wss, "connection");
    },
  );
  assert.deepEqual(urls, ["/agent", "/agent"]);
});
