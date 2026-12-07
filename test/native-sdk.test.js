import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

test("installed native SDK: provenance reads and scheduled writes use isolated SQLite, not live state", {
  skip: !process.env.OPENCLAW_PACKAGE_ROOT || !process.env.HOUSEHOLD_TEST_ROOT,
  timeout: 120000,
}, () => {
  mkdirSync(process.env.HOUSEHOLD_TEST_ROOT, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(process.env.HOUSEHOLD_TEST_ROOT, "native-job-"));
  const fixture = fileURLToPath(new URL("./native-sdk-fixture.js", import.meta.url));
  const output = execFileSync(process.execPath, [fixture, root], { encoding: "utf8", timeout: 60000, env: process.env });
  assert.equal(JSON.parse(output).ok, true);
});
