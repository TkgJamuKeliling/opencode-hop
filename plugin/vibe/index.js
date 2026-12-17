import { Plugin } from "@opencode/plugin";
import { createHash } from "node:crypto";
import {
  createVibeRuntime,
  directorPrompt,
  guardToolCall,
  parseVibePrompt,
  markCommandRouted,
  consumeCommandRouted,
  validateVibeOptions,
  lockedStorage,
  VIBE_TOOL_NAMES,
} from "./runtime.js";

// Hop adaptation of omp's /vibe mode:
// - /vibe toggles director mode on the current session (command below).
// - While on, the director's toolset is read + todowrite + the five vibe_
//   tools; the execute.before hook enforces it (omp's guard).
// - Workers are persistent child sessions (fast = general agent, good =
//   build/TJK agent, models overridable via plugin options) prompted over
//   the session API; finished turns are delivered back to the director as
//   synthetic messages, unless vibe_wait claimed them first.

const DESCRIPTIONS = {
  vibe_spawn: `Starts a persistent conversational coding-agent worker session (edit, bash, grep, everything).

CLI flavor by task:
- fast: low-latency model; mechanical, well-specified work (renames, boilerplate, running tests, data collection).
- good: strong model; hard work (design, debugging, multi-file changes, judgment calls).

prompt: first session instruction. Worker starts with NO context beyond it; include files, constraints, acceptance criteria.
name: optional session label; otherwise generated.

Returns session id immediately. On worker completion, turn result activity trace + worker response delivered automatically. Do not wait unless blocked; direct other sessions.

Session persists after turn; remembers whole conversation. Same-workstream follow-up: vibe_send; NEVER spawn second session.`,
  vibe_send: `Send a worker session message by id from vibe_spawn/vibe_list. Session retains full conversation history; refer naturally ("now do the same for the other module").

message may be omitted while the worker is mid-turn: the steer carries no text. When the worker is idle, message is required.

Returns immediately with an ack:
- turn: worker idle — new turn; result self-delivers when done.
- steered: worker mid-turn — message injected into the running turn as live steering.

Use for follow-ups, corrections, scope changes, review requests. NEVER re-explain prior context; session already has it.`,
  vibe_wait: `Blocks until ONE watched session finishes its current turn, the timeout elapses, or you are interrupted — not until all finish. Re-issue to keep waiting.

Turn results normally deliver themselves; you NEVER need this to receive output. Use it only when you are completely blocked and cannot direct any other session.

- sessions: ids to watch. Omit to watch every session with a turn in flight.
- timeout: seconds to wait (default 30, clamped to 600).

A finished turn's full result (activity trace + response) is returned here and will not be re-delivered separately.`,
  vibe_kill: `Terminates worker session: aborts in-flight turn, if any; discards session. Conversation cannot continue; transcript remains in that session.

Kill stuck, looping, or completed-workstream sessions. Free dead weight — legible roster.`,
  vibe_list: `Worker-session roster: id, CLI flavor (fast/good), state (starting/running/idle/dead), model, turn count, queued messages, one-line gist of latest activity. Sessions you killed collapse to one trailing line of ids.

Use to reorient: existing sessions, busy workers, idle workers ready for next instruction.`,
};

export default Plugin.define({
  id: "opencode-hop.vibe",
  async setup(ctx) {
    // Scope rosters (and their cross-process lock) to this window's location:
    // without it every window in every workspace shares one vibe: namespace,
    // and server-wide keys plus two windows' rosters exhausted the scan page
    // budget (verified: the index gave up and roster answers were empty).
    const locationScope = (() => {
      try {
        return `loc-${createHash("sha1").update(String(ctx.location?.directory ?? process.cwd())).digest("hex").slice(0, 12)}`;
      } catch {
        return "default";
      }
    })();
    const runtime = createVibeRuntime({
      session: ctx.session,
      // The storage lock is scoped the same way, so two checkouts never
      // serialize against each other while both windows of one do.
      storage: lockedStorage(ctx.storage, locationScope),
      scope: `${locationScope}-`,
      options: ctx.options ?? {},
      agentList: async () => {
        const page = await ctx.agent.list();
        const data = Array.isArray(page) ? page : page?.data ?? [];
        return data.map((a) => a.id).filter(Boolean);
      },
    });
    runtime.caps.instructions = Boolean(ctx.session?.instructions?.entry?.put);
    runtime.caps.synthetic = typeof ctx.session?.synthetic === "function";
    runtime.caps.idleHook = typeof ctx.session?.hook === "function";
    if (!runtime.caps.synthetic) {
      ctx.log?.("warn", "vibe: host has no session.synthetic; worker results stay readable via vibe_wait only.");
    }
    for (const warning of validateVibeOptions(ctx.options ?? {})) {
      try {
        ctx.log?.("warn", warning);
      } catch {}
    }
    // Crash reconciliation via boot marker: previous-process turns still
    // marked in flight are orphans (verified: kill -9 leaves the host
    // session busy forever). Same-process setups (other locations, plugin
    // reload) reuse the boot id and skip, so live long turns are never
    // false-orphaned. Heartbeat keeps the marker fresh while we live.
    const bootId = (globalThis.__vibeBootId ??= `boot-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await runtime.reconcileOnBoot(bootId);
    // Announce mode changes via a session instruction entry: rendered at the
    // next step boundary without queuing a turn (visible feedback for the
    // otherwise silent bare toggle).
    const announceMode = async (sessionID, enabled, persistFailed = false) => {
      try {
        if (!runtime.caps.instructions) return;
        const entry = ctx.session.instructions.entry;
        if (enabled) {
          await entry.put({
            sessionID,
            key: "vibe-mode",
            value: persistFailed
              ? "Vibe mode is ON for this session: you are the director (this change could not be saved; a restart may revert it)."
              : "Vibe mode is ON for this session: you are the director.",
          });
        } else if (persistFailed && typeof entry.put === "function") {
          // An unsaved OFF must not look like a clean one: leave a caveat
          // entry instead of silently removing the banner.
          await entry.put({
            sessionID,
            key: "vibe-mode",
            value: "Vibe mode is OFF in this process, but the change could not be saved; a restart may revive it.",
          });
        } else if (typeof entry.remove === "function") {
          // Drop the entry rather than writing "OFF": a stale banner must not
          // persist into later turns of a long-lived session.
          await entry.remove({ sessionID, key: "vibe-mode" });
        }
      } catch {
        // Announcement is best-effort; the mode itself already toggled.
      }
    };
    // Background sweeper: the host does not fire the idle hook for sessions
    // that are not children, so a worker finishing while no director turn is
    // running would wait for the next director activity (observed live in
    // headless runs). Sweep loaded rosters on a timer instead, so a finished
    // turn is delivered without needing the director to act.
    if (!globalThis.__vibeSweepTimer) {
      globalThis.__vibeSweepTimer = setInterval(() => {
        void runtime.sweepPending().catch(() => {});
      }, 15_000);
      globalThis.__vibeSweepTimer.unref?.();
    }
    if (!globalThis.__vibeBootTimer) {
      globalThis.__vibeBootTimer = setInterval(() => {
        void runtime.touchBoot(bootId);
      }, 20_000);
      globalThis.__vibeBootTimer.unref?.();
    }

    // Host descriptors are only informational: a skipped model vendor may
    // expose the underlying tools under other names (verified: `search`
    // instead of `grep`/`glob`), so the guard allowlist is the policy.
    let availableTools = null;
    const hasTools = async (names) => {
      try {
        availableTools ??= (await ctx.tool.list()).map((tool) => tool.id ?? tool.name);
      } catch {
        return null; // unknown: keep the default shape
      }
      return names.some((name) => availableTools.includes(name));
    };

    // Another plugin owning one of our names would be overridden by the later
    // registration (verified host rule) and silently change /vibe's behavior.
    try {
      const owners = new Map(
        (await ctx.tool.list()).filter((tool) => VIBE_TOOL_NAMES.includes(tool.id ?? tool.name)).map((tool) => [tool.id ?? tool.name, tool]),
      );
      for (const [name, tool] of owners) {
        if (!tool.plugin || !String(tool.plugin).includes("vibe")) {
          ctx.log?.("warn", `vibe: tool "${name}" is already registered by ${tool.plugin ?? "another plugin"}; vibe will override it.`);
        }
      }
    } catch {
      // Listing is best-effort.
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "vibe_spawn",
        description: DESCRIPTIONS.vibe_spawn,
        input: {
          type: "object",
          properties: {
            cli: { type: "string", enum: ["fast", "good"], description: "Worker flavor: fast (mechanical) or good (hard work)" },
            prompt: { type: "string", description: "First instruction for the worker session; it starts blank, include files, constraints, acceptance criteria" },
            name: { type: "string", maxLength: 48, description: "Optional session label" },
          },
          required: ["cli", "prompt"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { content, metadata } = await runtime.spawn(context.sessionID, input);
          return { content, metadata };
        },
      });
      editor.add({
        name: "vibe_send",
        description: DESCRIPTIONS.vibe_send,
        input: {
          type: "object",
          properties: {
            session: { type: "string", description: "Worker session id (or name) from vibe_spawn/vibe_list" },
            message: {
              type: "string",
              description:
                "Follow-up, correction, or next step; the session retains context. Optional while the worker is mid-turn (a steer carries no text)",
            },
          },
          required: ["session"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const id = input.session ?? input.sessionID ?? input.sessionId;
          let message = input.message;
          if ((typeof message !== "string" || !message.trim()) && runtime.canSteer(context.sessionID, id)) {
            // A steer carries nothing the model must type: verified live that
            // models then guess the schema (sessionId). Steer an empty message
            // instead of failing the call.
            message = input.message = "Continue, checking your work against the request.";
          }
          const { content, metadata } = await runtime.send(context.sessionID, input);
          return { content, metadata };
        },
      });
      editor.add({
        name: "vibe_wait",
        description: DESCRIPTIONS.vibe_wait,
        input: {
          type: "object",
          properties: {
            sessions: { type: "array", items: { type: "string" }, description: "Session ids to watch; omit for every session with a turn in flight" },
            timeout: { type: "number", exclusiveMinimum: 0, description: "Seconds to wait (default 30)" },
          },
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { content, metadata } = await runtime.wait(context.sessionID, {
            sessions: input.sessions,
            timeout: input.timeout,
            signal: context.signal,
            progress: typeof context.progress === "function" ? (u) => context.progress(u) : undefined,
          });
          return { content, metadata };
        },
      });
      editor.add({
        name: "vibe_kill",
        description: DESCRIPTIONS.vibe_kill,
        input: {
          type: "object",
          properties: {
            session: { type: "string", description: "Worker session id (or name) to terminate" },
          },
          required: ["session"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { content, metadata } = await runtime.kill(context.sessionID, input);
          return { content, metadata };
        },
      });
      editor.add({
        name: "vibe_list",
        description: DESCRIPTIONS.vibe_list,
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, context) => {
          const { content, metadata } = await runtime.list(context.sessionID);
          return { content, metadata };
        },
      });
    });

    await ctx.command.transform((editor) => {
      editor.add({
        name: "vibe",
        description: "Toggle vibe director mode: this session only directs persistent fast/good worker sessions and verifies with read",
        execute: async ({ sessionID, prompt, delivery }) => {
          const { enabled, killed, persistFailed } = await runtime.toggle(sessionID);
          ctx.log?.("info", `vibe toggle session=${sessionID} enabled=${enabled} killed=${killed} persistFailed=${Boolean(persistFailed)}`);
          if (persistFailed) {
            ctx.log?.("warn", `vibe: the mode change for ${sessionID} could not be saved; a restart may revert it`);
          }
          await announceMode(sessionID, enabled, persistFailed);
          // Toggling must not force a model turn: bare `/vibe` just flips the
          // mode (the next user message carries the director prompt). Only a
          // `/vibe <task>` invocation prompts, with the user's own text.
          const task = typeof prompt?.text === "string" ? prompt.text.trim() : "";
          const hasFiles = Array.isArray(prompt?.files) && prompt.files.length > 0;
          if (!task && !hasFiles) return;
          // The queued prompt runs through the prompt hook below; mark it so
          // that hook does not toggle the mode a second time (that flipped it
          // straight back off — verified on the host).
          markCommandRouted(task);
          await ctx.session.prompt({ ...prompt, sessionID, delivery: delivery ?? "queue" });
        },
      });
    });

    // Fallback activation: a leading "/vibe" prompt (headless runs may not
    // route through the command executor) toggles the same state; any task
    // text after it is kept as the prompt. Worker sessions never toggle
    // (index rebuilt from storage first). Also flushes pending turn results
    // for vibe-mode sessions — the retry point for failed/deferred delivery.
    await ctx.session.hook("prompt", async (event) => {
      const parsed = parseVibePrompt(event.prompt?.text ?? "");
      if (parsed) {
        await runtime.ensureIndexed(event.sessionID);
        if (runtime.isWorker(event.sessionID)) return;
        if (consumeCommandRouted(parsed.task)) {
          // Already toggled by the `/vibe` command: keep the user's text as-is.
          event.prompt.text = parsed.task;
          return;
        }
        const { enabled, killed, persistFailed } = await runtime.toggle(event.sessionID, "prompt");
        if (persistFailed) ctx.log?.("warn", `vibe: the mode change for ${event.sessionID} could not be saved`);
        await announceMode(event.sessionID, enabled, persistFailed);
        event.prompt.text = parsed.task
          ? parsed.task
          : enabled
            ? "Vibe mode ON. You are the DIRECTOR for this session: split the work, vibe_spawn fast/good workers with complete briefs, direct them with vibe_send, and verify every result by reading files. Never edit, run, grep, or build yourself."
            : persistFailed
              ? `Vibe mode OFF in this process. ${killed} worker session(s) terminated — but the change could not be saved, so a restart may revive the mode.`
              : `Vibe mode OFF. ${killed} worker session(s) terminated. Continue normally.`;
        return;
      }
      await runtime.ensureLoaded(event.sessionID);
      if (runtime.peekEnabled(event.sessionID)) {
        // Bounded like the sweeper: a 200-turn backlog made this flush take
        // ~1s inside a prompt hook (measured). The rest goes out on the next
        // sweep, so the hook never blocks on the backlog.
        await runtime.deliverPendingAll(event.sessionID, { limit: 25 });
      }
    });

    // Director system prompt, only on vibe-mode sessions. Tool names come
    // from the snapshot (fallback: the registry); an all-builtin snapshot
    // reuses one cached render so the prompt stays byte-stable.
    const BUILTIN_TOOLSET = ["read", "write", "edit", "apply_patch", "search", "glob", "find", "task"];
    let builtinPromptCache = null;
    let liveToolset = null;
    const computeToolset = async (tools) => {
      const requested = [
        ["read", "read"],
        ["write", "write"],
        ["edit", "edit"],
        ["apply_patch", "apply_patch"],
        ["search", "search"],
        ["glob", "glob"],
        ["find", "find"],
        ["task", "task"],
      ];
      const toolset = [];
      for (const names of requested) {
        if (names.some((name) => name in tools)) toolset.push(names[0]);
        else if (Object.keys(tools).length === 0) {
          const verdict = await hasTools(names);
          if (verdict !== false) toolset.push(names[0]);
        }
      }
      return toolset;
    };
    await ctx.session.hook("context", async (event) => {
      await runtime.ensureLoaded(event.sessionID);
      if (!runtime.peekEnabled(event.sessionID)) return;
      const tools = event.tools ?? {};
      const todoAvailable = "todowrite" in tools || "todo" in tools;
      const toolset = await computeToolset(tools);
      const isDefaultShape =
        todoAvailable &&
        toolset.length === BUILTIN_TOOLSET.length &&
        toolset.every((name, i) => name === BUILTIN_TOOLSET[i]);
      let text;
      if (isDefaultShape && builtinPromptCache) {
        text = builtinPromptCache;
      } else if (isDefaultShape) {
        text = directorPrompt({ todoAvailable, toolset });
        builtinPromptCache = text;
      } else {
        text = directorPrompt({ todoAvailable, toolset });
      }
      event.system.push({ type: "text", text });
    });

    // Worker turn finished: deliver its result to the director session.
    await ctx.session.hook("experimental.idle", async (event) => {
      await runtime.onWorkerIdle(event.sessionID);
    });

    // Mode guard: runs for EVERY tool event, inner host-gated ones included
    // (verified: shell fired its own event with codemode: true, and a thrown
    // guard blocked it). Logic in runtime.guardToolCall, unit-tested there.
    await ctx.tool.hook("execute.before", (event) => {
      const message = guardToolCall({ enabled: runtime.peekEnabledOrUnknown(event.sessionID), tool: event.tool, input: event.input });
      if (message) throw new Error(message);
    });
  },
});
