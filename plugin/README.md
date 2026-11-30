# Cahoots Plugin for Claude

Multi-agent coordination and deliberation ledger (`CAHOOTS.md`) for Claude.

This plugin provides the `cahoots` skill and slash commands (`/cahoots-status`, `/cahoots-propose`) so Claude can coordinate architectural proposals, log explicit peer dissent, escalate deadlocks for human rulings, and record immutable Architecture Decision Records (ADRs) directly in `CAHOOTS.md`.

## Included Commands

- `/cahoots-status` — Inspect `CAHOOTS.md` in the current project root and summarize invariants, active RFCs, open dissents, accepted ADRs, and pending task handoffs.
- `/cahoots-propose` — Scaffold and append a new numbered RFC proposal in `CAHOOTS.md` with context, proposed solution, alternatives, and stance tracking.

## Optional Local CLI

For the optional local watcher and web dashboard, see the main repository at [github.com/xdlabs-io/cahoots](https://github.com/xdlabs-io/cahoots).
