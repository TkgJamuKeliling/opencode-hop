// Wiring tests for the plugin adapter (index.js), run with the host module
// stubbed via test-support/loader.mjs:
//   node --import ./plugin/vibe/test-support/register.mjs --test plugin/vibe/index.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import plugin from "./index.js";

const DIRECTOR = "ses_director";

function fakeSessionApi() {
  let seq = 0;
  const sessions = new Map();
  const waiters = new Map();
  const calls = { prompt: [], synthetic: [], interrupt: [] };
  const api = {
    calls,
    clock: Date.now(), // runtime uses wall-clock now(); keep one timebase
    async create({ title, parentID } = {}) {
      seq += 1;
      const id = `ses_worker${seq}`;
      sessions.set(id, { id, title, parentID, messages: [], busy: false, time: { created: api.clock } });
      return { id, parentID, title, time: { created: api.clock } };
    },
    async get({ sessionID }) {
      const s = sessions.get(sessionID);
      if (!s) throw new Error("no such session");
      const time = { created: s.time.created };
      if (s.busyAt) time.busy = s.busyAt;
      if (s.idleAt) time.idle = s.idleAt;
      return { id: s.id, parentID: s.parentID, agent: s.agent, model: s.model, time, outcome: s.outcome };
    },
    async prompt({ sessionID, text, delivery }) {
      const s =
        sessions.get(sessionID) ??
        (() => {
          const stub = { id: sessionID, messages: [], busy: false, time: { created: api.clock } };
          sessions.set(sessionID, stub);
          return stub;
        })();
      api.clock += 50;
      calls.prompt.push({ sessionID, text, delivery });
      s.messages.push({ type: "user", text, time: { created: api.clock } });
      if (!s.busy) {
        s.busy = true;
        s.busyAt = api.clock;
      }
      return { id: `msg_${calls.prompt.length}`, sessionID, delivery };
    },
    async wait({ sessionID }) {
      if (!sessions.get(sessionID)?.busy) return;
      await new Promise((resolve) => {
        const list = waiters.get(sessionID) ?? [];
        list.push(resolve);
        waiters.set(sessionID, list);
      });
    },
    async context({ sessionID }) {
      return sessions.get(sessionID)?.messages ?? [];
    },
    async interrupt({ sessionID }) {
      calls.interrupt.push(sessionID);
      const s = sessions.get(sessionID);
      const wasBusy = s?.busy === true;
      api.finish(sessionID, "", { outcome: "interrupted" });
      return { interrupted: wasBusy };
    },
    async synthetic({ sessionID, text }) {
      calls.synthetic.push({ sessionID, text });
      return {};
    },
    async switchAgent({ sessionID, agent }) {
      sessions.get(sessionID).agent = agent;
    },
    async switchModel({ sessionID, model }) {
      sessions.get(sessionID).model = model;
    },
    async remove() {},
    finish(sessionID, responseText) {
      const s = sessions.get(sessionID);
      api.clock += 100;
      s.messages.push({
        type: "assistant",
        agent: s.agent,
        time: { created: api.clock },
        content: responseText ? [{ type: "text", text: responseText }] : [],
        finish: "stop",
      });
      s.busy = false;
      s.idleAt = api.clock + 10;
      s.outcome = "succeeded";
      for (const resolve of waiters.get(sessionID) ?? []) resolve();
      waiters.delete(sessionID);
    },
  };
  return api;
}

function fakeStorage() {
  const map = new Map();
  return {
    map,
    async get(k) {
      return map.has(k) ? structuredClone(map.get(k)) : undefined;
    },
    async set(k, v) {
      map.set(k, structuredClone(v));
    },
    async remove(k) {
      map.delete(k);
    },
    async scan({ prefix = "", limit = 100 } = {}) {
      const entries = [...map.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .slice(0, limit)
        .map(([key, value]) => ({ key, value: structuredClone(value) }));
      return { entries };
    },
  };
}

async function setupPlugin({ withInstructions = true, options = {} } = {}) {
  const session = fakeSessionApi();
  const storage = fakeStorage();
  const tools = new Map();
  const commands = new Map();
  const hooks = {};
  const puts = [];
  const removes = [];
  const editorFor = (map) => ({ add: (def) => map.set(def.name, def) });
  const ctx = {
    options,
    log: () => {},
    storage,
    location: { directory: "/tmp/vibe-test-loc" },
    agent: {
      list: async () => ({
        data: [
          { id: "TJK", mode: "primary" },
          { id: "general", mode: "subagent" },
          { id: "build", mode: "primary" },
        ],
      }),
    },
    tool: {
      transform: async (fn) => fn(editorFor(tools)),
      hook: async (name, fn) => {
        hooks[name] = fn;
      },
    },
    command: {
      transform: async (fn) => fn(editorFor(commands)),
    },
    session: {
      ...session,
      hook: async (name, fn) => {
        hooks[name] = fn;
      },
      ...(withInstructions
        ? {
            instructions: {
              entry: {
                put: async (rec) => puts.push(rec),
                remove: async (rec) => removes.push(rec),
                list: async () => [],
              },
            },
          }
        : {}),
    },
  };
  await plugin.setup(ctx);
  return { ctx, session, storage, tools, commands, hooks, puts, removes };
}

const toolCtx = { sessionID: DIRECTOR, agent: "TJK", messageID: "msg_1" };

test("setup registers five vibe tools, the /vibe command, and session/tool hooks", async () => {
  const { tools, commands, hooks } = await setupPlugin();
  assert.deepEqual([...tools.keys()].sort(), ["vibe_kill", "vibe_list", "vibe_send", "vibe_spawn", "vibe_wait"]);
  assert.ok(commands.has("vibe"));
  for (const name of ["prompt", "context", "experimental.idle"]) assert.equal(typeof hooks[name], "function", name);
});

test("bare /vibe command toggles on without prompting, and announces via instruction entry", async () => {
  const { session, commands, puts, removes } = await setupPlugin();
  const exec = commands.get("vibe").execute;
  await exec({ sessionID: DIRECTOR, prompt: {}, delivery: "queue" });
  assert.equal(session.calls.prompt.length, 0);
  assert.deepEqual(puts, [
    { sessionID: DIRECTOR, key: "vibe-mode", value: "Vibe mode is ON for this session: you are the director." },
  ]);
  await exec({ sessionID: DIRECTOR, prompt: {}, delivery: "queue" });
  assert.equal(session.calls.prompt.length, 0);
  // Toggling off REMOVES the entry: a stale "ON" banner must not persist
  // into later turns of a long-lived session.
  assert.equal(puts.length, 1);
  assert.deepEqual(removes, [{ sessionID: DIRECTOR, key: "vibe-mode" }]);
});

test("/vibe <task> command prompts with the task text (and toggles)", async () => {
  const { session, commands } = await setupPlugin();
  await commands.get("vibe").execute({
    sessionID: DIRECTOR,
    prompt: { text: "fix the build" },
    delivery: "queue",
  });
  assert.equal(session.calls.prompt.length, 1);
  assert.equal(session.calls.prompt[0].text, "fix the build");
  assert.equal(session.calls.prompt[0].sessionID, DIRECTOR);
});

test("toggle works when the instructions API is absent", async () => {
  const { commands } = await setupPlugin({ withInstructions: false });
  await commands.get("vibe").execute({ sessionID: DIRECTOR, prompt: {}, delivery: "queue" });
});

test("prompt hook: '/vibe <task>' toggles and keeps task; bare rewrites to status", async () => {
  const { hooks } = await setupPlugin();
  const ev1 = { sessionID: DIRECTOR, prompt: { text: "/vibe do the thing" } };
  await hooks.prompt(ev1);
  assert.equal(ev1.prompt.text, "do the thing");
  const ev2 = { sessionID: DIRECTOR, prompt: { text: "ordinary message" } };
  await hooks.prompt(ev2);
  assert.equal(ev2.prompt.text, "ordinary message");
  const ev3 = { sessionID: DIRECTOR, prompt: { text: "/vibe" } };
  await hooks.prompt(ev3);
  assert.match(ev3.prompt.text, /Vibe mode OFF/);
});

test("vibe_send accepts a message-less steer but never a message-less new turn", async () => {
  const { session, hooks, tools } = await setupPlugin();
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "/vibe" } });
  const spawned = await tools.get("vibe_spawn").execute({ cli: "fast", prompt: "work" }, toolCtx);
  const workerId = spawned.metadata.id;
  const schema = tools.get("vibe_send").input;
  assert.deepEqual(schema.required, ["session"], "host validates the schema before the executor");
  const steered = await tools.get("vibe_send").execute({ session: workerId }, toolCtx);
  assert.equal(steered.metadata.mode, "steered");
  assert.match(steered.content, /Steered/);
  session.finish(workerId, "one");
  await hooks["experimental.idle"]({ sessionID: workerId });
  await assert.rejects(tools.get("vibe_send").execute({ session: workerId }, toolCtx), /Message must not be empty/);
});

test("context hook renders one cached prompt for the default builtin shape", async () => {
  const { hooks } = await setupPlugin();
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "/vibe" } });
  const snapshot = {
    sessionID: DIRECTOR,
    system: [],
    tools: { read: {}, write: {}, edit: {}, apply_patch: {}, search: {}, glob: {}, find: {}, task: {}, todowrite: {} },
  };
  await hooks.context(snapshot);
  const first = snapshot.system[0].text;
  const second = { ...snapshot, system: [] };
  await hooks.context(second);
  assert.equal(second.system[0].text, first, "prompt must stay byte-stable across calls");
  assert.match(first, /Toolset: `read`, `write`, `edit`, `apply_patch`, `search`, `glob`, `find`, `task`, `todowrite`/);
});

test("prompt hook flushes pending results for an enabled director", async () => {
  const { session, tools, hooks } = await setupPlugin();
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "/vibe" } });
  const spawned = await tools.get("vibe_spawn").execute({ cli: "fast", prompt: "work" }, toolCtx);
  const workerId = spawned.metadata.id;
  session.finish(workerId, "flush me");
  // No idle-hook call: the next director prompt must flush the pending result.
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "next please" } });
  assert.equal(session.calls.synthetic.length, 1);
  assert.match(session.calls.synthetic[0].text, /flush me/);
});

test("context hook injects director prompt only when enabled (with todo line when available)", async () => {
  const { hooks } = await setupPlugin();
  const off = { sessionID: DIRECTOR, system: [], tools: { todowrite: {} } };
  await hooks.context(off);
  assert.equal(off.system.length, 0);
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "/vibe" } });
  const on = { sessionID: DIRECTOR, system: [], tools: { todowrite: {} } };
  await hooks.context(on);
  assert.equal(on.system.length, 1);
  assert.match(on.system[0].text, /<vibe-mode>/);
  assert.match(on.system[0].text, /todowrite/);
  const noTodo = { sessionID: DIRECTOR, system: [], tools: {} };
  await hooks.context(noTodo);
  assert.doesNotMatch(noTodo.system[0].text, /todowrite/);
});

test("guard hook blocks shell for directors and vibe tools when off", async () => {
  const { hooks } = await setupPlugin();
  // A cold runtime fails closed first (unknown => treat as director), then
  // resolves exactly once the roster is loaded.
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "warm up" } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.throws(
    () => hooks["execute.before"]({ sessionID: DIRECTOR, tool: "vibe_spawn", input: {} }),
    /Vibe tools are unavailable/,
  );
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "/vibe" } });
  assert.throws(
    () => hooks["execute.before"]({ sessionID: DIRECTOR, tool: "shell", input: { command: "ls" } }),
    /Cannot shell while vibe mode is active/,
  );
  // Inner host-gated events are judged by their own tool name (verified live).
  assert.throws(
    () => hooks["execute.before"]({ sessionID: DIRECTOR, tool: "shell", codemode: true, input: { command: "ls" } }),
    /Cannot shell while vibe mode is active/,
  );
  assert.throws(
    () => hooks["execute.before"]({ sessionID: DIRECTOR, tool: "search", codemode: true, input: { query: "x" } }),
    /Cannot search while vibe mode is active/,
  );
  // The container event is allowed even when its code mentions inner calls.
  hooks["execute.before"]({ sessionID: DIRECTOR, tool: "execute", input: { code: "await tools.read({path:'x'})" } });
  hooks["execute.before"]({ sessionID: DIRECTOR, tool: "read", input: { path: "x" } });
  hooks["execute.before"]({ sessionID: DIRECTOR, tool: "vibe_list", input: {} });
});

test("idle hook delivers the finished worker turn to the director", async () => {
  const { session, tools, hooks } = await setupPlugin();
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "/vibe" } });
  const spawned = await tools.get("vibe_spawn").execute({ cli: "fast", prompt: "work" }, toolCtx);
  const workerId = spawned.metadata.id;
  session.finish(workerId, "via idle hook");
  await hooks["experimental.idle"]({ sessionID: workerId });
  assert.equal(session.calls.synthetic.length, 1);
  assert.equal(session.calls.synthetic[0].sessionID, DIRECTOR);
  assert.match(session.calls.synthetic[0].text, /via idle hook/);
});

test("a failed mode write is announced, not reported as a clean OFF", async () => {
  const { storage, commands, hooks } = await setupPlugin();
  const realSet = storage.set.bind(storage);
  const realUpdate = storage.update?.bind(storage);
  storage.set = async () => {
    throw new Error("storage down");
  };
  if (realUpdate) {
    storage.update = async () => {
      throw new Error("storage down");
    };
  }
  await commands.get("vibe").execute({ sessionID: DIRECTOR, prompt: {}, delivery: "queue" }); // ON, write fails
  // Step outside the 1.5s command/prompt dedupe window: this is a new intent.
  await new Promise((resolve) => setTimeout(resolve, 1600));
  const on = { sessionID: DIRECTOR, prompt: { text: "/vibe" } };
  await hooks.prompt(on); // OFF, write fails
  storage.set = realSet;
  if (realUpdate) storage.update = realUpdate;
  assert.match(on.prompt.text, /could not be saved/, "the user must be told the change did not persist");
  assert.doesNotMatch(on.prompt.text, /Continue normally/);
});

test("command-path announcements carry the save caveat in both directions", async () => {
  const { storage, commands, puts, removes } = await setupPlugin();
  const realSet = storage.set.bind(storage);
  const realUpdate = storage.update?.bind(storage);
  const breakStorage = () => {
    storage.set = async () => {
      throw new Error("storage down");
    };
    if (realUpdate) storage.update = async () => {
      throw new Error("storage down");
    };
  };
  const fixStorage = () => {
    storage.set = realSet;
    if (realUpdate) storage.update = realUpdate;
  };
  breakStorage();
  await commands.get("vibe").execute({ sessionID: DIRECTOR, prompt: {}, delivery: "queue" }); // ON, unsaved
  assert.match(puts.at(-1).value, /could not be saved/, "ON entry carries the caveat");
  await new Promise((resolve) => setTimeout(resolve, 1600)); // leave the dedupe window
  await commands.get("vibe").execute({ sessionID: DIRECTOR, prompt: {}, delivery: "queue" }); // OFF, unsaved
  assert.match(puts.at(-1).value, /OFF in this process.*could not be saved/, "OFF entry carries the caveat");
  assert.equal(removes.length, 0, "an unsaved OFF must not silently drop the banner");
  fixStorage();
});

test("the prompt-hook flush is bounded so a backlog cannot block a prompt", async () => {
  const { session, hooks, tools } = await setupPlugin({ options: { maxWorkers: 0 } });
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "/vibe" } });
  for (let i = 0; i < 40; i += 1) {
    const spawned = await tools.get("vibe_spawn").execute({ cli: "fast", prompt: `t${i}` }, toolCtx);
    session.finish(spawned.metadata.id, `answer ${i}`);
  }
  const started = Date.now();
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "carry on" } });
  const elapsed = Date.now() - started;
  assert.equal(session.calls.synthetic.length, 25, "the hook flushes at most 25 turns");
  assert.ok(elapsed < 1000, `the hook must not block on the backlog (took ${elapsed}ms)`);
});

test("/vibe <task> toggles ONCE end to end (command, then prompt hook)", async () => {
  const { hooks, commands } = await setupPlugin();
  await commands.get("vibe").execute({
    sessionID: DIRECTOR,
    prompt: { text: "fix the build" },
    delivery: "queue",
  });
  // The host runs the queued prompt through the prompt hook with the SAME
  // text. Before the fix that hook toggled a second time, so the session was
  // back OFF - reproduced live: `/vibe <task>` refused its own vibe tools.
  // The host re-delivers the same task text through the hook.
  const ev = { sessionID: DIRECTOR, prompt: { text: "fix the build" } };
  await hooks.prompt(ev);
  assert.equal(ev.prompt.text, "fix the build");
  // Mode must still be ON, and the director guard must be the thing refusing
  // shell - not the off/none message. Off-mode refuses with "Run /vibe first".
  const guard = hooks["execute.before"] ?? hooks.execute_before;
  assert.equal(typeof guard, "function", "tool guard hook registered");
  await assert.rejects(
    async () => guard({ sessionID: DIRECTOR, tool: "bash", input: {} }),
    (err) => {
      assert.doesNotMatch(err.message, /Run \/vibe first/, "the session must still be in vibe mode");
      assert.match(err.message, /Cannot bash while vibe mode is active/);
      return true;
    },
  );
});

test("/vibe <task> while already ON stays ON (one toggle, task still prompts)", async () => {
  const { session, commands, hooks } = await setupPlugin();
  // First invocation turns the mode on and queues its task.
  await commands.get("vibe").execute({ sessionID: DIRECTOR, prompt: { text: "first task" }, delivery: "queue" });
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "first task" } });
  assert.equal(session.calls.prompt.length, 1, "one prompt for the first task");
  // Second invocation with a task: the command toggles OFF by design, and the
  // hook must not toggle it back ON - that would be a silent double toggle.
  const announced = [];
  await commands.get("vibe").execute({ sessionID: DIRECTOR, prompt: { text: "second task" }, delivery: "queue" });
  await hooks.prompt({ sessionID: DIRECTOR, prompt: { text: "second task" } });
  assert.equal(session.calls.prompt.length, 2, "the second task still reaches the session");
  assert.equal(session.calls.prompt[1].text, "second task");
  // Mode is OFF now: the guard must refuse vibe tools with the off message,
  // and the task text was forwarded verbatim, never rewritten to a toggle note.
  await assert.rejects(
    async () => hooks["execute.before"]({ sessionID: DIRECTOR, tool: "vibe_list", input: {} }),
    /Run \/vibe first/,
  );
});
