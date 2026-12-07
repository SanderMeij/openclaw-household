import { readdirSync, mkdirSync, copyFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
mkdirSync(join(root, "dist"), { recursive: true });
// Removed source modules must not survive a rebuild and enter the next package.
const sources = new Set(readdirSync(join(root, "src")));
for (const file of readdirSync(join(root, "dist"))) {
  if (file.endsWith(".js") && !sources.has(file)) unlinkSync(join(root, "dist", file));
}
for (const file of readdirSync(join(root, "src"))) {
  if (!file.endsWith(".js")) continue;
  execFileSync(process.execPath, ["--check", join(root, "src", file)], { stdio: "inherit" });
  copyFileSync(join(root, "src", file), join(root, "dist", file));
}
console.log("Built dependency-free ESM runtime in dist/");
