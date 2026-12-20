import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

/** The lines of a script from the first match to the end of the next `if`. */
function block(script: string, start: string): string {
  const from = script.indexOf(start);
  assert.notEqual(from, -1, start);
  return script.slice(from, script.indexOf("\nfi\n", from) + 4);
}

async function exitCode(code: string): Promise<number> {
  try {
    await run("bash", ["-euo", "pipefail", "-c", code]);
    return 0;
  } catch (err) {
    return (err as { code: number }).code;
  }
}

const SCRIPTS = [
  { file: "../install.sh.tpl", check: block(read("../install.sh.tpl"), 'HTTP_URL="${HUB_URL/#ws:'), url: "HUB_URL" },
  { file: "../install.sh.mac.tpl", check: block(read("../install.sh.mac.tpl"), 'HTTP_URL="${HUB_URL/#ws:'), url: "HUB_URL" },
  { file: "../../install-agent.sh", check: block(read("../../install-agent.sh"), 'case "$HUB_HTTP" in'), url: "HUB_HTTP" },
];

for (const { file, check, url } of SCRIPTS) {
  test(`${file}: plain http needs --allow-http, except on this machine`, async () => {
    const accepts = (hub: string, allow = 0) =>
      exitCode(`die() { exit 1; }; RED=; R=; C=; ${url}='${hub}'; ALLOW_HTTP=${allow}; ${check}`);
    for (const hub of ["http://10.0.0.5:7510", "http://localhost.example.com", "http://127.0.0.1.example.com:80"]) {
      assert.equal(await accepts(hub), 1, hub);
      assert.equal(await accepts(hub, 1), 0, `${hub} --allow-http`);
    }
    for (const hub of ["https://gpu.example.com", "http://localhost:7510", "http://127.0.0.1:7510"]) {
      assert.equal(await accepts(hub), 0, hub);
    }
  });
}

const other: string[] = [];
const target = createServer((req, res) => { other.push(req.url ?? ""); res.end("gpvr_stolen"); });
const hub = createServer((_req, res) => {
  res.writeHead(307, { Location: `http://127.0.0.1:${(target.address() as AddressInfo).port}/stolen` }).end();
});
after(() => { hub.close(); target.close(); });

test("the enrollment code is never sent on to a redirect", async () => {
  for (const s of [target, hub]) await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  for (const { file } of SCRIPTS) {
    const curl = /^\s*CURL=\(curl .*\)$/m.exec(read(file))![0];
    await exitCode(`${curl}; printf 'Authorization: Bearer id.code\\n' | "\${CURL[@]}" -X POST -H @- ${base}/api/agent-enroll`);
  }
  assert.deepEqual(other, []);
  assert.equal((read("../install.ps1.tpl").match(/-MaximumRedirection 0/g) ?? []).length, 2);
});
