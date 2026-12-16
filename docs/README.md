# docs/

This directory holds all project-level documentation for Saor. The authoritative reference for technical decisions is the architecture research document at [`architecture/sdlc-agent-architecture-research-v4.md`](architecture/sdlc-agent-architecture-research-v4.md) — read it before making structural decisions, particularly Section 5 (Reference-Based Handoff Protocol), which is the novel core of the architecture.

Beyond the architecture document, this directory contains Architectural Decision Records (ADRs) in `adr/` — short documents capturing significant decisions, the options considered, and the chosen rationale. Any other project-level documentation (research notes, design explorations) lives here as well.

The current direction is set by [ADR-014](adr/014-host-harness-strategy.md): Saor is proven first as a layer on a host harness. [`architecture/host-layer-port-map.md`](architecture/host-layer-port-map.md) records what carries over from the standalone application and what the host provides in place of the earlier enforcement mechanisms.

[`project-conventions.md`](project-conventions.md) holds what is specific to this repository — commands, test locations, commit scopes — and adds to the general rules in [`standards/`](../standards/README.md).
