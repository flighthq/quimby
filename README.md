# Quimby

Run several AI coding agents on one project, each in its own isolated clone, locally or on a remote machine, and decide what lands in your repository.

Named after Chief Quimby from Inspector Gadget: you dispatch the work, agents deliver, and Quimby hand-carries the briefings in between.

## Why

Agents produce work faster than a person can integrate it. Running several in parallel usually means worktrees, terminal tabs, and a cycle of stash, rebase, pop and resolve, with you relaying messages between lanes by hand. Quimby gives each agent its own clone and a fixed baseline, carries work and notes between agents for you, and keeps your real repository behind one explicit step: `quimby merge`.

## Core concepts

- **Agent**: an isolated working environment with its own clone of your repo, running an AI tool (its _entrypoint_, `claude` by default), usually inside a sandbox. Agents cannot see each other.
- **Seed**: the `quimby/seed` tag in each agent's clone. An agent's work is everything in its tree (committed, uncommitted and untracked) since that tag.
- **Handoff**: a parcel Quimby carries from one agent to another, or from you to an agent. It holds a note, a diff, files, or any mix of them. It is delivered and then dropped; lasting history lives in git.
- **Boundary**: the line between agent work and your repository. Work only crosses it through `quimby merge` (or, if you opt in, the server's automated integration).
- **Server**: `quimby serve`, the host-side process that lets isolated agents coordinate. It shares each agent's status with the others, delivers queued parcels, and brings agents onto your latest branch when it moves.

## Requirements

- Node.js 22 or later, `git`, and `tmux` (every agent runs in a persistent tmux session).
- An agent CLI such as Claude Code or Codex.
- Optional: a sandbox runtime ([Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) `sbx`, or OpenShell), and `ssh` + `rsync` for agents on remote machines.

`quimby doctor` checks what your chosen setup needs.

## Install

```bash
npm install -g quimby
```

Snapshots of the main branch are published under the `next` tag: `npm install -g quimby@next`.

## Quick start

From the root of a git repository:

```bash
quimby init               # pick a starter: solo, review-loop or fleet; writes quimby.yaml
quimby up                 # create the agents the starter declares
quimby run                # open the dashboard: every agent in its own tab or pane
```

`quimby.yaml` is meant to be committed; it records your team's roles, presets and layouts. Nothing is required, though: `quimby add <agent>` creates a single agent without a config file, and everything private (host addresses, provider settings) goes in the ignored `.quimby/local.yaml`.

Give an agent work, then bring it back:

```bash
quimby assign builder -m "Add JWT authentication to the /api/users endpoints"
quimby status builder         # what it is doing, its self-reported check, how far behind it is
quimby diff builder           # its work so far, against its seed
quimby merge builder --preview
quimby merge builder          # land its commits in your repository
```

`assign` saves the task to the agent's `assignment.md` and wakes it in its tmux session. By default `merge` replays the agent's own commits and leaves uncommitted work on the agent. A conflict is sent back to the agent to resolve, so your repository is never left mid-merge.

## Working with several agents

Agents talk through the courier, never directly:

```bash
quimby handoff builder reviewer -m "Review this for security issues"   # builder's work + a note
quimby handoff reviewer -m "Try my local fix"                          # your own work + a note
quimby handoff reviewer --no-code --file data.csv -m "Use this dataset"
quimby delegate builder -m "Switch to the new API"                     # a task stamped as from you
```

Inside its workspace each agent has `./agent.sh`, which it uses to update its status, read its inbox, send parcels (`handoff`, `ask`, `reply`, `escalate`), apply a new base (`rebase`), and record the result of its check (`attest`). Parcels an agent queues are delivered by `quimby dispatch <agent>`, or automatically while the server runs:

```bash
quimby serve        # status sharing, auto-delivery, base delivery; -it adds a shell on top
```

What else the server does, depending on configuration:

- **Base delivery**: when a branch the agents track moves, the new base goes to every agent. An agent with no work in progress fast-forwards; one with work applies it itself when its tree is at a safe point.
- **Automated integration** (opt-in): with `integrate: { from: integration }`, each new commit from that agent lands in your repository automatically, the same as `quimby merge integration --commits`.
- **Session reaping** (opt-in): with `pool.idleTimeout`, idle agent sessions are closed. Their work stays on disk.

### Who wakes whom

Delivery is always durable, but not every parcel interrupts its recipient. In `quimby.yaml` you can declare who **directs** whom and who may **escalate** to whom. A parcel along a `directs` edge wakes its recipient; ordinary peer notes wait until the recipient's next turn. `nudge: all` wakes on every parcel, which suits an unattended fleet. A nudge is held while you are typing in that agent's pane (`whenFocused`, `focusGrace`).

## Configuration

A shortened `quimby.yaml`:

```yaml
default: review-loop

roles:
  builder:
    runtime: sbx
    entrypoint: claude
    check:
      command: npm run ci
    escalatesTo: ['@reviewer']
  reviewer:
    entrypoint: claude
    directs: ['@builder']
    instructions: |
      Review incoming work and send concrete fixes back to the builder.

layouts:
  review:
    expr: 'reviewer | @builder / $server:30'

services:
  server: quimby serve

presets:
  review-loop:
    agents:
      reviewer: { role: reviewer }
      builder: { role: builder, count: 2 }
    layout: review
```

- **Roles** describe a kind of agent: runtime, entrypoint, check command, coordination edges and a standing charter (`instructions`).
- **Presets** are named sets of agents. `quimby up` creates them, and `quimby run` opens their layout.
- **Layouts** arrange the dashboard. A space puts agents in tabs, `/` stacks rows, `|` makes columns, `:N` sets a size, `@role` fills a pane with every agent of that role, `$` is a shell, and `$name` runs a service.
- **Runtime profiles** (`runtimeProfiles:`) name a launch configuration, such as a different model or provider, which you can attach to a role or an agent.

After editing config, `quimby sync --all` brings running agents up to date without restarting them. `quimby restart <agent>` applies a changed launch command.

## Remote agents

```bash
quimby host gpu --set me@gpu-box          # bind an alias privately (.quimby/local.yaml)
quimby add researcher --host-alias gpu    # or set hostAlias in quimby.yaml
quimby run researcher                     # rsyncs the project, provisions on first run, attaches
```

The address stays out of git: `quimby.yaml` names the alias, and each machine binds it. Remote disk fills with each agent's build output. `quimby storage list-remote --host gpu` shows where the space went, and `quimby storage clean-remote --host gpu` reclaims ignored build directories without touching anyone's work.

## Everyday commands

| Command | Purpose |
| --- | --- |
| `quimby list` / `quimby status` | Agents in this project and their state |
| `quimby start` / `stop` / `restart <agent>` | Run an agent in the background, end its session, relaunch it |
| `quimby disable` / `enable <agent>` | Shelve an agent without losing its work, then bring it back |
| `quimby nudge <agent>` | Wake an agent (`-m` assigns first; `--raw -m` types text verbatim) |
| `quimby log <agent>` | The agent's terminal output (`-f` follows its transcript) |
| `quimby sync <agent> \| --all` | Deliver the latest base to agents |
| `quimby sessions` | Every live agent session on this machine, across projects |
| `quimby rebuild <agent> --force` | Recreate an agent from scratch |

The full reference is [cli-surface.md](https://github.com/flighthq/quimby/blob/main/tools/agents/docs/cli-surface.md). The design, including why each behavior works the way it does, is in [design.md](https://github.com/flighthq/quimby/blob/main/tools/agents/docs/design.md) and [design-decisions.md](https://github.com/flighthq/quimby/blob/main/tools/agents/docs/design-decisions.md).

## State on disk

Project state lives in `.quimby/`, which is added to `.gitignore` automatically. It is a link into your user data directory (`$QUIMBY_DATA_HOME`, else `$XDG_DATA_HOME/quimby` or `~/.local/share/quimby`; AppData on Windows, Application Support on macOS). Deleting it or running `git clean -x` loses nothing: the next command reconnects automatically, and `quimby restore` handles the cases it cannot work out on its own.

## Development

An npm-workspace monorepo with one package per capability under `packages/` and the CLI in `apps/cli`. Start with [developing.md](https://github.com/flighthq/quimby/blob/main/tools/agents/docs/developing.md).

```bash
npm install
npm run build          # tsc -b for the libraries, tsup for the CLI
npm test               # one vitest pass (test:watch to watch)
npm run fix            # auto-fix lint, formatting and describe order
npm run check          # typecheck, lint, format and governance checks
npm run ci             # build + check + test
```

## License

MIT
