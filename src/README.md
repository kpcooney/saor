# src/

> **Status: parked.** This directory belongs to the standalone application, which [ADR-014](../docs/adr/014-host-harness-strategy.md) parks at the `harness-v0` tag. It is kept as built and is not being extended. The text below describes it as it stood.

This is the Svelte + TypeScript frontend, following Tauri's standard convention where the frontend source lives in `src/`. It communicates with the Rust backend via Tauri's `invoke()` IPC (inter-process communication) — the frontend calls `invoke("command_name", args)`, which crosses the process boundary into Rust and returns a result.

In Phase 1, the UI is intentionally minimal — it is infrastructure, not a polished product. It provides: project creation (bootstrapping a new `.sdlc/` project directory and SQLite database), agent status display (what agents are running, their current task) with a per-session view of what the agent said and did, a memory inspector (browse and search memory entries), and an audit viewer (see what agents have done). The interesting engineering in Saor lives in the agent coordination layer (`agents/`) and the Rust backend (`src-tauri/`); the frontend is a window into that system. Svelte 5 runes syntax (`$state`, `$derived`, `$effect`) is used throughout.

## Development

The frontend dev server runs automatically as part of `npm run tauri dev` (from the project root). Tauri's `beforeDevCommand` starts the Vite dev server on `http://localhost:1420`.

To run type checking:

```bash
# From the project root
npm run check           # one-shot type check
npm run check:watch     # continuous type checking
```

The frontend has no independent test suite in Phase 1 — testing effort is focused on the Rust backend and TypeScript agent layer where the core logic lives.
