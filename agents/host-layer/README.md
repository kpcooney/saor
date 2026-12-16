# host-layer

What gets installed into a project so that Saor runs there as a layer on a host harness ([ADR-014](../../docs/adr/014-host-harness-strategy.md)). The host is Claude Code.

- **`agents/`** — the definitions of the four agents, as the host reads them: a product-owner `coordinator` with no edit tools, and three specialists it calls — `architect`, `coder`, `tester`. Each file is a template: `{{sourceGlobs}}`, `{{testGlobs}}`, `{{docsGlobs}}`, `{{standardsDir}}` and `{{stagingDir}}` are filled in for the project at install time.

The installer is `agents/src/host/install.ts`. From `agents/`, after `npm run build`:

```
node dist/host/install.js <project-root> [--source <glob>]... [--tests <glob>]... [--docs <glob>]...
```

It writes, inside the project:

| Path | What |
|---|---|
| `.claude/agents/*.md` | The four definitions, filled in. |
| `.claude/settings.json` | The scope-check hooks, the audit hooks, the sandbox settings and the read-deny rules, merged into what is there. |
| `.sdlc/identities.json` | The identity registry: each agent's file, tool and branch scope. This, not the definition, is what the scope check enforces. |
| `.saor/standards/` | The standards the definitions point to. A file that already exists is left alone, so a project's own version wins. |
| `.gitignore` | `.sdlc/` and `.staging/` added if they are missing. |

The install stops, names the setting and writes nothing if `.claude/settings.json` or `.claude/settings.local.json` already holds one that would switch the protection off: `disableAllHooks`, `sandbox.excludedCommands`, an `allowWrite` that reaches the scope check's own files (this package and its dependencies, or its state directory), an `env` entry that moves its state directory or copies its input, or a local override that turns the sandbox off. It does not look at your own `~/.claude/settings.json`.

It also stops if a file the layer writes or relies on is, or is reached through, a symbolic link, and names the link. And it stops if this package or the state directory is inside the project: the shell can write there.

A definition says what an agent is for and which tools the host gives it. The registry says what it may touch. The two are written from one description (`agents/src/host/project-layer.ts`) so they cannot disagree, and a test holds them to that.

Start a session with the launcher, from `agents/`. Anything after the project root is passed to `claude`:

```
node dist/host/session.js <project-root>
```

It starts Claude Code as the coordinator and records what each agent's model calls used, for as long as the session lasts ([ADR-015](../../docs/adr/015-token-totals-per-agent-on-a-host.md)). It does not accept `--settings`, which it uses itself. `claude --agent coordinator` also works and is checked and audited the same, but its token use is not recorded. A session started as no agent, or another one, is denied every tool call by the scope check.

`node dist/host/audit-report.js <project-root>` then says what each agent did and used.

Every definition points to the handoff format (`standards/process-standards/handoff-format.md`, installed with the other standards): what a brief and a reply hold, and the per-task staging directory `.staging/<issue>/`, which every specialist may write to.
