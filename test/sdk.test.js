import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

test("installed OpenClaw SQLite: concurrent two-member changes, duplicate calls and fresh-process durability", {
  skip: !process.env.OPENCLAW_PACKAGE_ROOT || !process.env.HOUSEHOLD_TEST_ROOT,
  timeout: 120000,
}, () => {
  mkdirSync(process.env.HOUSEHOLD_TEST_ROOT, { recursive: true, mode: 0o700 });
  const stateRoot = mkdtempSync(join(process.env.HOUSEHOLD_TEST_ROOT, "state-"));
  const fixture = fileURLToPath(new URL("./sdk-fixture.js", import.meta.url));
  for (const phase of ["write", "reopen"]) {
    const output = execFileSync(process.execPath, [fixture, phase, stateRoot], {
      encoding: "utf8", timeout: 60000, env: process.env,
    });
    assert.equal(JSON.parse(output).ok, true);
  }
});
