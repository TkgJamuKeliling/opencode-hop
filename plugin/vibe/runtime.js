// Vibe mode runtime: a director session spawns persistent worker sessions,
// directs them with send/wait/kill/list, and receives each finished turn as a
// synthetic message. Pure logic over an injected session API (the plugin
// context's session domain) and a JSON storage, so it can be unit-tested
// without a running OpenCode server. Behavior follows omp's /vibe mode:
// state machine starting|running|idle|dead, fast/good flavors, turn-result
// delivery, killed sessions collapse in the roster.

import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const VIBE_TOOL_NAMES = ["vibe_spawn", "vibe_send", "vibe_wait", "vibe_kill", "vibe_list"];

const TRACE_CAP = 40;
const GIST_LEN = 120;
const OUTPUT_CAP = 6000;
const WAIT_POLL_MS = 500;
const DEFAULT_WAIT_MS = 30_000;
const HIDDEN_KILLED_CAP = 8;
const DEFAULT_MAX_WORKERS = 8;
const KILLED_KEEP = 50;
const DEAD_RETAIN_MS = 600_000;
const LEASE_MS = 30_000;

export function validateVibeOptions(options = {}) {
  const warnings = [];
  for (const key of ["fastModel", "goodModel"]) {
    const v = options[key];
    if (v !== undefined && (typeof v !== "string" || !v.includes("/"))) {
      warnings.push(`vibe option ${key}=${JSON.stringify(v)} is not "providerID/modelID"; it will be ignored.`);
    }
  }
  for (const key of ["fastAgent", "goodAgent"]) {
    const v = options[key];
    if (v !== undefined && typeof v !== "string") {
      warnings.push(`vibe option ${key} must be a string agent id; got ${JSON.stringify(v)}.`);
    }
  }
  if (options.maxWorkers !== undefined && (!Number.isFinite(options.maxWorkers) || options.maxWorkers < 0)) {
    warnings.push(`vibe option maxWorkers=${options.maxWorkers} is invalid; using default ${DEFAULT_MAX_WORKERS}.`);
  }
  return warnings;
}
const MAX_WAIT_MS = 600_000;

// Tools a vibe-mode director may call itself; everything else is rejected.
// Workspace/task write tools — always blocked for a director, whether called
// directly or through an inner host-gated event. `execute` is the Code Mode
// container (on that event only tools.<name>(…) calls are judged).
export const DIRECTOR_FORBIDDEN_TOOLS = new Set([
  "bash",
  "shell",
  "write",
  "edit",
  "apply_patch",
  "ast_edit",
  "search",
  "grep",
  "glob",
  "find",
  "task",
  "agent",
]);
export const DIRECTOR_ALLOWED_TOOLS = new Set(["read", "todowrite", "todo", "execute", ...VIBE_TOOL_NAMES]);

export function collectStrings(value, depth = 0) {
  const out = [];
  const walk = (v, d) => {
    if (typeof v === "string") out.push(v);
    else if (v && typeof v === "object" && d < 5) for (const inner of Object.values(v)) walk(inner, d + 1);
  };
  walk(value, depth);
  return out;
}

// Pure form of the execute.before guard: returns the error message to throw,
// or null when the call may proceed. Code Mode calls arrive under the
// `execute` container, so inner tools.<name>(…) calls are scanned in every
// string of the input; direct calls use the tool name itself.
// Every event is judged on its OWN tool name (verified: the host fires one
// execute.before/after pair per inner tool, codemode: true, and the input of
// an inner `shell` event is {command, workdir}, not code). Scanning `execute`
// input text for tools.<name>(…) false-positives on director code that
// merely names or regex-tests those calls while using an allowed tool.
// `enabled` is tri-state: true (director), false (known non-director), or
// null/undefined (roster not loaded yet). Unknown must not mean "director":
// that allowed vibe_spawn from any cold session, and it also blocked bash on
// the first tool call of every non-vibe session (verified both ways).
export function guardToolCall({ enabled, tool, input }) {
  if (enabled === null || enabled === undefined) {
    if (VIBE_TOOL_NAMES.includes(tool)) {
      return "Vibe tools are unavailable here; only the vibe-mode session can direct workers. Run /vibe first.";
    }
    if (DIRECTOR_FORBIDDEN_TOOLS.has(tool) || !DIRECTOR_ALLOWED_TOOLS.has(tool)) {
      return `Cannot ${tool} while this session's vibe state is still loading. Retry in a moment.`;
    }
    return null; // read/todo/execute stay usable
  }
  if (!enabled) {
    return VIBE_TOOL_NAMES.includes(tool)
      ? "Vibe tools are unavailable here; only the vibe-mode session can direct workers. Run /vibe first."
      : null;
  }
  if (DIRECTOR_FORBIDDEN_TOOLS.has(tool)) {
    return `Cannot ${tool} while vibe mode is active. Direct workers with vibe_spawn/vibe_send and verify with read.`;
  }
  if (!DIRECTOR_ALLOWED_TOOLS.has(tool)) {
    return `Cannot ${tool} while vibe mode is active. Direct workers with vibe_spawn/vibe_send and verify with read.`;
  }
  return null;
}

// Cross-process mutual exclusion for the host storage. Two opencode windows
// share it, and a read-modify-write roster without locking loses records
// (measured: ~40% of concurrent three-process runs dropped a worker). The lock
// is an atomic mkdir in the OS temp dir; when it cannot be taken the operation
// still runs unlocked (no worse than before) instead of failing.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createHashStable(value) {
  const text = String(value);
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  return hash.toString(16);
}

export async function withRosterLock(fn, scope = "default") {
  // One lock per storage scope: two checkouts (different workspaces/DBs) must
  // not serialize against each other, while both windows of one workspace do.
  const lockPath = join(tmpdir(), `opencode-vibe-roster-${createHashStable(scope)}.lock`);
  const ownerFile = join(lockPath, "owner");
  const token = `p${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // Waiting is bounded by the holder's liveness, not by a short timer: a
  // contender that gave up after 5s ran UNLOCKED and silently broke the
  // exclusivity guarantee (measured: a 12s holder overlapped a "waiter").
  // Give up only when locking is unsupported, or after a long safety cap.
  const deadline = Date.now() + 120_000;
  let held = false;
  let heartbeat;
  // Async polling, never Atomics.wait: blocking the event loop would stall the
  // whole server for every storage call.
  while (!held) {
    try {
      mkdirSync(lockPath);
      held = true;
      try {
        writeFileSync(ownerFile, token);
      } catch {}
      // A directory's mtime is not a reliable heartbeat (measured: utimesSync
      // on the dir does not refresh what a peer reads). Touch the owner FILE
      // instead and judge liveness from that file's mtime.
      heartbeat = setInterval(() => {
        try {
          utimesSync(ownerFile, new Date(), new Date());
        } catch {}
      }, 1000);
      heartbeat.unref?.();
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") return fn(); // locking unsupported here
      try {
        // Only a holder whose owner file stopped advancing for 10s counts as
        // crashed; a live holder keeps refreshing it every second.
        let stamp = 0;
        try {
          stamp = statSync(ownerFile).mtimeMs;
        } catch {
          stamp = statSync(lockPath).mtimeMs;
        }
        if (Date.now() - stamp > 10_000) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {}
      if (Date.now() > deadline) return fn(); // degraded, not broken
    }
    await sleep(2);
  }
  const release = () => {
    clearInterval(heartbeat);
    try {
      // Never delete a lock we no longer own (reaped as stale and retaken).
      if (readFileSync(ownerFile, "utf8") !== token) return;
    } catch {}
    try {
      rmSync(lockPath, { recursive: true, force: true });
    } catch {}
  };
  try {
    return await fn();
  } finally {
    release();
  }
}

export function lockedStorage(storage, scope = "default") {
  if (!storage) return storage;
  return {
    ...storage,
    get: storage.get ? (key) => withRosterLock(() => storage.get(key), scope) : undefined,
    set: storage.set ? (key, value) => withRosterLock(() => storage.set(key, value), scope) : undefined,
    remove: storage.remove ? (key) => withRosterLock(() => storage.remove(key), scope) : undefined,
    scan: storage.scan ? (input) => withRosterLock(() => storage.scan(input), scope) : undefined,
    // Atomic read-modify-write under the same lock: the runtime's roster
    // merge depends on no peer interleaving between its read and its write.
    update: storage.set
      ? (key, mutator) =>
          withRosterLock(async () => {
            const current = storage.get ? await storage.get(key) : undefined;
            const next = await mutator(current);
            if (next !== undefined) await storage.set(key, next);
            return next;
          }, scope)
      : undefined,
  };
}


const gistOf = (text) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, GIST_LEN);

// Prompt-hook fallback parsing: a bare "/vibe" or "/vibe <task>" at the very
// start of a prompt toggles vibe mode. Returns {task} ("" for bare) or null
// when the text is not a vibe invocation.
// A `/vibe <task>` command already toggled the mode and re-sent the task text;
// the prompt hook must not treat that same text as a second toggle (verified:
// it flipped the mode straight back off).
const commandRoutedTasks = new Set();

export function markCommandRouted(task) {
  if (typeof task !== "string" || !task.trim()) return;
  commandRoutedTasks.add(task.trim());
  if (commandRoutedTasks.size > 32) {
    for (const old of commandRoutedTasks) {
      commandRoutedTasks.delete(old);
      if (commandRoutedTasks.size <= 16) break;
    }
  }
}

export function consumeCommandRouted(text) {
  const key = typeof text === "string" ? text.trim() : "";
  if (!key || !commandRoutedTasks.has(key)) return false;
  commandRoutedTasks.delete(key);
  return true;
}

export function parseVibePrompt(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/^\s*\/vibe(?:\s+([\s\S]*?))?\s*$/);
  if (!match) return null;
  return { task: (match[1] ?? "").trim() };
}

const DEFAULT_TOOLSET = ["read", "write", "edit", "apply_patch", "search", "glob", "find", "task"];

export function directorPrompt({ todoAvailable = false, toolset = DEFAULT_TOOLSET } = {}) {
  const listed = [`\`read\``]
    .concat(toolset.filter((name) => name !== "read").map((name) => `\`${name}\``))
    .concat(todoAvailable ? ["`todowrite`"] : [])
    .concat(VIBE_TOOL_NAMES.map((name) => `\`${name}\``))
    .join(", ");
  const tools = listed;
  const hasContainer = toolset.includes("execute");
  return `<vibe-mode>
Vibe mode ON. You are DIRECTOR: drive worker sessions, full coding agents with every normal tool; NEVER edit, run, grep, or build yourself. Verify work by reading files.

Toolset: ${tools}.${
    hasContainer
      ? `
\`execute\` is the Code Mode container and the ONLY way you run code: inner calls are event-gated and every coding tool (\`write\`, \`edit\`, \`apply_patch\`, \`shell\`, \`search\`, \`task\`…) is rejected with an error. Do not plan around them or describe scripts you would write — brief a worker instead.`
      : ""
  }

# Workers

- \`fast\`: low-latency model; mechanical, well-specified work — renames, small fixes, boilerplate, data collection, tests and output reports.
- \`good\`: strong model; design, tricky debugging, multi-file refactors, judgment-heavy work.

Sessions: persistent worker conversations; remember instructions and work. One session per workstream; keep it on that workstream. Spawn once, then use the SAME session for follow-ups; NEVER respawn it.

Steering: a send to a mid-turn worker is a steer — it reaches the running turn at its next step and carries no separate text unless you write one. Send text only when you must correct course; a text-less steer is accepted.

# Direction

1. Split requests into independent workstreams.
2. \`vibe_spawn\` each with a complete self-contained brief: files, constraints, acceptance criteria. Workers start blank; never see this conversation.
3. Sends/spawns return immediately; results arrive when a worker finishes its turn. Direct other sessions meanwhile; call \`vibe_wait\` only when unable to proceed without a result.
4. On each result, \`read\` touched files to verify claims before building on them; \`vibe_send\` corrections, next step, or review request.
${todoAvailable ? "After reading and verifying a result, use `todowrite` for the parent session list; workers do not own this bookkeeping.\n" : ""}5. Route by difficulty: draft with \`fast\`; escalate to \`good\` if \`fast\` stalls or judgment is needed. \`good\` designs; \`fast\` executes mechanical parts.
6. \`vibe_kill\` stuck sessions or sessions whose workstream is done; \`vibe_list\` if roster lost.

Run sessions concurrently — normally one \`fast\` and one \`good\` on different workstreams. Final outcome yours: verify with \`read\`; do not take a worker's word for it.
</vibe-mode>`;
}

// Worker output is untrusted text inside our markup: neutralise any forged
// vibe markup so a response cannot spoof turn structure or status.
const escapeMarkup = (text) => String(text ?? "").replace(/<(\/?)(vibe-turn|response|activity|error)(?=[\s>])/gi, "&lt;$1$2");

function renderTurnResult(record, result) {
  const trace = result.trace.slice(0, TRACE_CAP);
  const overflow = result.toolCount - trace.length;
  const lines = [
    `<vibe-turn session="${record.id}" cli="${record.cli}" turn="${record.turnCount}" status="${result.status}" duration="${result.duration}"${result.model ? ` model="${result.model}"` : ""}>`,
    `<activity tool-calls="${result.toolCount}" requests="${result.requests}">`,
    ...trace.map((entry) => `- ${entry}`),
  ];
  if (overflow > 0) lines.push(`- … ${overflow} earlier tool call(s) not shown`);
  lines.push("</activity>");
  lines.push(result.truncated ? `<response truncated="true">` : "<response>");
  lines.push(escapeMarkup(result.response || "(no output)"));
  lines.push("</response>");
  if (result.error) lines.push(`<error>${escapeMarkup(result.error)}</error>`);
  lines.push(
    `Session \`${record.id}\` is idle and retains this conversation — continue it with vibe_send. Transcript: session \`${record.id}\`.`,
  );
  lines.push("</vibe-turn>");
  return lines.join("\n");
}

// Extract the last assistant outcome at/after `since` from a context message list.
function extractResult(messages, since, lastAssistantId) {
  const list = Array.isArray(messages) ? messages : [];
  const assistants = list.filter((m) => m && m.type === "assistant");
  // Turn boundary by consumed message id when known (clock-independent and
  // exact); timestamp is only the fallback. A turn's text must never come
  // from an earlier turn: verified bug — a text-less turn used to replay the
  // previous turn's answer through the `since - 1000` window.
  let turnAssistants;
  if (lastAssistantId) {
    const idx = assistants.findIndex((m) => m.id === lastAssistantId);
    if (idx >= 0) turnAssistants = assistants.slice(idx + 1);
  }
  if (!turnAssistants) turnAssistants = assistants.filter((m) => (m.time?.created ?? 0) >= since);
  const msg = turnAssistants[turnAssistants.length - 1];
  if (!msg) {
    return {
      status: "failed",
      response: "",
      toolCount: 0,
      requests: 0,
      trace: [],
      model: null,
      error: "no assistant output recorded",
      lastAssistantId: null,
    };
  }
  // Response text comes from the last assistant message of THIS turn that has
  // any (the final message may be tool-calls only when a turn stops without a
  // final summary); never from an earlier turn, and never from the host's own
  // compaction narration (verified: a compaction summary inside the turn
  // window was delivered as the worker's answer).
  let texts = [];
  for (let i = turnAssistants.length - 1; i >= 0; i -= 1) {
    if (turnAssistants[i].type === "compaction" || turnAssistants[i].metadata?.compaction) continue;
    const found = (Array.isArray(turnAssistants[i].content) ? turnAssistants[i].content : [])
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text);
    if (found.length > 0) {
      texts = found;
      break;
    }
  }
  const trace = [];
  for (const turnMsg of turnAssistants) {
    const parts = Array.isArray(turnMsg.content) ? turnMsg.content : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text" || part.type === "reasoning" || part.type === "step-start" || part.type === "step-finish") continue;
      // Host-recorded inner calls first: state.metadata.toolCalls[].tool.
      // Then Code Mode code (tools.<name>(…)), then direct part names.
      const recorded = part.state?.metadata?.toolCalls;
      if (Array.isArray(recorded) && recorded.length > 0) {
        for (const call of recorded) if (typeof call?.tool === "string" && call.tool) trace.push(call.tool);
        continue;
      }
      const code = part.input?.code ?? part.state?.input?.code ?? part.args?.code;
      const inner = typeof code === "string" ? [...code.matchAll(/\btools\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].map((m) => m[1]) : [];
      if (inner.length > 0) trace.push(...inner);
      else {
        const name = typeof part.tool === "string" ? part.tool : typeof part.name === "string" ? part.name : null;
        if (name) trace.push(name);
      }
    }
  }
  const requests = turnAssistants.length;
  const model = msg.model && msg.model.providerID && msg.model.id ? `${msg.model.providerID}/${msg.model.id}` : null;
  let status = "completed";
  if (msg.finish && msg.finish !== "stop" && msg.finish !== "tool-calls") status = "failed";
  const raw = texts.join("\n").trim();
  const truncated = raw.length > OUTPUT_CAP;
  return {
    status,
    response: truncated ? raw.slice(0, OUTPUT_CAP) : raw,
    truncated,
    toolCount: trace.length,
    requests,
    trace,
    model,
    error: msg.error ? String(msg.error.message ?? msg.error) : null,
    lastAssistantId: msg.id ?? null,
  };
}

export function createVibeRuntime(deps) {
  const {
    session,
    storage,
    options = {},
    agentList = null,
    now = () => Date.now(),
    scope = "",
    owner = `proc-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
  } = deps;
  const OWNER = owner;
  // Roster namespace: one location per window, so server-wide keys and other
  // windows' rosters cannot exhaust the scan page budget.
  const PREFIX = `vibe:${scope}`;

  // Structured counters surfaced through stats() and the mode announcement.
  const counters = {
    turnsStarted: 0,
    turnsSettled: 0,
    deliveriesDeferred: 0,
    storageFailures: 0,
    leaseLost: 0,
    orphansMarked: 0,
    staleWritesRefused: 0,
  };
  // Capability probe (cross-version safety): a host lacking a domain degrades
  // one feature instead of breaking a turn.
  const caps = { instructions: false, synthetic: true, idleHook: false };
  // parentSessionID -> { enabled, workers: Map<id, record> }
  const parents = new Map();
  // childSessionID currently inside deliverPending (see the guard there).
  const delivering = new Set();
  // childSessionID -> parentSessionID
  const childIndex = new Map();

  const storageKey = (parentID) => `${PREFIX}${parentID}`;

  function pruneKilled(state) {
    // Order by creation: stored blobs are not guaranteed chronological, so a
    // lastActivityAt sort could evict the newest tombstones instead.
    const killed = [...state.workers.values()]
      .filter((w) => w.killed)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    for (const record of killed.slice(KILLED_KEEP)) {
      state.workers.delete(record.id);
      childIndex.delete(record.id);
    }
    // Sessions removed outside vibe refresh to state "dead" but were never
    // pruned, so the roster and the persisted blob grew without bound.
    const at = now();
    for (const [id, record] of state.workers) {
      if (record.killed) continue;
      if (record.state === "dead" && at - (record.lastActivityAt ?? 0) > DEAD_RETAIN_MS) {
        state.workers.delete(id);
        childIndex.delete(id);
      }
    }
  }

  // Returns false when the roster could not be written (storage outage).
  async function persist(parentID) {
    const state = parents.get(parentID);
    if (!state) return true;
    pruneKilled(state);
    try {
      // Read-modify-write ONE atomic step. `storage.update(key, mutator)`
      // (provided by the locked storage in index.js) runs the merge and the
      // write under an exclusive cross-process lock; without it we fall back
      // to get+set, which is what a single-window install always did.
      const key = storageKey(parentID);
      const mergeInto = (current) => {
        // Union stored + local on every write: writing only our in-memory map
        // dropped records a peer had just merged in (measured loss).
        const merged = new Map((Array.isArray(current?.workers) ? current.workers : []).map((w) => [w.id, w]));
        for (const [id, ours] of state.workers) {
          const theirs = merged.get(id);
          if (!theirs || (ours.lastActivityAt ?? 0) >= (theirs.lastActivityAt ?? 0)) merged.set(id, ours);
        }
        // Retention applies to the union too, otherwise entries pruned here
        // come straight back from storage on the next write.
        const killedUnion = [...merged.values()]
          .filter((w) => w.killed)
          .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
        for (const record of killedUnion.slice(KILLED_KEEP)) merged.delete(record.id);
        const at = now();
        for (const record of merged.values()) {
          if (!record.killed && record.state === "dead" && at - (record.lastActivityAt ?? 0) > DEAD_RETAIN_MS) {
            merged.delete(record.id);
          }
        }
        const foreign = Boolean(
          current?.lease && current.lease.owner !== OWNER && at - (current.lease.at ?? 0) < LEASE_MS,
        );
        if (foreign) {
          if (!state.foreign) counters.leaseLost += 1;
          state.foreign = true;
        } else {
          state.foreign = false;
        }
        return {
          enabled: foreign ? current.enabled === true : state.enabled,
          workers: [...merged.values()],
          lease: foreign ? current.lease : { owner: OWNER, at },
        };
      };
      if (storage.update) {
        await storage.update(key, mergeInto);
      } else {
        await storage.set(key, mergeInto(await storage.get(key)));
      }
      state.persistFailed = false;
      return true;
    } catch {
      // In-memory roster keeps working this process; callers that must not
      // lose a record (delivery) check the result and retry later.
      state.persistFailed = true;
      counters.storageFailures += 1;
      return false;
    }
  }

  const loadPromises = new Map();
  function ensureLoaded(parentID) {
    const existing = parents.get(parentID);
    // A state whose load failed is not authoritative: retry instead of
    // short-circuiting, or a single transient storage error would pin
    // enabled=false for the process lifetime and let a director run bash.
    if (existing && !loadPromises.has(parentID) && !existing.loadFailed) return Promise.resolve(existing);
    if (existing?.loadFailed && !loadPromises.has(parentID)) parents.delete(parentID);
    if (loadPromises.has(parentID)) return loadPromises.get(parentID);
    const state = { enabled: false, workers: new Map(), persistFailed: false, foreign: false, loadFailed: false };
    parents.set(parentID, state);
    const promise = (async () => {
      try {
        // Scoped key first; fall back to the pre-scope global key so rosters
        // written by an earlier plugin build keep their mode and workers.
        let saved = await storage.get(storageKey(parentID));
        if (!(saved && typeof saved === "object") && PREFIX !== "vibe:") {
          saved = await storage.get(`vibe:${parentID}`);
        }
        if (saved && typeof saved === "object") {
          state.enabled = saved.enabled === true;
          for (const record of Array.isArray(saved.workers) ? saved.workers : []) {
            if (record && record.id) {
              state.workers.set(record.id, record);
              childIndex.set(record.id, parentID);
            }
          }
        }
        state.loadFailed = false;
      } catch {
        // Start empty for now, but remember that this is a guess: the next
        // lookup retries rather than trusting enabled=false.
        state.loadFailed = true;
      }
      loadPromises.delete(parentID);
      return state;
    })();
    loadPromises.set(parentID, promise);
    return promise;
  }

  // After a server restart the in-memory index is empty; rebuild it from
  // persisted rosters so turn results still find their director. Scans page
  // through storage once; a completed scan is cached so later misses (the
  // director's own idle events, unrelated sessions) don't rescan every time.
  // A completed scan is only trusted while the key count is stable: discovering
// a vibe: key after "done" invalidates it, and stored keys are not ordered
// (verified: a new director's blob sorted before older ones and was skipped).
  let indexScanComplete = false;
  let scannedKeyCount = 0;
  async function loadAllParents() {
    if (indexScanComplete) {
      try {
        const probe = await storage.scan({ prefix: PREFIX, limit: 1 });
        const total = Number.isFinite(probe?.total) ? probe.total : null;
        if (total !== null && total !== scannedKeyCount) indexScanComplete = false;
      } catch {
        // Keep the cached result.
      }
    }
    if (indexScanComplete) return;
    try {
      const seen = new Set();
      let cursor;
      let exhausted = false;
      for (let page = 0; page < 500 && !exhausted; page += 1) {
        const result = await storage.scan({ prefix: PREFIX, limit: 100, ...(cursor ? { cursor } : {}) });
        const entries = result?.entries ?? [];
        for (const entry of entries) seen.add(entry.key);
        if (entries.length < 100 || !result?.cursor || result.cursor === cursor) exhausted = true;
        else cursor = result.cursor;
      }
      if (!exhausted) {
        // Beyond our page budget: never cache a partial index.
        indexScanComplete = false;
        return;
      }
      for (const key of seen) {
        const parentID = String(key).slice("vibe:".length);
        if (!parents.has(parentID)) await ensureLoaded(parentID);
      }
      scannedKeyCount = seen.size;
      indexScanComplete = true;
    } catch {
      // Nothing to rebuild from; a later call may retry.
    }
  }

  async function ensureIndexed(childID) {
    if (childIndex.has(childID)) return true;
    await loadAllParents();
    return childIndex.has(childID);
  }

  // Server-process start reconciliation: a turn still marked in flight whose
  // session busy timestamp is at/before the cutoff (last heartbeat of the
  // previous process) belongs to that process (the host does not reconcile
  // crash-interrupted sessions: verified live with kill -9, get() keeps the
  // stale busy time). Note outcome is NOT a signal here: the host leaves the
  // previous turn's outcome in place during later busy turns, so timestamps
  // are the only authority. Orphaned records read idle/cancelled; a
  // genuinely new host-side turn clears the flag (see refreshRecord).
  // A process that died between claiming a turn and sending it leaves
  // deliveredTurn at the claimed turn with no send. The session is idle now,
  // and this process's boot marker proves the claimant is gone, so the claim
  // cannot be live. Drop it and let the sweeper deliver the turn (verified
  // repro: without this the recovered result never arrived).
  function releaseStrandedClaim(record) {
    if (record.killed) return;
    if (record.turnInFlight) return;
    if ((record.deliveredTurn ?? 0) === 0 || record.deliveredTurn < record.turnSeq) return;
    // Only an unfinished CLAIM is stranded. A delivered turn has the same
    // deliveredTurn shape, and releasing it would re-send it on every restart
    // (verified repro: a normal restart re-delivered an already-sent turn).
    // Records written before deliveryState existed are treated as SENT: a
    // duplicate is worse than a rare lost turn, and every new write is stamped.
    if (record.deliveryState === "sent") return;
    record.deliveredTurn = record.turnSeq - 1;
    record.deliveredAt = 0;
    record.deliveryState = null;
    record.strandedClaimReleased = true;
  }

  async function reconcileOrphans(cutoffTs) {
    await loadAllParents();
    let marked = 0;
    for (const [parentID, state] of parents) {
      let touched = false;
      for (const record of state.workers.values()) {
        if (record.killed || !record.turnInFlight || record.orphaned) continue;
        let busy = 0;
        let idle = 0;
        try {
          const info = await session.get({ sessionID: record.id });
          busy = info?.time?.busy ?? 0;
          idle = info?.time?.idle ?? 0;
        } catch {
          record.orphaned = true;
          record.orphanBusyAt = record.turnStartedAt ?? 0;
          record.turnInFlight = false;
          record.state = "idle";
          record.lastOutcome = "interrupted";
          releaseStrandedClaim(record);
          counters.orphansMarked += 1;
          touched = true;
          marked += 1;
          continue;
        }
        if (busy > 0 && busy > idle && busy <= cutoffTs) {
          record.orphaned = true;
          record.orphanBusyAt = busy;
          record.turnInFlight = false;
          record.state = "idle";
          record.lastOutcome = "interrupted";
          releaseStrandedClaim(record);
          counters.orphansMarked += 1;
          touched = true;
          marked += 1;
        }
      }
      if (touched) await persist(parentID);
    }
    return marked;
  }

  // Boot-marker protocol (storage key "__boot", outside the vibe: prefix):
  // the host heartbeat-updates {id, at} while a server process lives. At
  // setup, a marker with a *different* boot id means a previous process
  // died; reconcile everything busy at/before its last heartbeat (+slack).
  // Same boot id (second location, plugin reload) skips reconciliation, so
  // legitimately running long turns are never false-orphaned.
  async function reconcileOnBoot(bootId) {
    let prev = null;
    try {
      prev = await storage.get("__boot");
    } catch {
      prev = null;
    }
    let marked = 0;
    if (!prev || prev.id !== bootId) {
      // A fresh marker from a DIFFERENT id means another live process (second
      // window/location) owns these turns: verified bug — reconciling then
      // falsely orphaned its in-flight turns and clobbered the shared roster.
      // Only a stale marker (no heartbeat for a while) proves a dead process.
      const freshMs = 90_000;
      const fresh = prev?.at && now() - prev.at < freshMs;
      if (!fresh) {
        const cutoff = prev?.at ? prev.at + 30_000 : now() - 15_000;
        marked = await reconcileOrphans(cutoff);
        // A process that died between claiming a turn and sending it leaves the
        // claim behind; with the claimant provably gone, release it so the
        // sweeper delivers the recovered result (verified repro).
        for (const [parentID, state] of parents) {
          let touched = false;
          for (const record of state.workers.values()) {
            if (record.killed || record.turnInFlight) continue;
            if (record.turnSeq > 0 && (record.deliveredTurn ?? 0) >= record.turnSeq && record.deliveryState === "claimed") {
              releaseStrandedClaim(record);
              touched = true;
            }
          }
          if (touched) await persist(parentID);
        }
      }
    }
    await touchBoot(bootId);
    return marked;
  }

  async function touchBoot(bootId) {
    try {
      await storage.set("__boot", { id: bootId, at: now() });
    } catch {
      // Best effort heartbeat.
    }
  }

  // "Is this session a vibe director?" asked from a SYNCHRONOUS guard hook.
  // A cold runtime (first tool of a second window) has not loaded the roster
  // yet, and a failed load must not be mistaken for "mode off" (verified
  // bypass). Unknown is therefore its own answer: guardToolCall treats it as
  // neither director nor non-director — it refuses vibe tools and edit/shell
  // tools while still allowing read/todo — and the roster is loaded in the
  // background so the next call is exact.
  function peekEnabled(parentID) {
    return parents.get(parentID)?.enabled === true;
  }

  // Tri-state variant for the synchronous guard hook: true = director,
  // false = known non-director, null = roster not loaded (yet). It never
  // guesses "director"; the guard has an explicit unknown branch. Other
  // callers keep the exact in-memory answer from peekEnabled.
  const pendingPeek = new Set();
  function peekEnabledOrUnknown(parentID) {
    const state = parents.get(parentID);
    if (state && !state.loadFailed) return state.enabled === true;
    if (state?.loadFailed && !pendingPeek.has(parentID)) {
      // Retry the failed load in the background; stay unknown until it lands.
      pendingPeek.add(parentID);
      ensureLoaded(parentID)
        .catch(() => {})
        .finally(() => pendingPeek.delete(parentID));
      return null;
    }
    if (!pendingPeek.has(parentID)) {
      pendingPeek.add(parentID);
      ensureLoaded(parentID)
        .catch(() => {})
        .finally(() => pendingPeek.delete(parentID));
    }
    return null; // unloaded: neither director nor confirmed non-director
  }

  function isWorker(childID) {
    return childIndex.has(childID);
  }

  // True when a send to `ref` would steer (no message needed for that).
  function canSteer(parentID, ref) {
    const state = parents.get(parentID);
    if (!state || !ref) return false;
    try {
      const record = findRecord(state, ref);
      return !record.killed && record.state !== "dead" && (record.turnInFlight || record.state === "running");
    } catch {
      return false;
    }
  }

  function sessionRefOf(input) {
    if (!input || typeof input !== "object") return undefined;
    return input.session ?? input.sessionID ?? input.sessionId;
  }

  function findRecord(state, ref) {
    if (typeof ref !== "string" || !ref.trim()) throw new Error("A vibe session id is required.");
    const key = ref.trim();
    const workers = [...state.workers.values()];
    const byId = workers.find((w) => w.id === key);
    if (byId) return byId;
    const byName = workers.filter((w) => w.name === key);
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) throw new Error(`Ambiguous vibe session "${key}": ${byName.map((w) => w.id).join(", ")}.`);
    const prefixed = workers.filter((w) => w.id.startsWith(key) || (w.name && w.name.startsWith(key)));
    if (prefixed.length === 1) return prefixed[0];
    if (prefixed.length > 1) throw new Error(`Ambiguous vibe session "${key}": ${prefixed.map((w) => w.id).join(", ")}.`);
    throw new Error(`No vibe session matches "${key}". Use vibe_list to see sessions.`);
  }

  async function resolveFlavor(cli) {
    if (cli === "fast") {
      return { agent: options.fastAgent ?? "general", model: options.fastModel ?? null };
    }
    let agent = options.goodAgent ?? null;
    if (!agent && agentList) {
      try {
        const ids = await agentList();
        agent = ["build", "TJK"].find((id) => ids.includes(id)) ?? ids[0] ?? "build";
      } catch {
        agent = "build";
      }
    }
    return { agent: agent ?? "build", model: options.goodModel ?? null };
  }

  function parseModel(ref) {
    if (typeof ref !== "string" || !ref.includes("/")) return null;
    const slash = ref.indexOf("/");
    return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1) };
  }

  // Tri-state: true busy, false idle, null the session no longer exists.
  // Treating a vanished session as "idle" made vibe_send happily prompt a
  // session the host had already dropped (verified).
  async function busyState(childID) {
    try {
      const info = await session.get({ sessionID: childID });
      const busy = info?.time?.busy ?? 0;
      const idle = info?.time?.idle ?? 0;
      return busy > 0 && busy >= idle;
    } catch {
      return null;
    }
  }

  async function refreshRecord(record) {
    if (record.killed) {
      record.state = "dead";
      return record;
    }
    try {
      const info = await session.get({ sessionID: record.id });
      const busy = info?.time?.busy ?? 0;
      const idle = info?.time?.idle ?? 0;
      // Timestamps are authoritative: the host keeps the previous turn's
      // outcome visible during later busy turns (verified live), so outcome
      // must never override busy>idle. Outcome describes the last completed
      // turn and is only trusted once idle>=busy.
      if (record.orphaned && !(busy !== record.orphanBusyAt && busy > idle && busy > 0)) {
        // Orphaned by a previous server process; stays idle until the host
        // starts a genuinely new turn (newer busy timestamp clears it).
        record.state = "idle";
        record.turnInFlight = false;
      } else if (busy > 0 && busy > idle) {
        record.orphaned = false;
        record.state = "running";
        record.turnInFlight = true;
      } else if (idle > 0 && idle >= busy && idle >= (record.turnStartedAt ?? 0)) {
        // idle>=turnStartedAt: the idle stamp belongs to a turn that started
        // after we opened this one locally but before the host stamped its
        // busy time — that must not clobber the just-opened turn.
        record.state = "idle";
        record.turnInFlight = false;
        record.lastIdleAt = idle;
        if (info?.outcome) record.lastOutcome = info.outcome;
      }
      if (info?.agent) record.agent = info.agent;
      if (info?.model && info.model.providerID && info.model.id) {
        record.model = `${info.model.providerID}/${info.model.id}`;
      }
    } catch {
      record.state = "dead";
      record.turnInFlight = false;
      record.gist = "session unavailable";
    }
    return record;
  }

  async function readResult(record) {
    // A worker session that no longer exists would throw from context(); give
    // up on it instead of re-reading its full transcript on every flush.
    if (record.deadRead) throw new Error("session removed; result unreadable");
    let messages;
    try {
      messages = await session.context({ sessionID: record.id });
    } catch (error) {
      if (/no such session|not found|removed/i.test(String(error?.message ?? error))) record.deadRead = true;
      throw error;
    }
    const result = extractResult(messages, record.turnStartedAt ?? 0, record.lastAssistantId);
    if (result.lastAssistantId) record.lastAssistantId = result.lastAssistantId;
    let status = result.status;
    if (record.lastOutcome === "failed") status = "failed";
    else if (record.lastOutcome === "interrupted") status = "cancelled";
    else if (record.lastOutcome === "succeeded") status = "completed";
    const started = record.turnStartedAt ?? now();
    result.status = status;
    // Duration ends at the session's idle timestamp, not at read time:
    // delivery can be processed long after the turn actually finished.
    let ended = now();
    try {
      const info = await session.get({ sessionID: record.id });
      if (info?.time?.idle > started) ended = info.time.idle;
      if (info?.outcome && (info.time?.idle ?? 0) >= (info.time?.busy ?? 0)) record.lastOutcome = info.outcome;
    } catch {
      // get() is best-effort for duration/outcome; fall back to read time.
    }
    if (record.lastOutcome === "failed") result.status = "failed";
    else if (record.lastOutcome === "interrupted") result.status = "cancelled";
    else if (record.lastOutcome === "succeeded") result.status = "completed";
    result.duration = `${Math.max(0, (ended - started) / 1000).toFixed(1)}s`;
    if (result.response.length > OUTPUT_CAP) result.truncated = true;
    return result;
  }

  function openTurn(record) {
    counters.turnsStarted += 1;
    record.orphaned = false;
    record.orphanBusyAt = null;
    record.turnSeq = (record.turnSeq ?? 0) + 1;
    record.turnCount += 1;
    record.turnStartedAt = now();
    record.turnInFlight = true;
    record.state = "running";
    record.lastActivityAt = now();
  }

  async function toggle(parentID, via = "command") {
    const state = await ensureLoaded(parentID);
    // The command executor and the prompt-hook fallback can both observe ONE
    // user "/vibe". Dedupe only that pair, in either order, within a short
    // window — never a genuine second change of mind (verified: OFF then ON
    // from alternating sources was swallowed and left the mode off).
    const at = now();
    const pair = `${state.lastToggleVia}>${via}`;
    const sameAction =
      state.lastToggleAt &&
      at - state.lastToggleAt < 1500 &&
      state.awaitingPair &&
      state.awaitingPair !== via &&
      (pair === "command>prompt" || pair === "prompt>command");
    if (sameAction) {
      // Consume the pair: a further alternating call is a new intent.
      state.lastToggleFromPair = null;
      state.awaitingPair = null;
      return { enabled: state.enabled, killed: 0, deduped: true };
    }
    // Remember this call so the paired observation can dedupe once. Any call
    // outside the pair window starts a fresh user action, so clear the marker.
    const paired = state.lastToggleAt && at - state.lastToggleAt < 1500;
    state.lastToggleFromPair = null;
    state.lastToggleAt = at;
    state.lastToggleVia = via;
    state.pairPending = paired;
    if (!paired) state.awaitingPair = via;
    state.enabled = !state.enabled;
    let killed = 0;
    let offPersisted = true;
    if (!state.enabled) {
      // Write the OFF first: if this process dies while interrupting workers,
      // storage must already say off (worker tombstones cannot encode intent).
      offPersisted = await persist(parentID);
      // Flush healthy pending results before terminating anything, but BOUND it
      // like the sweeper: 200 pending turns made the toggle take 1.7s in one
      // call (measured). Whatever is left is DISCARDED by the termination that
      // follows (the kill loop tombstones every worker and the sweeper skips
      // killed records) — it is not deferred, and that is exactly why a later
      // sweep cannot double-send it.
      let flushed = 0;
      for (const record of [...state.workers.values()]) {
        if (record.killed) continue;
        if (flushed >= 25) break;
        await refreshRecord(record);
        if (!record.turnInFlight && (await deliverPending(record.id))) flushed += 1;
      }
      for (const record of state.workers.values()) {
        if (record.killed) continue;
        // Mark first: an idle hook firing during interrupt must not deliver
        // a turn result for a session that is being terminated.
        record.killed = true;
        record.state = "dead";
        record.turnInFlight = false;
        record.queued = 0;
        record.lastActivityAt = now();
        killed += 1;
        try {
          await session.interrupt({ sessionID: record.id });
        } catch {
          // Already gone.
        }
      }
    }
    // Persist again after the kill loop: the OFF write above happens before any
    // worker is tombstoned, so without this the restarted roster revives them
    // as live workers that eat the spawn cap (verified).
    const finalPersisted = await persist(parentID);
    const persisted = state.enabled ? finalPersisted : offPersisted && finalPersisted;
    // Report the truth: if storage kept saying ON, a restart would revive the
    // mode (verified), so the caller must know the toggle did not stick.
    return { enabled: state.enabled, killed, persistFailed: !persisted };
  }

  async function spawn(parentID, { cli, name, prompt } = {}) {
    if (cli !== "fast" && cli !== "good") throw new Error('cli must be "fast" or "good".');
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("prompt must not be empty: the worker starts blank and sees only it.");
    const label = typeof name === "string" && name.trim() ? name.trim().slice(0, 48) : null;
    const state = await ensureLoaded(parentID);
    const maxWorkers =
      Number.isFinite(options.maxWorkers) && options.maxWorkers >= 0 ? options.maxWorkers : DEFAULT_MAX_WORKERS;
    if (maxWorkers > 0) {
      // Refresh first: sessions deleted outside vibe must not count forever.
      for (const record of state.workers.values()) {
        if (!record.killed) await refreshRecord(record);
      }
      const live = [...state.workers.values()].filter((w) => !w.killed && w.state !== "dead").length;
      if (live >= maxWorkers) {
        throw new Error(`vibe_spawn: already ${live} live worker sessions (maxWorkers=${maxWorkers}). vibe_kill finished ones first.`);
      }
    }
    const flavor = await resolveFlavor(cli);
    // Deliberately no parentID: the host auto-delivers its own
    // <background-result> synthetic for child sessions, which would duplicate
    // our <vibe-turn> delivery. The roster in storage keeps the linkage.
    const created = await session.create({
      title: `vibe ${cli}${label ? ` · ${label}` : ""}`,
    });
    const id = created?.id;
    if (!id) throw new Error("vibe_spawn: session create returned no id.");
    const record = {
      id,
      name: label,
      cli,
      agent: flavor.agent,
      model: flavor.model,
      parentSessionID: parentID,
      state: "starting",
      createdAt: now(),
      lastActivityAt: now(),
      turnCount: 0,
      turnSeq: 0,
      deliveredTurn: 0,
      waitClaimedTurn: 0,
      queued: 0,
      killed: false,
      turnInFlight: false,
      turnStartedAt: null,
      gist: gistOf(prompt),
      lastOutcome: null,
      lastIdleAt: 0,
      lastAssistantId: null,
    };
    state.workers.set(id, record);
    childIndex.set(id, parentID);
    try {
      if (flavor.agent) await session.switchAgent({ sessionID: id, agent: flavor.agent });
      const model = parseModel(flavor.model);
      if (model) await session.switchModel({ sessionID: id, model });
      openTurn(record);
      const admitted = await session.prompt({ sessionID: id, text: prompt, delivery: "queue" });
      record.jobId = admitted?.id ?? null;
    } catch (error) {
      // The worker never started: drop the record entirely (omp parity)
      // instead of leaving a killed tombstone for a session that never ran.
      state.workers.delete(id);
      childIndex.delete(id);
      await persist(parentID);
      throw error;
    }
    await persist(parentID);
    return {
      content:
        `Spawned ${cli} session \`${id}\` (turn job \`${record.jobId ?? "?"}\`). ` +
        "The turn result will be delivered when it finishes — keep directing other sessions meanwhile. " +
        `Continue this one with vibe_send \`${id}\`.`,
      metadata: { op: "spawn", id, cli, jobId: record.jobId, agent: record.agent, model: record.model },
      record,
    };
  }

  async function send(parentID, input = {}) {
    const { message } = input;
    const ref = sessionRefOf(input);
    if (typeof ref !== "string" || !ref.trim()) {
      throw new Error(
        'A worker session id is required (field "session", e.g. from vibe_spawn/vibe_list). To start a worker use vibe_spawn.',
      );
    }
    if (typeof message !== "string" || !message.trim()) throw new Error("Message must not be empty.");
    const state = await ensureLoaded(parentID);
    const record = findRecord(state, ref);
    if (record.killed || record.state === "dead") {
      throw new Error(`Session \`${record.id}\` is dead. Spawn a new one with vibe_spawn.`);
    }
    await refreshRecord(record);
    // An orphaned record's host session has no live execution (previous
    // process died): a send starts a fresh turn, it does not steer.
    const hostBusy = record.orphaned ? false : await busyState(record.id);
    if (hostBusy === null) {
      // The worker session is gone: mark it dead instead of prompting a ghost.
      record.killed = true;
      record.state = "dead";
      record.turnInFlight = false;
      await persist(parentID);
      throw new Error(`Session \`${record.id}\` no longer exists on the host. Spawn a new one with vibe_spawn.`);
    }
    const busy = hostBusy || record.turnInFlight;
    record.gist = gistOf(message);
    record.lastActivityAt = now();
    if (busy) {
      // Steered into the running turn; not queued (omp semantics).
      const admitted = await session.prompt({
        sessionID: record.id,
        text: message,
        delivery: "steer",
      });
      // omp reports how many messages were swallowed mid-turn; count them so
      // the roster shows the same "N queued" while the turn is running.
      record.queued = (record.queued ?? 0) + 1;
      await persist(parentID);
      return {
        content: `Steered \`${record.id}\` mid-turn — the running turn sees your message at its next step.`,
        metadata: { op: "send", id: record.id, mode: "steered", jobId: admitted?.id ?? null, queued: record.queued },
      };
    }
    // Open the turn BEFORE admission (as spawn does): if the host finishes
    // the turn extremely fast, the idle hook must already see it in flight.
    const prevTurn = { seq: record.turnSeq, count: record.turnCount, startedAt: record.turnStartedAt };
    openTurn(record);
    let admitted;
    try {
      admitted = await session.prompt({
        sessionID: record.id,
        text: message,
        delivery: "queue",
      });
    } catch (error) {
      record.turnSeq = prevTurn.seq;
      record.turnCount = prevTurn.count;
      record.turnStartedAt = prevTurn.startedAt;
      record.turnInFlight = false;
      record.state = "idle";
      await persist(parentID);
      throw error;
    }
    record.jobId = admitted?.id ?? null;
    await persist(parentID);
    return {
      content:
        `Started a new turn on \`${record.id}\` (job \`${record.jobId ?? "?"}\`). ` +
        "The turn result will be delivered when it finishes.",
      metadata: { op: "send", id: record.id, mode: "turn", jobId: record.jobId },
    };
  }

  async function wait(parentID, input = {}) {
    const { timeout, signal, progress } = input;
    const refs = input.sessions ?? input.sessionIDs ?? input.sessionIds;
    const state = await ensureLoaded(parentID);
    let targets = [...state.workers.values()].filter((w) => !w.killed);
    if (Array.isArray(refs) && refs.length > 0) {
      // Dedupe: the same session passed twice must not settle/report twice.
      const byId = new Map();
      for (const ref of refs) {
        const record = findRecord(state, ref);
        byId.set(record.id, record);
      }
      targets = [...byId.values()];
    } else {
      targets = targets.filter((w) => w.turnInFlight);
    }
    // Include busy-marked targets even if the local flag lagged (restart).
    for (const record of targets) await refreshRecord(record);
    const deadRefs = targets.filter((w) => w.killed || w.state === "dead").map((w) => w.id);
    // Already-finished but undelivered turns (missed idle hook, crash
    // orphans): settle them here instead of reporting nothing in flight.
    const preSettled = [];
    for (const record of targets) {
      if (record.killed || record.state === "dead" || record.turnInFlight) continue;
      if (record.turnSeq === 0 || record.deliveredTurn >= record.turnSeq) continue;
      // A background sweep may own this turn right now: let it deliver, and do
      // not report the same result twice (measured duplicate).
      if (delivering.has(record.id)) continue;
      // Claim tentatively so a concurrent sweeper skips it, but roll the
      // claim back if the read fails: a failed read must not consume the turn.
      record.deliveredTurn = record.turnSeq;
      try {
        const result = await readResult(record);
        record.gist = gistOf(result.response) || record.gist;
        record.lastActivityAt = now();
        preSettled.push({ id: record.id, status: result.status, response: result.response, result });
      } catch (error) {
        record.deliveredTurn = Math.max(0, record.turnSeq - 1); // release the claim
        preSettled.push({
          id: record.id,
          status: "failed",
          response: `(could not read result: ${error?.message ?? error})`,
          result: null,
        });
      }
    }
    if (preSettled.length > 0) await persist(parentID);
    targets = targets.filter((w) => w.turnInFlight);
    if (targets.length === 0) {
      if (preSettled.length > 0) {
        const sections = preSettled.map((s) => `## \`${s.id}\` — ${s.status}\n${s.response || "(no output)"}`);
        return {
          content: sections.join("\n\n"),
          metadata: {
            op: "wait",
            settled: preSettled.map(({ id, status }) => ({ id, status })),
            stillRunning: [],
            timedOut: false,
          },
        };
      }
      if (Array.isArray(refs) && refs.length > 0 && deadRefs.length > 0) {
        return {
          content: `No live turns for ${deadRefs.map((id) => `\`${id}\``).join(", ")} — session(s) dead. Spawn a new one with vibe_spawn.`,
          metadata: { op: "wait", settled: [], stillRunning: [], timedOut: false, dead: deadRefs },
        };
      }
      return {
        content: "No turns in flight to wait for.",
        metadata: { op: "wait", settled: [], stillRunning: [], timedOut: false },
      };
    }
    const timeoutSec = typeof timeout === "number" && timeout > 0 ? timeout : DEFAULT_WAIT_MS / 1000;
    const timeoutMs = Math.min(MAX_WAIT_MS, Math.max(250, timeoutSec * 1000));
    for (const record of targets) record.waitClaimedTurn = record.turnSeq;
    const settled = [...preSettled];
    const stillRunning = [];
    let timedOut = false;
    try {
      let progressTimer = null;
      if (typeof progress === "function") {
        progressTimer = setInterval(() => {
          void progress({ status: "watching the wall", waiting: true }).catch(() => {});
        }, WAIT_POLL_MS);
        progressTimer.unref?.();
      }
      // Block until the FIRST watched session settles (omp semantics), the
      // window elapses, or the caller aborts. Re-issue to keep waiting.
      const abortPromise = signal
        ? new Promise((resolve) => {
            if (signal.aborted) resolve("aborted");
            else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
          })
        : new Promise(() => {});
      // session.wait can resolve on a stale idle (turn admitted but host
      // busy timestamp not yet stamped — observed live right after send).
      // Confirm via refresh; if nothing actually settled, re-wait.
      let outcome = "settled";
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          outcome = "timeout";
          break;
        }
        const waiters = targets.map((record) =>
          Promise.resolve()
            .then(() => session.wait({ sessionID: record.id }))
            .catch(() => {})
            .then(() => record),
        );
        let windowTimer;
        const timeoutPromise = new Promise((resolve) => {
          windowTimer = setTimeout(() => resolve("timeout"), remaining);
        });
        outcome = await Promise.race([
          Promise.race(waiters).then(() => "settled"),
          timeoutPromise,
          abortPromise,
        ]);
        clearTimeout(windowTimer);
        if (outcome !== "settled") break;
        let anySettled = false;
        for (const record of targets) {
          await refreshRecord(record);
          if (!record.turnInFlight) anySettled = true;
        }
        if (anySettled) break;
        // The host resolved wait on a stale idle while the turn is still in
        // flight (observed live right after send). Back off: without this
        // pause the loop spins (measured 63k get+wait calls in 500ms).
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      timedOut = outcome === "timeout";
      clearInterval(progressTimer);
      const deferredDelivery = [];
      const settledIds = new Set(preSettled.map((s) => s.id));
      for (const record of targets) {
        await refreshRecord(record);
        if (record.turnInFlight) {
          stillRunning.push(record.id);
          record.waitClaimedTurn = 0;
          deferredDelivery.push(record);
          continue;
        }
        // Exactly one consumer per finished turn. A background sweep may have
        // already taken it (delivering) or a previous turn may be delivered;
        // in either case wait must not report it a second time (measured:
        // the result arrived twice, once per caller).
        if (delivering.has(record.id) || record.deliveredTurn >= record.turnSeq) {
          continue;
        }
        settledIds.add(record.id);
        record.waitClaimedTurn = 0;
        // Claim before the read so the sweeper cannot race us, but ROLL IT BACK
        // if the read fails: a transient transcript error must not consume the
        // turn (the pre-settle branch and the sweeper both roll back).
        record.deliveredTurn = record.turnSeq;
        try {
          const result = await readResult(record);
          record.state = "idle";
          record.gist = gistOf(result.response) || record.gist;
          record.lastActivityAt = now();
          settled.push({ id: record.id, status: result.status, response: result.response, result });
        } catch (error) {
          record.deliveredTurn = Math.max(0, record.turnSeq - 1);
          record.deliveryState = null;
          record.state = "idle";
          record.gist = "result unreadable";
          record.lastActivityAt = now();
          settled.push({
            id: record.id,
            status: "failed",
            response: `(could not read result: ${error?.message ?? error})`,
            result: null,
          });
        }
      }
      // Claim sweep: anything still claimed and unconsumed (exception paths)
      // releases its claim so delivery is never suppressed forever.
      for (const record of targets) {
        if (record.waitClaimedTurn === record.turnSeq && record.deliveredTurn < record.turnSeq && !settledIds.has(record.id)) {
          record.waitClaimedTurn = 0;
          if (!record.turnInFlight && !deferredDelivery.includes(record)) deferredDelivery.push(record);
        }
      }
      // A turn that finished while wait held its claim (suppressing the idle
      // delivery) must not be lost: now that the claim is cleared, deliver.
      for (const record of deferredDelivery) {
        await refreshRecord(record);
        await deliverPending(record.id);
      }
      await persist(parentID);
    } finally {
      // Claims for settled turns stay (consumed); still-running claims cleared above.
    }
    const sections = settled.map((s) => `## \`${s.id}\` — ${s.status}\n${s.response || "(no output)"}`);
    if (stillRunning.length) sections.push(`Still running: ${stillRunning.map((id) => `\`${id}\``).join(", ")}`);
    if (timedOut && settled.length === 0) sections.unshift("Wait window elapsed with no settled sessions.");
    return {
      content: sections.join("\n\n") || "No turns in flight to wait for.",
      metadata: {
        op: "wait",
        settled: settled.map(({ id, status }) => ({ id, status })),
        stillRunning,
        // True only when the window elapsed with nothing settled: a window
        // that also produced results is not reported as "nothing happened".
        timedOut: timedOut && settled.length === 0,
        windowElapsed: timedOut,
      },
    };
  }

  async function kill(parentID, input = {}) {
    const state = await ensureLoaded(parentID);
    const record = findRecord(state, sessionRefOf(input));
    let interrupted = false;
    if (!record.killed) {
      // Mark first (see toggle): no turn result may deliver for a dying session.
      record.killed = true;
      record.state = "dead";
      record.turnInFlight = false;
      record.queued = 0;
      record.gist = "killed";
      record.lastActivityAt = now();
      try {
        const ret = await session.interrupt({ sessionID: record.id });
        interrupted = ret?.interrupted === true;
      } catch {
        // Already gone.
      }
    }
    await persist(parentID);
    return {
      content:
        `Killed session \`${record.id}\`.` +
        (interrupted ? " Its in-flight turn was cancelled." : "") +
        ` Transcript remains in session \`${record.id}\`.`,
      metadata: { op: "kill", id: record.id, killed: record.id, interrupted },
    };
  }

  async function list(parentID) {
    const state = await ensureLoaded(parentID);
    const records = [...state.workers.values()];
    // Refresh only the live tail the caller is looking at: refreshing every
    // record costs one session.get each (measured 115 ms for 8000 records) and
    // the stale tail is not what a roster read is asked for. The remainder is
    // refreshed by the sweeper, which works from the newest activity first.
    const refreshBudget = 200;
    const ordered = [...records].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    for (const record of ordered.slice(0, refreshBudget)) await refreshRecord(record);
    // Same bound as the sweeper: a large backlog must not make vibe_list slow
    // or stall the host; the rest goes out on the next sweep.
    await deliverPendingAll(parentID, { limit: 25 }); // flush deferred results
    const live = records.filter((w) => !w.killed);
    const killed = records.filter((w) => w.killed);
    if (records.length === 0) {
      return { content: "No vibe sessions. Spawn one with vibe_spawn.", metadata: { op: "list", sessions: [] } };
    }
    const lines = [];
    if (live.length === 0) lines.push("No live vibe sessions.");
    for (const record of live) {
      const model = record.model ?? "session model";
      const queued = record.queued > 0 ? ` · ${record.queued} queued` : "";
      lines.push(
        `- \`${record.id}\` [${record.cli}] ${record.state} · ${record.turnCount} turns${queued} · ${model} · last: ${record.gist || "—"}`,
      );
    }
    if (killed.length > 0) {
      const shown = killed.slice(0, HIDDEN_KILLED_CAP).map((w) => `\`${w.id}\``).join(", ");
      const more = killed.length > HIDDEN_KILLED_CAP ? ` +${killed.length - HIDDEN_KILLED_CAP} more` : "";
      lines.push(`Killed (${killed.length}, transcripts in their sessions): ${shown}${more}`);
    }
    await persist(parentID);
    return {
      content: lines.join("\n"),
      metadata: {
        op: "list",
        sessions: live.map((w) => ({ id: w.id, cli: w.cli, state: w.state, turns: w.turnCount, queued: w.queued, model: w.model })),
        killed: killed.map((w) => w.id),
      },
    };
  }

  // Worker session went idle: finish the turn locally and deliver the result
  // to the director as a synthetic message (unless vibe_wait claimed it).
  async function onWorkerIdle(childID) {
    if (!(await ensureIndexed(childID))) return;
    const parentID = childIndex.get(childID);
    const state = parents.get(parentID);
    const record = state?.workers.get(childID);
    if (!record || record.killed) return;
    // Capture before refresh: at idle-hook time the session may already
    // report its new idle timestamp, which would hide the finished turn.
    const wasInFlight = record.turnInFlight;
    const prevIdleAt = record.lastIdleAt ?? 0;
    await refreshRecord(record);
    if (!wasInFlight) {
      // No vibe-owned turn was in flight. If the session nevertheless
      // reached a NEW idle timestamp, a turn ran outside vibe_send (e.g.
      // the worker was prompted directly): account it as a completed turn
      // and deliver its result instead of dropping it silently.
      const idleAt = record.lastIdleAt ?? 0;
      if (record.state !== "dead" && idleAt > prevIdleAt && idleAt > 0) {
        record.turnStartedAt = prevIdleAt || record.lastActivityAt || record.createdAt || 0;
        record.turnSeq = (record.turnSeq ?? 0) + 1;
        record.turnCount += 1;
        record.turnInFlight = false;
        record.state = "idle";
        record.queued = 0;
        record.lastActivityAt = now();
        await deliverPending(childID);
        return;
      }
      await persist(parentID);
      return;
    }
    record.turnInFlight = false;
    record.state = "idle";
    record.queued = 0;
    record.lastActivityAt = now();
    const claimedByWait = record.waitClaimedTurn === record.turnSeq && record.turnSeq !== 0;
    if (claimedByWait || record.deliveredTurn >= record.turnSeq) {
      await persist(parentID);
      return;
    }
    await deliverPending(childID);
  }

  // Idempotent result delivery: sends the synthetic <vibe-turn> exactly once
  // per turn, whether triggered by the idle hook or by vibe_wait releasing
  // its claim. No-op while the turn is still in flight or already delivered.
  async function deliverPending(childID) {
    // One sender per child at a time. Delivery awaits reads/storage/synthetic,
    // and `deliveredTurn` is only set after the synthetic, so two concurrent
    // callers (background sweep vs list/prompt/idle flush) both passed the
    // check and sent duplicate turns (measured: 3 synthetics for 1 turn).
    if (delivering.has(childID)) return false;
    delivering.add(childID);
    try {
      return await deliverPendingLocked(childID);
    } finally {
      delivering.delete(childID);
    }
  }

  async function deliverPendingLocked(childID) {
    const parentID = childIndex.get(childID);
    if (!parentID) return false;
    const state = parents.get(parentID);
    const record = state?.workers.get(childID);
    if (record?.orphaned) await refreshRecord(record);
    if (!record || record.killed || record.turnInFlight) return false;
    // Never render a snapshot as a finished turn while the host still runs
    // that turn (verified repro: partial "so far" text delivered as completed).
    // Ask the host directly, not just our local flag.
    try {
      const info = await session.get({ sessionID: childID });
      const busy = info?.time?.busy ?? 0;
      const idle = info?.time?.idle ?? 0;
      // An orphaned record belongs to a dead process: its stale busy stamp
      // says nothing, and reconcileOnBoot already decided its fate.
      if (!record.orphaned && busy > 0 && busy > idle) {
        record.turnInFlight = true;
        record.state = "running";
        counters.deliveriesDeferred += 1;
        return false;
      }
    } catch {
      // session gone: refreshRecord already marks it dead on other paths.
    }
    if (record.turnSeq === 0 || record.deliveredTurn >= record.turnSeq) return false;
    if (record.waitClaimedTurn === record.turnSeq) return false; // vibe_wait owns this result
    // Claim the turn in SHARED storage before sending: the per-child set only
    // serializes one process, and two windows sweep the same roster (measured:
    // both delivered). The claim runs inside the cross-process lock, so exactly
    // one caller wins; the loser sees deliveredTurn already advanced.
    const claimedTurn = record.turnSeq;
    // Claim in shared storage so only one window may send this turn, but keep
    // it RELEASABLE: every failure path below must undo it, otherwise a failed
    // synthetic would consume the result forever (measured: claim stayed at
    // deliveredTurn=1 with zero sends, so no retry ever delivered).
    let claimed = false;
    const releaseClaim = async () => {
      if (!claimed) return;
      claimed = false;
      record.deliveredTurn = claimedTurn - 1;
      try {
        if (!storage.update) return;
        await storage.update(storageKey(parentID), (current) => {
          if (!current?.workers) return current;
          const workers = current.workers.map((w) =>
            w.id === childID && (w.deliveredTurn ?? 0) >= claimedTurn
              ? { ...w, deliveredTurn: claimedTurn - 1, deliveredAt: 0, deliveryState: null }
              : w,
          );
          return { ...current, workers };
        });
      } catch {
        // The local rollback above still permits a retry in this process.
      }
    };
    try {
      if (storage.update) {
        await storage.update(storageKey(parentID), (current) => {
          const stored = (Array.isArray(current?.workers) ? current.workers : []).find((w) => w.id === childID);
          if (!stored || (stored.deliveredTurn ?? 0) >= claimedTurn) return current; // already claimed elsewhere
          claimed = true;
          // Stamp the claim as "claimed" so a later boot can tell a send that
          // never happened from one that completed (the local record alone is
          // not enough: the next process reads storage, not memory).
          const workers = current.workers.map((w) =>
            w.id === childID ? { ...w, deliveredTurn: claimedTurn, deliveredAt: now(), deliveryState: "claimed" } : w,
          );
          return { ...current, workers };
        });
        if (!claimed) return false;
        record.deliveredTurn = claimedTurn;
        record.deliveredAt = now();
        record.deliveryState = "claimed";
      }
    } catch {
      // Storage outage: fall through to the pre-existing persist gate below.
    }
    let text;
    try {
      const result = await readResult(record);
      record.gist = gistOf(result.response) || record.gist;
      text = renderTurnResult(record, result);
    } catch (error) {
      text = renderTurnResult(record, {
        status: "failed",
        response: "",
        toolCount: 0,
        requests: 0,
        trace: [],
        model: record.model,
        duration: "0.0s",
        error: String(error?.message ?? error),
      });
    }
    // Hosts without session.synthetic keep results for vibe_wait only.
    if (!caps.synthetic) {
      counters.deliveriesDeferred += 1;
      await releaseClaim();
      return false;
    }
    // Record the delivery BEFORE sending it. If the roster cannot be written
    // (storage outage), do not deliver: a synthetic that is never persisted
    // would be repeated after a restart (verified: roster reloaded from an
    // older blob and re-delivered). Pending results flush once storage recovers.
    if (!(await persist(parentID))) {
      counters.deliveriesDeferred += 1;
      await releaseClaim();
      return false;
    }
    // A kill that lands while this send is being prepared must win: never
    // deliver the result of a session someone just terminated (measured: the
    // synthetic went out after kill).
    if (record.killed) {
      await releaseClaim();
      return false;
    }
    try {
      await session.synthetic({ sessionID: parentID, text });
    } catch {
      // Host refused the synthetic; leave the turn pending for the next flush.
      await releaseClaim();
      return false;
    }
    record.deliveredTurn = record.turnSeq;
    record.deliveryState = "sent";
    void persist(parentID);
    return true;
  }

  // Flush every idle, undelivered turn result for a director session.
  // Sweep every loaded director roster for finished-but-undelivered turns.
  // Called on a background timer so delivery does not depend on the director
  // acting again (the host fires no idle hook for non-child worker sessions).
  // Bound each sweep: measured worst case showed 500 simultaneous deliveries
  // taking ~4.2s in one tick, which stalls the host event loop. deliverPendingAll
  // already owns the per-record refresh/claim logic, so reuse it and cap how
  // many records one sweep may handle; the rest go out on the next sweep.
  // Every turn is claimed exactly once regardless of batching.
  async function sweepPending({ limit = 25 } = {}) {
    let delivered = 0;
    for (const parentID of [...parents.keys()]) {
      if (delivered >= limit) break;
      try {
        delivered += await deliverPendingAll(parentID, { limit: limit - delivered });
      } catch {
        // A transient storage/session error must not stop the sweep.
      }
    }
    return delivered;
  }

  async function deliverPendingAll(parentID, { limit = Infinity } = {}) {
    const state = parents.get(parentID);
    if (!state) return 0;
    let delivered = 0;
    for (const record of [...state.workers.values()]) {
      if (record.killed) continue;
      // Local check first: no per-worker session.get on every director prompt
      // when nothing can be pending. Refresh only when a turn may have ended.
      const locallyPending = record.turnInFlight || record.deliveredTurn < record.turnSeq;
      if (!locallyPending) continue;
      await refreshRecord(record); // idle hook may have been missed entirely
      if (record.turnInFlight) continue;
      if (delivered >= limit) break;
      if (await deliverPending(record.id)) delivered += 1;
    }
    return delivered;
  }

  return {
    toggle,
    spawn,
    send,
    wait,
    kill,
    list,
    onWorkerIdle,
    deliverPending,
    deliverPendingAll,
    sweepPending,
    resolveFlavor,
    reconcileOrphans,
    reconcileOnBoot,
    touchBoot,
    ensureLoaded,
    ensureIndexed,
    peekEnabled,
    peekEnabledOrUnknown,
    isWorker,
    canSteer,
    stats: () => ({ ...counters }),
    caps,
    directorPrompt,
    _internals: { parents, childIndex, findRecord },
  };
}
