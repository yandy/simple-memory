# dsh-memory

English | [中文](./README.zh.md)

Memory plugin for [`@deepseek-ai/dsh`](https://github.com/deepseek-ai/dsh) (a cordis-based host) that
reads and writes the **same** on-disk memory as `pi-memory`. All the memory logic lives in
[`@yandy0725/memory-core`](https://github.com/yandy/simple-memory/tree/main/memory-core); this plugin only does the
host half: when to inject, how to register the tool, which model to call, how to scan session logs.

## Install

From the repository root, build and pack the adapter, then install the generated tarball:

```sh
pnpm -F @yandy0725/memory-core -F @yandy0725/dsh-memory run build   # order matters: this package builds against core's dist/
PACK_DIR=$(mktemp -d)
pnpm -C dsh-memory pack --pack-destination "$PACK_DIR"
dsh plugin --profile web add "$PACK_DIR"/*.tgz
```

Restart dsh afterwards. Install the tarball, **not** the source directory: directory installation does not run the pack
lifecycle, so it cannot provide the bundled core. After changing code, build and pack a fresh tarball, then run the same
`dsh plugin … add` command again; rebuilding `dist/` alone does not update the installed copy. The package remains
`private: true`; the local tarball is the supported installation source.

Uninstall: `dsh plugin --profile web remove @yandy0725/dsh-memory`.

## Configuration

The only configuration layer is the cordis row `config:`, in the profile's `cordis.patch.yml` (or the
machine-level `~/.dsh/cordis.patch.yml`). No JSON config file is read.

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: memory
  name: '@yandy0725/dsh-memory'
  config:
    defaults: { model: "deepseek-official/deepseek-flash" }   # "<provider>/<model>"
    autoSurfacing: { enabled: true }                          # per-turn recall
    extractMemories: { enabled: false }                       # per-turn extraction (off by default)
    dream: { model: "deepseek-official/deepseek-pro" }        # only runs when you type /dream
```

Key names are **byte-for-byte** the ones in `memory-core`'s `MemoryConfig` and the values inside pi's `extensionSettings.pi-memory` settings section. A
missing model disables only the module that needed it; the `memory_index` section and the `memory` tool
keep working. `memoryDir` is per-harness configuration — if you override it in pi, override it to the same
value here.

## What it does

- A `memory_index` system-prompt section whose body matches pi's byte for byte
- The `memory` tool: `add` / `replace` / `remove` / `list` / `search`
- `/memory` status and `/memory unlock --force`
- Per-turn auto-surfacing
- Per-turn extraction (`extractMemories.enabled`, off by default)
- `/dream` tidy-up
- `/deep-dream` cross-project candidate report — reads the memory of every project (full entry bodies go
  to the configured model), never modifies the sources, and writes a report you copy into your global
  `AGENTS.md` yourself. See the [reference](https://github.com/yandy/simple-memory/blob/main/docs/reference/dsh-memory.zh.md#deep-dream跨项目共性提炼).
- **Cross-device sync** (on by default) — push this project's memory to a git remote and share it with
  another machine working on the same repository (see below)

## Cross-device sync (enabled by default)

Set `sync.remote` to push **this project's** memory entries to a git remote so another machine working on
the same repository shares them:

```yaml
- id: memory
  name: '@yandy0725/dsh-memory'
  config:
    sync: { remote: "git@github.com:you/project-memory.git" }
```

- **No configured or initialized remote**: in a git project startup reports a non-fatal sync configuration
  error and does not contact a remote; local memory keeps working. A non-git project only gets the
  unsupported-environment notice. To disable sync, set `sync: { enabled: false }` in the plugin row config.
- **There is no init command**: the next session start with this config clones into
  `<memoryDir>/.sync/repo` and records a baseline. Once initialized, `sync.remote` in the row config is
  only used for the **first** clone — afterwards the staged clone's `origin` is the source of truth, and
  an empty or drifted `sync.remote` value only produces a non-fatal notice (`/memory sync remote <url>`
  changes the origin; it never rewrites your row config).
- Prepare the remote yourself (an empty repository is fine) and make sure `git` can clone/push it
  non-interactively — dsh-memory stores no credentials.
- Only entry `*.md` files sync: `MEMORY.md`, `.lock`, `.backups/` and `sessions/` stay local.
- If both sides rewrite the same memory, **both are kept**: the other becomes a deterministic conflict
  copy that `/dream` merges later.
- On the **first** sync of a project that already has local entries, expect one notice
  (`simple-memory: memory sync notice: …`) that same-named entries may land as conflict copies. It is
  not a failure and it does not repeat for that baseline.
- Manual commands: `/memory sync` (= `status`, a strict dry-run) / `pull` / `push` / `remote <url>` /
  `unlock [--force]` (clears the root `.sync/sync.lock` left behind by a crash).
- **No exit-flush**: `agent/disposed` is not reliable in a long-lived host, so dsh does not attempt a
  push on session teardown. Unpublished writes are picked up by the next `agent/created` startup round
  (one `push()` that both converges remote changes and retries anything left over) or by the next
  debounced write-trigger push (`sync.pushOnWrite`, default on).

Full semantics: [cross-device sync](https://github.com/yandy/simple-memory/blob/main/docs/reference/dsh-memory.zh.md#跨设备同步).

## Real differences from pi

- Sub-sessions are persisted by the host (dsh has no per-session persistence switch), so the session log
  grows.
- There is no hard turn limit; `maxTurns` is best-effort and only the timeout is a hard stop.
- `/dream` returns "started" immediately, with no confirmation prompt — the summary goes to the host log.
- There is no "time to tidy up" nudge; only an explicit `/dream`.
- `/deep-dream` returns "started" immediately and runs as two independent zero-tool calls: no worker, no
  debug sub-session, so `deepDream.sessionPersistence` writes nothing on this side.
- The extract prompt has no AGENTS.md block (dsh assembles it as opaque text with no stable marker).
- The index is not frozen: dsh reassembles the system prompt every step, so the index is an
  asynchronously refreshed snapshot. Sync runs to completion **before** the first snapshot refresh of a
  session, so a startup pull is already visible in the very first `memory_index` render.
- Sync configuration lives in the cordis row config (this side has no JSON extension-config file), and there
  is no exit-flush push (see above).

## Requirements

- dsh `>=0.2.2-rc.1 <0.3.0` (the host refuses to load a plugin whose `engines.dsh` does not match)
- Node `>=24.9.0`

## Docs

- [Reference](https://github.com/yandy/simple-memory/blob/main/docs/reference/dsh-memory.zh.md) (in Chinese): full configuration, cross-device sync, models, verification status, implementation limits
- [Architecture and hard constraints](https://github.com/yandy/simple-memory/blob/main/docs/guides/architecture.md)
- [Dependency management](https://github.com/yandy/simple-memory/blob/main/docs/guides/dependencies.md)

MIT
