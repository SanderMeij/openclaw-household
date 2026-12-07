import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { requireValue } from "./validation.js";

// OpenClaw deliberately projects other plugins' channel configuration out of
// an external plugin's runtime view. This trusted native integration needs an
// explicit LOCAL operator capability for policy and native job provenance reads.
// The path comes only from the process environment, never tool arguments. Raw
// credentials are never returned by any tool or persisted in household records.
// This version supports a plain JSON local config, not $include/SecretRef auth.
export function readNativePolicyConfig() {
  const path = process.env.OPENCLAW_CONFIG_PATH ?? join(process.env.OPENCLAW_STATE_DIR ?? join(homedir(), ".openclaw"), "openclaw.json");
  const bytes = readFileSync(path);
  requireValue(bytes.byteLength <= 4 * 1024 * 1024, "HOST_UNSUPPORTED", "Native policy configuration is too large");
  const config = JSON.parse(bytes.toString("utf8"));
  requireValue(config && typeof config === "object" && !Array.isArray(config) && !config.$include, "HOST_UNSUPPORTED", "Native policy integration requires a plain JSON configuration");
  // Do not let credentials, provider settings or Gateway tokens escape this
  // policy reader. There is no scheduler/RPC client in this plugin.
  return { channels: config.channels, commands: { ownerAllowFrom: config.commands?.ownerAllowFrom },
    cron: { store: config.cron?.store },
    plugins: { entries: { "openclaw-household": config.plugins?.entries?.["openclaw-household"] } } };
}
