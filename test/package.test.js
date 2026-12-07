import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

test("rebuilt packages contain only runtime modules, never historical import/export helpers", () => {
  const source = fileURLToPath(new URL("../", import.meta.url));
  const scratch = process.env.HOUSEHOLD_TEST_ROOT ?? tmpdir();
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(scratch, "household-package-"));
  try {
    for (const name of ["src", "scripts", "package.json", "openclaw.plugin.json", "README.md", "LICENSE"]) {
      cpSync(join(source, name), join(root, name), { recursive: true });
    }
    mkdirSync(join(root, "dist"));
    // Reproduce a dirty pre-cleanup build; stale modules must not survive.
    for (const name of ["migration.js", "views.js"]) writeFileSync(join(root, "dist", name), "// retired module\n");
    execFileSync(process.execPath, [join(root, "scripts", "build.js")], { encoding: "utf8" });
    const modules = readdirSync(join(root, "src")).filter((name) => name.endsWith(".js")).sort();
    assert.deepEqual(readdirSync(join(root, "dist")).sort(), modules);
    for (const name of modules) {
      const content = readFileSync(join(root, "dist", name), "utf8");
      for (const [, dependency] of content.matchAll(/\bfrom\s+["'](\.[^"']+)["']/gu)) {
        assert(modules.includes(dependency.replace(/^\.\//u, "")), `${name} must not import unpackaged helpers`);
      }
    }
    const [pack] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json"], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, npm_config_cache: join(root, "npm-cache"), npm_config_update_notifier: "false" },
    }));
    assert.deepEqual(pack.files.map(({ path }) => path).sort(), [
      "LICENSE", "README.md", "openclaw.plugin.json", "package.json", ...modules.map((name) => `dist/${name}`),
    ].sort());
    assert(!pack.files.some(({ path }) => /migration|historical|views/u.test(path)));
    assert(pack.files.some(({ path }) => path === "dist/kitchen-domain.js"));
    assert(pack.files.some(({ path }) => path === "dist/kitchen-service.js"));
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    assert.deepEqual(manifest.contracts.tools.filter((name) => /kitchen|recipe|pantry/u.test(name)).sort(),
      ["household_kitchen_read", "household_pantry", "household_recipe"]);
    assert(existsSync(join(root, pack.filename)), "Check an actual packed archive, not only a dry-run list");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
