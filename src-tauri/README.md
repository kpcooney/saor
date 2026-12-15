# src-tauri/

> **Status: parked.** This directory belongs to the standalone application, which [ADR-014](../docs/adr/014-host-harness-strategy.md) parks at the `harness-v0` tag. It is kept as built and is not being extended. The stores here do not depend on Tauri; see the [host-layer port map](../docs/architecture/host-layer-port-map.md), Section 3. The text below describes it as it stood.

This is the Rust backend, following Tauri's standard convention where the native backend lives in `src-tauri/`. It was created by `cargo tauri init` and contains the app entry point, Tauri configuration, and all the Rust modules that power Saor's backend services.

**What it is responsible for:**
- **SQLite memory store** (`memory/`) — stores agent learnings, project metadata, and a cross-cutting knowledge index, with FTS5 full-text search
- **JSONL audit store** (`audit/`) — append-only event log capturing every agent action, scope violation, and lifecycle event
- **Reference resolver** (`references/`) — resolves URI schemes (`file://`, `standards://`, `memory://`, `audit://`) used in agent reference manifests
- **Agent identity and scope validation** (`identity/`) — validates `AgentIdentity` structs and enforces file glob and tool allowlist restrictions
- **Agent process lifecycle** (`process/`) — spawns, monitors, and terminates the TypeScript agent sidecar processes, and attaches the storage bridge to each one
- **Session transcripts** (`transcript/`) — the per-session record of what an agent was asked, what it said, and how the run ended, as one JSONL file per session under `.sdlc/sessions/`; see [ADR-013](../docs/adr/013-session-transcript-store.md)
- **Storage bridge** (`bridge/`) — serves a running agent's memory, audit, reference-resolution, and transcript requests over the agent process's stdio, since a Node subprocess cannot call `invoke`; see [ADR-009](../docs/adr/009-agent-storage-bridge-transport.md)
- **Project registry** (`project/`) — app-level SQLite index of known projects (the "known projects" list the UI opens), stored in the Tauri app-data directory; see [ADR-008](../docs/adr/008-project-registry.md)
- **IPC command handlers** (`commands/`, registered in `src/lib.rs`) — thin Tauri `#[tauri::command]` functions that bridge frontend `invoke()` calls to the modules above (project, memory, audit, agent-session, and session-transcript commands)

**What it is NOT responsible for:** Agent business logic, agent orchestration, and MCP server definitions. Those live in the `agents/` TypeScript package. The Rust layer is deliberately thin — stable infrastructure that doesn't change often, so that iteration happens in the agent layer where the interesting work is.

**IPC** stands for inter-process communication. The Svelte frontend calls `invoke("command_name", args)`, which crosses the WebView-to-Rust process boundary via Tauri's IPC bridge and returns a serialized result. Every Tauri command is registered in `lib.rs` via `invoke_handler`.

## Build & Test

All commands run from this directory (`src-tauri/`).

```bash
cargo build           # compile
cargo test            # run all tests: unit, integration, and the acceptance tier
cargo test --test acceptance   # acceptance tier only (tests/acceptance/, one module per issue)
cargo clippy          # lint (warnings treated as errors in CI)
cargo fmt --check     # check formatting
```

`cargo test` includes `tests/storage_bridge.rs`, which spawns `node` against the compiled agent layer. Build it first — `(cd ../agents && npm run build)` — or that test fails with the same instruction.

To run the full Tauri app (frontend + backend together), use `npm run tauri dev` from the project root.

## Configuration

- **`tauri.conf.json`** — Tauri app config: window settings, build commands, bundle targets
- **`capabilities/default.json`** — Tauri 2.0 capability permissions (shell spawn, file access, etc.)
- **`Cargo.toml`** — Rust dependencies. Key crates: `tauri`, `tauri-plugin-shell`, `serde`, `serde_json`
