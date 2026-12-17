// Real multi-process concurrency test: three independent OS processes, each
// with its own owner id, share one file-backed storage (atomic rename writes)
// and write to the same director roster. The lease must make them merge
// instead of clobbering: every spawn survives in the final roster.
//
//   node --test plugin/vibe/test-support/multiprocess.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, renameSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const RUNTIME = fileURLToPath(new URL("../runtime.js", import.meta.url));
const WORKERS_PER_PROCESS = 6;

function fileStorage(root) {
  const pathFor = (key) => join(root, `${Buffer.from(key).toString("base64url")}.json`);
  return {
    async get(key) {
      const file = pathFor(key);
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    },
    async set(key, value) {
      const file = pathFor(key);
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(value));
      renameSync(tmp, file);
    },
    async remove(key) {
      const file = pathFor(key);
      if (existsSync(file)) renameSync(file, `${file}.removed`);
    },
    async scan({ prefix = "", limit = 100 } = {}) {
      const entries = [];
      for (const name of readdirSync(root)) {
        if (!name.endsWith(".json")) continue;
        const key = Buffer.from(name.slice(0, -5), "base64url").toString();
        if (!key.startsWith(prefix)) continue;
        entries.push({ key, value: JSON.parse(readFileSync(join(root, name), "utf8")) });
      }
      return { entries: entries.slice(0, limit) };
    },
  };
}

function fakeSession(owner) {
  let seq = 0;
  const alive = new Set();
  const done = new Set();
  const api = {
    done,
    async create() {
      seq += 1;
      const id = `ses_${owner}_${seq}`;
      alive.add(id);
      return { id };
    },
    async get({ sessionID }) {
      if (done.has(sessionID)) return { id: sessionID, time: { created: 1, busy: 2, idle: 1 } };
      if (!alive.has(sessionID)) throw new Error("no such session");
      return { id: sessionID, time: { created: 1 } };
    },
    async prompt() {
      return { id: "msg" };
    },
    async wait() {},
    async context() {
      return [];
    },
    async interrupt() {
      return { interrupted: true };
    },
    async synthetic() {
      return {};
    },
    async switchAgent() {},
    async switchModel() {},
    async remove() {},
  };
  return api;
}

async function writer(owner, root) {
  const { createVibeRuntime, lockedStorage } = await import(RUNTIME);
  const runtime = createVibeRuntime({
    session: fakeSession(owner),
    storage: lockedStorage(fileStorage(root), root),
    options: { maxWorkers: 0 },
    now: () => Date.now(),
  });
  const parent = "ses_director";
  await runtime.toggle(parent, "command");
  const delay = Number(process.env.VIBE_MP_DELAY ?? 0);
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  let spawned = 0;
  const total = Number(process.env.VIBE_MP_SPAWNS ?? WORKERS_PER_PROCESS);
  for (let i = 0; i < total; i += 1) {
    await runtime.spawn(parent, { cli: "fast", name: `${owner}-${i}`, prompt: `task ${owner} ${i}` });
    spawned += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  process.send?.({ spawned, stats: runtime.stats() });
  process.exit(0);
}

if (process.env.VIBE_MP_ROLE === "deliver") {
  const { createVibeRuntime, lockedStorage } = await import(RUNTIME);
  const storage = lockedStorage(fileStorage(process.env.VIBE_MP_ROOT), process.env.VIBE_MP_ROOT);
  const session = {
    async create() { return { id: "w1" }; },
    async get() { const t = Date.now(); return { id: "w1", time: { created: 1, busy: t, idle: t + 5 } }; },
    async prompt() { return { id: "m" }; },
    async wait() {},
    async context() {
      await new Promise((r) => setTimeout(r, 25));
      return [{ type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "answer" }], finish: "stop" }];
    },
    async interrupt() { return { interrupted: true }; },
    async synthetic() { await new Promise((r) => setTimeout(r, 25)); },
    async switchAgent() {}, async switchModel() {}, async remove() {},
  };
  const rt = createVibeRuntime({ session, storage, options: { maxWorkers: 0 } });
  await rt.ensureLoaded("d");
  const delivered = await rt.sweepPending();
  process.send?.({ delivered });
  process.exit(0);
}

if (process.env.VIBE_MP_OWNER) {
  await writer(process.env.VIBE_MP_OWNER, process.env.VIBE_MP_ROOT);
} else {
  test("three processes writing one roster keep every worker (lease merge)", async () => {
    const root = mkdtempSync(join(tmpdir(), "vibe-mp-"));
    const owners = ["A", "B", "C"];
    const reports = await Promise.all(
      owners.map(
        (owner) =>
          new Promise((resolve, reject) => {
            const child = fork(SELF, [], {
              env: { ...process.env, VIBE_MP_OWNER: owner, VIBE_MP_ROOT: root },
              stdio: ["ignore", "ignore", "inherit", "ipc"],
            });
            child.on("message", (msg) => resolve(msg));
            child.on("exit", (code) => {
              if (code !== 0) reject(new Error(`writer ${owner} exited ${code}`));
            });
          }),
      ),
    );
    assert.equal(reports.length, 3);
    for (const report of reports) assert.equal(report.spawned, WORKERS_PER_PROCESS);
    const saved = await fileStorage(root).get("vibe:ses_director");
    assert.ok(saved, "roster must exist");
    assert.equal(saved.enabled, true);
    assert.equal(saved.workers.length, owners.length * WORKERS_PER_PROCESS, "no worker may be lost across processes");
    const names = new Set(saved.workers.map((w) => w.name));
    for (const owner of owners) {
      for (let i = 0; i < WORKERS_PER_PROCESS; i += 1) assert.ok(names.has(`${owner}-${i}`), `${owner}-${i} survived`);
    }
    assert.equal(new Set(saved.workers.map((w) => w.id)).size, saved.workers.length, "worker ids are unique");
    const contenders = reports.reduce((sum, r) => sum + (r.stats?.leaseLost ?? 0), 0);
    assert.ok(contenders >= 1, "at least one process must have observed a foreign lease (merge path exercised)");
  });
}

test("owner persisting AFTER peers merged does not drop their workers", async () => {
  // The production order the advisory described: A (lease holder) keeps
  // writing after B/C merged their workers in, and B/C exit before A. If
  // persist wrote only its own map, A's final write would erase B and C.
  const root = mkdtempSync(join(tmpdir(), "vibe-mp-order-"));
  const run = (owner, delayMs, spawns) =>
    new Promise((resolve, reject) => {
      const child = fork(SELF, [], {
        env: { ...process.env, VIBE_MP_OWNER: owner, VIBE_MP_ROOT: root, VIBE_MP_DELAY: String(delayMs), VIBE_MP_SPAWNS: String(spawns) },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      child.on("message", resolve);
      child.on("exit", (code) => code !== 0 && reject(new Error(`${owner} exited ${code}`)));
    });
  // A starts first and holds the lease; B and C merge into it and exit.
  const a = run("A", 900, 4);
  const b = run("B", 0, 3);
  const c = run("C", 0, 3);
  const reports = await Promise.all([b, c, a]);
  assert.equal(reports.length, 3);
  const saved = await fileStorage(root).get("vibe:ses_director");
  assert.ok(saved, "roster must exist");
  const names = new Set(saved.workers.map((w) => w.name));
  for (let i = 0; i < 4; i += 1) assert.ok(names.has(`A-${i}`), `A-${i} survived A's late write`);
  for (let i = 0; i < 3; i += 1) assert.ok(names.has(`B-${i}`), `B-${i} survived A's late write`);
  for (let i = 0; i < 3; i += 1) assert.ok(names.has(`C-${i}`), `C-${i} survived A's late write`);
  assert.equal(saved.workers.length, 10, "every worker from every process is in the final roster");
});

test("two processes racing to deliver one finished turn send it once", async () => {
  // The per-child guard only serializes one event loop; two windows sweep the
  // same roster. The claim must therefore live in shared storage (measured:
  // both processes delivered before the storage claim was added).
  const root = mkdtempSync(join(tmpdir(), "vibe-deliver-"));
  const storage = fileStorage(root);
  const worker = {
    id: "w1",
    cli: "fast",
    state: "idle",
    turnSeq: 1,
    turnCount: 1,
    deliveredTurn: 0,
    turnInFlight: false,
    waitClaimedTurn: 0,
    killed: false,
    gist: "brief",
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
  };
  await storage.set("vibe:d", { enabled: true, lease: { owner: "seed", at: Date.now() }, workers: [worker] });
  const runDeliver = () =>
    new Promise((resolve, reject) => {
      const child = fork(SELF, [], {
        env: { ...process.env, VIBE_MP_OWNER: "deliver", VIBE_MP_ROOT: root, VIBE_MP_ROLE: "deliver" },
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
      child.on("message", resolve);
      child.on("exit", (code) => code !== 0 && reject(new Error(`deliver exited ${code}`)));
    });
  const reports = await Promise.all([runDeliver(), runDeliver()]);
  const delivered = reports.reduce((sum, r) => sum + (r.delivered ?? 0), 0);
  assert.equal(delivered, 1, "exactly one process may deliver the turn");
  const saved = await storage.get("vibe:d");
  assert.equal(saved.workers[0].deliveredTurn, 1);
});
