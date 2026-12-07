# OpenClaw Household

A lightweight, self-hosted household management plugin for [OpenClaw](https://github.com/openclaw/openclaw). Manage chores, groceries, recipes and pantry inventory through everyday WhatsApp conversations.

## Features

- One shared household across approved WhatsApp members: tasks, recurring chores, shopping, staples and preferences.
- Structured recipes, pantry inventory and reported stock/expiry observations.
- Versioned changes, conflict detection and recent tool-call receipts.
- Explicit opt-in reminder bookkeeping using OpenClaw's native automations. A due date is not a request for a notification.
- OpenClaw retained keyed storage; no extra database, service, scheduler or message sender.

## Compatibility and installation

This initial release is pinned to OpenClaw **2026.12.3** and Node.js **24.16.0 or newer**. Other host versions require compatibility testing. This is an independent community plugin, not part of OpenClaw core.

Build and install from a reviewed checkout:

```sh
npm run build
npm test
npm pack
openclaw plugins install ./sandermeij-openclaw-household-0.5.2.tgz
```

Review installation and tool grants as the Gateway operator. Do not grant shell or filesystem-write access just to use the plugin. No previous household state is imported; the public plugin has its own storage identity.

## Configuration

Configure the plugin through OpenClaw's supported configuration interface. The example uses synthetic phone numbers and a synthetic group ID. Replace them with your own approved identities in private configuration, never in Git or a chat prompt.

```json
{
  "plugins": {
    "entries": {
      "openclaw-household": {
        "enabled": true,
        "config": {
          "householdId": "home",
          "allowedSenders": ["+15551230001", "+15551230002"],
          "whatsappAccountId": "default",
          "sharedGroupId": "120000000000000001@g.us",
          "timezone": "Europe/Amsterdam",
          "reminderTime": "10:00",
          "authoritative": true,
          "policySource": "local"
        }
      }
    }
  }
}
```

The plugin requires a linked WhatsApp account with the configured members admitted by native channel policy. Mutations require a host-verified owner who is also explicitly present in `commands.ownerAllowFrom`. Review those grants independently; do not make every household member an operator just to allow writes.

`policySource: "context"` uses the host-provided config projection. Some host versions omit other plugins' channel policy from this projection, so `local` explicitly opts into reading the operator's native plain JSON configuration and job-store policy. This is trusted plugin code running with Gateway privileges; review it before installation. It does not support config includes or secret-backed authorization values. The configuration path comes from the Gateway environment, not tool arguments. `authoritative: true` enables the optional scheduled reminder reader; it does not grant a scheduler capability.

Grant only the individual tools required by the intended agents and native policy. Verify a read and an explicitly requested write from an approved member before enabling scheduled uses. If the host lacks required native invocation/group context, the tool fails closed; do not work around that by widening permissions.

## Tools

| Tool | Purpose |
| --- | --- |
| `household_read` | Overview, tasks, shopping, preferences, audit and reminder bookkeeping |
| `household_task` | Define, complete, reschedule and archive tasks; record reminder evidence |
| `household_shopping` | Shopping list, weekly staples, stock observations and purchase planning |
| `household_preferences` | Shared household facts and preferences |
| `household_kitchen_read` | Recipes and pantry views |
| `household_recipe` | Structured recipe records |
| `household_pantry` | Pantry inventory and reported quantities |
| `household_reminder_read` | Read-only reminder text for the recorded native job |

Try asking: “Add apples to the shopping list”, “Save a weekly vacuuming chore”, “What pantry ingredients have we recorded?” or “Mark vacuuming complete today”. Unknown quantities and ambiguous dates should be clarified, not invented.

## Reminders and privacy

The native scheduler owns executable reminders. This plugin saves task data and assistant-reported reminder references; it neither creates jobs nor sends notifications. An explicit notification request may set `reminderRequested: true`. A delivery is not completion of a chore. Uncertain native writes must be inspected before retrying; the plugin does not promise exactly-once delivery.

Scheduled access requires current native owner/job provenance and explicit finite tool delegation. A session-key string or model-supplied identity is not authority. Only supported WhatsApp contexts are accepted; arbitrary backend and subagent invocations are not supported.

All approved members share the same household data. Group replies are not confidential, and admitted groups outside the configured shared group may receive household data if native policy permits them. Restrict native group policy to intended destinations. This plugin is not a per-item access-control system. Back up your Gateway state through supported OpenClaw procedures; uninstalling code does not necessarily remove retained records.

## Development

```sh
npm run build
npm test
```

All 113 tests passed against OpenClaw 2026.12.3 on Node.js 24.23.0, including both installed-SDK checks. Tests use synthetic data and isolated storage. Two installed-SDK integration tests require `OPENCLAW_PACKAGE_ROOT` to identify the exact installed OpenClaw package and `HOUSEHOLD_TEST_ROOT` to identify a dedicated test scratch directory. Never point that scratch directory at production state. Unit tests alone do not establish real WhatsApp tool selection or scheduled delivery.

## License

MIT. See [LICENSE](LICENSE).
