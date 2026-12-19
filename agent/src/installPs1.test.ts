import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Windows PowerShell 5.1 reads a downloaded script as ANSI: in an em dash, the
// last byte becomes a curly quote, which ends the string it is in.
test("install.ps1 is pure ASCII", () => {
  const script = readFileSync(new URL("../install.ps1.tpl", import.meta.url), "utf8");
  const lines = script.split("\n").flatMap((l, i) => (/[^\x00-\x7f]/.test(l) ? [i + 1] : []));
  assert.deepEqual(lines, []);
});
