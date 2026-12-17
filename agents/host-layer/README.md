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

It also stops if a file the layer writes or relies on is, or is reached through, a symbolic link, and names the link. And it stops if this package or the state directory is inside the project or the per-user temporary directory: the shell can write there.

## Build tools and the sandbox

Every shell command an agent runs is in the host's sandbox. It can write to the project and to temporary directories. It reaches an internet address only if you approve it, or if the host does so for you: in `bypassPermissions` mode the host approves every one, so do not use that mode to keep agents offline. On macOS the installer also allows what ordinary build tools need and the host refuses by default: local ports, Unix sockets in two temporary directories, file-change events, and the per-user temporary directory. Linux and Windows have not been tried.

**Approval.** The installer sets `sandbox.autoAllowBashIfSandboxed`, so a command that stays in the sandbox runs without asking you. Claude Code can still ask about a command it cannot check, and refuses it when nobody is there to answer. Auto mode ignores the setting and judges each command itself. To approve commands yourself, set it to `false` in the project's `.claude/settings.json`; the installer keeps that.

**Reading.** A command can read most of this machine, because the host's sandbox refuses only the reads it is told to. The installer has it refuse the usual places for credentials in your home directory (`~/.ssh`, `~/.aws`, `~/.config/gh` and others) and Claude Code's own settings, login and session records. The list is `SHELL_READ_DENIED_HOME_PATHS` in `src/host/sandbox-settings.ts`. Add anything else you want kept private to `sandbox.filesystem.denyRead` in the project's `.claude/settings.json`; the installer keeps it.

**What that costs.** The host has one switch for all local ports. A command can therefore reach anything listening on this machine, including a program running outside the sandbox that would act on its behalf, such as a development server or a build daemon you started. That includes the launcher's own token recorder, so a command could send it false figures: they are a measurement, not proof. It can also write to other programs' temporary files, except the one macOS looks up developer tools in. To refuse local ports in a project, set `sandbox.network.allowLocalBinding` to `false` in its `.claude/settings.json`; the installer keeps that.

Installing again only adds access. If a later version opens less, remove the old entries under `sandbox` yourself.

**What works as installed**: Node tools, with the project's packages already installed.

**Gradle** needs a home of its own. The usual `~/.gradle` holds scripts that run outside the sandbox, so do not allow writes to it. Make a directory outside the project, copy `~/.gradle/wrapper` into it, and add to `.claude/settings.local.json`:

```json
{
  "env": {
    "JAVA_HOME": "<output of /usr/libexec/java_home>",
    "GRADLE_USER_HOME": "<the new directory>",
    "GRADLE_RO_DEP_CACHE": "<your home directory>/.gradle/caches"
  },
  "sandbox": { "filesystem": { "allowWrite": ["<the new directory>"] } }
}
```

Dependencies have to be in `~/.gradle/caches` already. Run with `--offline`.

**Swift packages** need `--disable-sandbox` on `swift build` and `swift test`: SwiftPM starts a sandbox of its own, which cannot run inside another. Say so in the project's `CLAUDE.md`, where the agents will see it.

**What does not work**: tests that start a browser, and installing packages. Run those yourself, or allow particular sites with `sandbox.network.allowedDomains`.

## Agents and sessions

A definition says what an agent is for and which tools the host gives it. The registry says what it may touch. The two are written from one description (`agents/src/host/project-layer.ts`) so they cannot disagree, and a test holds them to that.

Start a session with the launcher, from `agents/`. Anything after the project root is passed to `claude`:

```
node dist/host/session.js <project-root>
```

It starts Claude Code as the coordinator and records what each agent's model calls used, for as long as the session lasts ([ADR-015](../../docs/adr/015-token-totals-per-agent-on-a-host.md)). It does not accept `--settings`, which it uses itself. `claude --agent coordinator` also works and is checked and audited the same, but its token use is not recorded. A session started as no agent, or another one, is denied every tool call by the scope check.

`node dist/host/audit-report.js <project-root>` then says what each agent did and used.

Every definition points to the handoff format (`standards/process-standards/handoff-format.md`, installed with the other standards): what a brief and a reply hold, and the per-task staging directory `.staging/<issue>/`, which every specialist may write to.
