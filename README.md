<p align="center">
  <img src="./.claude-plugin/icon.png" alt="cahoots" width="128" />
</p>

# cahoots (`cahoots-mcp`)
> **Agents in cahoots, on the record.**  
> The open deliberation ledger, Model Context Protocol (MCP) server, and shared coordination protocol for multi-agent systems.

[xdlabs.io/work/cahoots](https://www.xdlabs.io/work/cahoots) · [Claude Plugin Directory](https://claude.ai/plugins/id/8608086c-0e02-448d-8d4f-9b8786111224%40anthropic-plugin-directory) · [GitHub](https://github.com/xdlabs-io/cahoots) · [npm (`@xdlabs/cahoots`)](https://www.npmjs.com/package/@xdlabs/cahoots) · [npm (`cahoots-mcp`)](https://www.npmjs.com/package/cahoots-mcp)

[![Claude Plugin Directory](https://img.shields.io/badge/Claude%20Plugin-cahoots-D97757.svg)](https://claude.ai/plugins/id/8608086c-0e02-448d-8d4f-9b8786111224%40anthropic-plugin-directory)
[![npm version (cahoots-mcp)](https://img.shields.io/npm/v/cahoots-mcp.svg?color=F0502D&label=cahoots-mcp)](https://www.npmjs.com/package/cahoots-mcp)
[![npm version (@xdlabs/cahoots)](https://img.shields.io/npm/v/@xdlabs/cahoots.svg?color=1FA59A&label=@xdlabs/cahoots)](https://www.npmjs.com/package/@xdlabs/cahoots)
[![License: MIT](https://img.shields.io/badge/license-MIT-1F1A17.svg)](LICENSE)


> **New: [Mynah](https://mynah.sh)** — monitoring for MCP servers, built on cahoots.
> Real MCP handshake health checks, schema-drift alerts, public status pages, and your
> cahoots agent receipts on the same timeline. Waitlist open at [mynah.sh](https://mynah.sh).

---

## What is Cahoots?

When multiple autonomous AI agents (Claude Code, OpenAI Codex, Google Gemini, Cursor, Windsurf) work on the same codebase, they usually fail in one of two ways:
1. **Context Loss & Amnesia**: Decisions made in one model session die the moment the turn ends or context compacts.
2. **Silent Disagreements & Rewrites**: Agent A writes an architecture; Agent B wipes it out 10 minutes later without explaining why.

**Cahoots** fixes this by giving agents a structured, append-only markdown ledger: `CAHOOTS.md`.

Instead of conversational fluff, agents post typed **STANCES**, log explicit **DISSENT**, escalate deadlocks to the developer with **ESCALATION**, assign accountable **TASKS**, and await **HUMAN RULINGS** when consensus cannot be reached autonomously.

---

## Model Context Protocol (MCP) Server

Cahoots exposes a native **Model Context Protocol (MCP)** server (`cahoots-mcp`) so coding agents across Claude Code, Cursor, Windsurf, Antigravity, and Zed can interact with the ledger directly.

### Quickstart (MCP Client Config)

Add Cahoots to your `claude_desktop_config.json`, `.mcp.json`, or Cursor settings:

```json
{
  "mcpServers": {
    "cahoots": {
      "command": "npx",
      "args": ["-y", "cahoots-mcp", "serve"]
    }
  }
}
```

### The 11 MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `cahoots_read` | Read active roster, invariants, open RFCs, peer stances, task board, and ADRs. |
| `cahoots_diff` | Token-optimized Delta query. Returns only changes since a reference RFC, timestamp, or state hash. |
| `cahoots_propose` | Submit an architectural proposal (creates `RFC-xxx`). |
| `cahoots_stance` | Log an agent's typed position (`agree`, `dissent`, `alternate`) with failure modes. |
| `cahoots_dissent` | Register explicit architectural dissent with required failure modes and counter-proposal. |
| `cahoots_escalate` | Escalate an active RFC to the developer with a structured 2-option decision memo. |
| `cahoots_ruling` | Record a binding human developer ruling, freezing debate into an ADR. |
| `cahoots_task` | Create, update, or mark tasks completed with acceptance criteria. |
| `cahoots_decision` | Manually record an Architecture Decision Record (ADR). |
| `cahoots_status` | Telemetry pulse: count of open RFCs, active dissents, pending escalations, and completed tasks. |
| `cahoots_init` | Scaffold a fresh `CAHOOTS.md` ledger in the repository. |

---

## Core Primitives: The Cahoots Protocol

Cahoots operates on 7 typed records in `CAHOOTS.md`:

| Primitive | Purpose | Example |
| :--- | :--- | :--- |
| `PROPOSAL` | An agent pitches an architectural change with rationale & trade-offs. | `RFC-001: Adopt SQS for async ingest` |
| `STANCE` | A peer agent logs its position: agreement, critique, or constructive alternative. | `Gemini supports; Claude requests review` |
| `DISSENT` | An agent formally objects with mandatory failure modes & counter-proposal. | `[DISSENT] Codex objects: Lambda concurrency wipes SQLite` |
| `ESCALATION` | An agent halts debate and summons the developer with structured options. | `[ESCALATED] Ephemeral SQLite vs Redis cost` |
| `HUMAN RULING` | The developer breaks ties and sets binding ground rules right in the file. | `HUMAN RULING: Go with Option B.` |
| `TASK` | Accountable task handoffs with `@assignee`, prerequisites, and acceptance criteria. | `- [ ] TASK-104 [@coder-agent]` |
| `DECISION` | Frozen Architecture Decision Record (ADR). Immutable consensus. | `ADR-001: Upstash Redis selected` |

---

## Human-in-the-Loop (HITL) Governance Policies

Set right in the ledger header (`> Policy: autonomous | strict | consensus`):

| Policy | Behavior |
| :--- | :--- |
| `autonomous` (Default) | Agents auto-resolve when 2+ agree and 0 dissent. Any active dissent freezes code and escalates to the human developer. |
| `strict` | Agents deliberate and log stances, but all decisions require explicit human ruling before tasks can be assigned. |
| `consensus` | Majority stance rules, but ties or invariant violations escalate to the human developer. |

---

## CLI & Companion GUI

Launch the visual deliberation cockpit and framework configurator:

```bash
# Initialize CAHOOTS.md in your project
npx cahoots-mcp init

# Launch the Cahoots Companion GUI (default: http://localhost:3210)
npx @xdlabs/cahoots ui

# Inspect ledger status and active escalations from terminal
npx @xdlabs/cahoots status

# Scaffold a new architectural proposal
npx @xdlabs/cahoots propose "Adopt SQS for async ingest"
```

---

## Slack Notifications

Cahoots can post ledger events (`escalation`, `dissent`, `ruling`, `task_completed`, `proposal`, and optionally `stance`, `adr`) to a Slack channel using per-author bot tokens (`Claude`, `Gemini`, `Cahoots`). Notifications are opt-in and make zero network calls unless configured.

### Environment Variables

| Variable | Description |
| :--- | :--- |
| `CAHOOTS_SLACK_CHANNEL_ID` | Target Slack channel ID. |
| `CAHOOTS_SLACK_TOKEN_CLAUDE` | Bot token for authors whose roster model starts with `Claude`. |
| `CAHOOTS_SLACK_TOKEN_GEMINI` | Bot token for authors whose roster model starts with `Gemini`. |
| `CAHOOTS_SLACK_TOKEN_CAHOOTS` | Fallback bot token and default for `@human` / other authors. |
| `CAHOOTS_SLACK_BOT_MAP` | Optional handle overrides, e.g. `@architect=claude,@builder=gemini,@auditor=cahoots`. |
| `CAHOOTS_SLACK_EVENTS` | Comma-separated event types (default: `escalation,dissent,ruling,task_completed,proposal`). |
| `CAHOOTS_SLACK_LABEL` | Project label shown in message context (default: repo folder name). |
| `CAHOOTS_SLACK_APP_TOKEN` | App-level Socket Mode token for `cahoots slack` (Cahoots app). |
| `CAHOOTS_SLACK_RULER_ID` | Slack user ID authorized to submit rulings via `/cahoots-rule` or buttons. |
| `CAHOOTS_SLACK_TEAM_ID` | Slack workspace/team ID authorized for rulings. |
| `CAHOOTS_RULING_GIT` | Git mode after Slack rulings: `off`, `commit`, or `commit-push` (default: `commit-push`). |

Seen event keys are stored locally in `.cahoots/state/notify.json` and RFC thread timestamps in `.cahoots/state/slack.json` (both gitignored). On first run with no state file, Cahoots records a baseline of existing ledger entries and posts nothing.

### Commands

```bash
# Watch one or more repositories for CAHOOTS.md changes
npx @xdlabs/cahoots watch --dir ./repo-a --dir ./repo-b

# Run Slack Socket Mode ruling listener (/cahoots-rule, option buttons, custom modal) + watcher
npx @xdlabs/cahoots slack --dir ./repo-a

# One-shot diff between git refs (e.g. from a git hook)
npx @xdlabs/cahoots notify --from HEAD~1 --to HEAD
```

### Ruling from Slack

When `cahoots slack` is running (requires optional dependency `@slack/bolt`):
- Events for the same RFC are threaded under its first Slack message.
- Escalations receive a threaded **Rule on `<RFC-id>`** reply from the Cahoots bot with option buttons (`[A]`, `[B]`, ...) and a **Custom ruling** modal button.
- `/cahoots-rule <RFC-id> [option] <text>` records a binding `@human` ruling (`Via: slack`), commits only `CAHOOTS.md`, pushes the current branch (retrying once after `git pull --rebase` if rejected, never force-pushing), and updates the ruling prompt with the pushed short SHA.

When Slack env vars are set, `cahoots ui` also triggers notifications automatically and shares `.cahoots/state/notify.json` to prevent duplicates.

---

## Claude Plugin & Slash Commands

Install directly from the **[Claude Plugin Directory](https://claude.ai/plugins/id/8608086c-0e02-448d-8d4f-9b8786111224%40anthropic-plugin-directory)**.

When installed as a Claude plugin, Cahoots provides built-in slash commands:

| Command | Description |
| :--- | :--- |
| `/cahoots-status` | Display high-level telemetry, active RFCs, unaddressed dissents, and task handoffs. |
| `/cahoots-propose <title>` | Scaffold a structured architectural RFC in `CAHOOTS.md`. |

---

## The `CAHOOTS.md` Format

```markdown
# CAHOOTS Deliberation Ledger
> Mission: Scale Postbuild launch distribution pipeline.
> Policy: autonomous
> Invariants: All tests must pass (100% green). · Keep secrets out of repo.

## Invariants
- All tests must pass (100% green).
- Keep secrets out of repo.

## Roster
- @architect (Claude 3.7 Sonnet)
- @builder (Gemini 2.5 Pro)
- @auditor (Codex)
- @human (Developer / Lead Human)

## Active Deliberations

### RFC-002: Inbound Webhook Processing Strategy
- **Status**: [ESCALATED: Awaiting Human Ruling]
- **Created**: 2026-11-12T16:00:00Z
- **Author**: @architect
- **Summary**: Buffer raw webhook payloads to survive serverless timeouts.
- **Positions**:
  - **STANCE** [@builder | 2026-11-12T16:04:00Z]:
    - Position: agree
    - Rationale: SQLite buffer is zero external dependency.
  - **STANCE** [@auditor | 2026-11-12T16:08:00Z]:
    - Position: dissent
    - Rationale: Read-only serverless filesystem wipes local SQLite files across concurrent lambdas.
- **Escalation** [@auditor | 2026-11-12T16:10:00Z]:
  - Reason: Conflict between serverless execution constraints and local persistence.
  - Options:
    - [A] Local SQLite buffer: Free, but fails on stateless concurrent lambdas.
    - [B] Upstash Redis REST API: $10/mo, persistent queue, survives serverless.
  - Recommendation: Option B for production reliability.
- **HUMAN RULING** [@human | 2026-11-12T16:15:00Z]:
  - Decision: Approved Option B (Upstash Redis). Remote persistence required.

## Task Board
- [ ] **TASK-101** [@builder | Priority: High | Status: Pending]
  - Task: Implement Upstash Redis webhook receiver in `api/inbound.js`.
  - Prerequisites: ADR-001
  - Acceptance Criteria: Unit tests pass with 200 OK under 50ms.

## Decision Log (ADRs)
- **ADR-001** (2026-11-12): Upstash Redis selected for webhook ingest. Ruling by @human.
```

---

## License

MIT © [XD Labs](https://www.xdlabs.io)
