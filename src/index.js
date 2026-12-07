import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { registerHousehold } from "./adapter.js";
export default definePluginEntry({ id: "openclaw-household", name: "OpenClaw Household", description: "Shared household storage; OpenClaw owns reminder scheduling and delivery.", register: registerHousehold });
