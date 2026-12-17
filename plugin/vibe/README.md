# Vibe mode for opencode-hop

A port of omp's `/vibe` director mode. The current session becomes the
**director**: it stops editing/running/building itself, splits work into
workstreams, hands each to a persistent worker session, and verifies the
results by reading files.

## Use

```
/vibe
```

toggles vibe mode on the current session (announced via a session
instruction entry, so the toggle itself costs no model turn). While it is on:

- the director's toolset is `read`, `todowrite`, and the five vibe tools
  (a hook rejects everything else, including inside Code Mode calls);
- the system prompt gains the director instructions;
- finished worker turns are delivered back to the director automatically.

Run `/vibe` again to leave the mode; live workers are terminated.

| Tool | What it does |
|---|---|
| `vibe_spawn {cli, prompt, name?}` | Start a persistent worker session. `fast` = `general` agent (mechanical work), `good` = `build`/`TJK` agent (hard work). The worker starts blank — the brief must carry files, constraints, and acceptance criteria. Returns immediately. |
| `vibe_send {session, message}` | Follow up on a worker (it keeps its context). Idle → new turn; busy → steered into the running turn. |
| `vibe_wait {sessions?, timeout?}` | Block until one watched worker finishes its turn (default 30s). Only when you cannot proceed without the result; a claimed result is not delivered again. |
| `vibe_kill {session}` | Abort the worker's turn and discard the session (transcript stays in that session). |
| `vibe_list {}` | Roster: id, flavor, state, turns, model, latest activity. Killed sessions collapse to one trailing line. |

One session per workstream: spawn once, then keep using `vibe_send` on the
same session. Never respawn for follow-ups.

## Install

The installer (`install.sh` / `install.ps1`) copies this folder to
`~/.config/opencode/plugins/vibe/` (global plugin discovery) and updates it
on upgrade. Manual install is the same copy. From a checkout:

```bash
mkdir -p ~/.config/opencode/plugins/vibe
cp plugin/vibe/index.js plugin/vibe/runtime.js ~/.config/opencode/plugins/vibe/
```

Then restart the opencode-hop service (`opencode-hop service restart`) so the
running server loads it.

### Release asset

Releases ship `vibe.tar.gz` next to the binaries/registrar. Its layout is
either `vibe/index.js` + `vibe/runtime.js` or both files at the archive root.
A failed download keeps an already installed copy, but a **checksum mismatch is
fatal**: `SHA256SUMS` must carry an entry for `vibe.tar.gz` and the bytes must
match, because the plugin is executable code the host loads. A copy built from
this source tree is kept at the repo root as `vibe.tar.gz`; rebuild it after
changing the plugin with:

```bash
mkdir -p /tmp/vibe-asset/vibe
cp plugin/vibe/index.js plugin/vibe/runtime.js /tmp/vibe-asset/vibe/
tar --sort=name --mtime='2026-12-15 00:00:00 UTC' --owner=0 --group=0 --numeric-owner \
  -cf - -C /tmp/vibe-asset vibe | gzip -n > vibe.tar.gz
gh release upload v2.5.1 vibe.tar.gz --clobber   # or the release being cut
```

### Options

Auto-discovered copies take no options. To pin agents/models, register the
installed directory in `opencode.json` instead:

```jsonc
{
  "plugins": [
    {
      "package": "/home/you/.config/opencode/plugins/vibe",
      "options": {
        "fastAgent": "general",
        "goodAgent": "build",
        "fastModel": "provider/model-id",
        "goodModel": "provider/model-id",
        "maxWorkers": 8
      }
    }
  ]
}
```

Model format is `providerID/modelID` (split at the first `/`). Without model
options, workers inherit the director session's model selection.
`maxWorkers` caps live workers per director (default 8, `0` = unlimited);
`vibe_wait` timeouts are clamped to 600s. Parameter aliases `sessionID` /
`sessionIDs` are accepted alongside the canonical `session` / `sessions`.

## Development

- `runtime.js` — the registry/state machine over an injected session API and
  JSON storage. No host imports.
- `index.js` — the thin `@opencode/plugin` adapter (tools, `/vibe` command,
  hooks).
- `runtime.test.mjs` — unit tests over a fake session API:

```bash
node --test plugin/vibe/runtime.test.mjs
```

- `index.test.mjs` — wiring tests for the adapter (tools, command, hooks,
  guard) with the host module stubbed via `test-support/`:

```bash
node --import ./plugin/vibe/test-support/register.mjs --test plugin/vibe/index.test.mjs
```

- `test-support/multiprocess.test.mjs` — three real OS processes sharing one
  roster (lease merge, ordering, one-delivery-per-turn):

```bash
node --test plugin/vibe/test-support/multiprocess.test.mjs
```

Do NOT run `node --test plugin/vibe/`: it would treat `index.js` as a test file
and skip the loader stub. Run the three suites explicitly as shown above.

## Adaptations from omp

- Workers are deliberately *independent* sessions, not children of the
  director: the host auto-delivers its own `<background-result>` synthetic
  for child sessions, which would duplicate vibe's `<vibe-turn>` delivery.
  The persisted roster keeps the director↔worker linkage instead. Flavors
  map to opencode agents instead of omp's `sonic`/`task` roles.
- Worker output is markup-escaped inside `<vibe-turn>` delivery, so a
  response cannot forge turn structure or status. Killed tombstones are
  pruned to the newest 50 in persisted rosters.
- Mid-turn `vibe_send` messages are counted (`queued`) while the turn runs,
  matching omp's roster.
- `context()` has no paging on this host (every `limit`/`tail`/`after`/
  `offset` opt-in returns the full transcript — measured, not assumed); a
  result read costs ~0.3 ms per recorded message, so the linear full read is
  acceptable and no windowing is applied.
- Concurrency is verified, not assumed: `test-support/multiprocess.test.mjs`
  runs three separate OS processes against one shared roster and asserts no
  worker is lost (lease merge path exercised).
- Response text comes from the last assistant message that has any, so a
  final tool-calls-only message no longer blanks the result.
- Roster ownership: a live lease (heartbeat every write, 30s window) means
  another window's roster is merged, never clobbered; a stale lease (crashed
  writer) is taken over by the next write. Structured counters
  (`turnsStarted`, `turnsSettled`, `deliveriesDeferred`, `storageFailures`,
  `leaseLost`, `orphansMarked`) are exposed through `runtime.stats()` and the
  mode-off announcement.
- Host capability probe at setup: a host without `session.synthetic`,
  `instructions.entry` or session hooks degrades exactly one feature (results
  stay readable through `vibe_wait`, mode changes fall back to logs) instead
  of failing a turn.
- Delivery timing: a background sweeper flushes finished results every 15 s,
  so delivery no longer depends on the director acting (verified live: a
  worker finished after the headless CLI had exited and its `<vibe-turn>`
  still arrived). The host fires no idle hook for non-child sessions, so the
  sweeper is what covers headless runs; an attached TUI session is immediate.
  `vibe_wait` is always synchronous and takes precedence — the sweep, the
  idle hook, `vibe_list` and `vibe_wait` compete through one per-child claim,
  so a turn is reported exactly once. Failed deliveries stay pending and are
  retried by the next sweep or flush.
- Cross-process safety covers roster merges (atomic mkdir lock per workspace)
  and single delivery per turn. The delivery claim is written into shared
  storage before sending and **released on every failure** (host without
  `synthetic`, refused synthetic, storage outage), so a failed send is retried
  instead of consuming the turn; duplicate-delivery races within one process,
  between the sweep and `vibe_wait`, and between two processes are pinned by
  tests. A process crash between claim and send is recovered at the next server
  start: the boot marker proves the claimant is gone, its stranded claim is
  released, and the sweeper delivers the turn (pinned by a test).
- Headless `run` has no slash-command routing, so a leading `/vibe` or
  `/vibe <task>` prompt toggles via the prompt hook (bare `/vibe` there
  still costs one model turn — the rewritten instruction is the prompt).
- Toggling off persists the OFF **before** interrupting workers, so a crash
  mid-toggle still leaves a durable off. If that write fails the toggle
  reports `persistFailed`; worker tombstones are never treated as an
  off-intent (mode can stay on with every worker killed deliberately).
- Crash recovery: if the server process dies mid-turn, the host leaves the
  session `busy` forever; plugin setup reconciles such stale in-flight
  turns to idle/cancelled on startup (verified with `kill -9`). This uses a
  storage boot marker with heartbeat: a *changed* boot id triggers
  reconciliation, the same id (second location, plugin reload) skips it, so
  legitimately long turns are never false-orphaned.
- State refresh trusts `busy`/`idle` timestamps over `outcome`: the host
  keeps the previous turn's outcome visible during later turns (verified
  live), so outcome alone never marks a turn idle.
- Turns prompted into a worker outside `vibe_send` (e.g. directly in the
  TUI) are detected on their idle event and delivered like vibe turns.
- Steering uses the session prompt `delivery: "steer"`; there is no omp-style
  settling distinction exposed by the API.
- There are no `history://` / `agent://` links in opencode; transcripts are
  named by session id.
- The roster, tombstones, and mode-exit cleanup persist in plugin storage
  scoped per director session instead of omp's session-file entries.
