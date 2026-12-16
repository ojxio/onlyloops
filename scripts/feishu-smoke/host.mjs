import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const WAIT_COMMAND = "sleep 20";
const WAIT_CALL = "qa-wait";

function fixtureTransport(prefix, nonce) {
  return {
    async complete(provider, { items, model }) {
      const prompts = items.filter(i => i.type === "message" && i.role === "user").map(i => JSON.parse(i.content).operator_instruction.text);
      const command = prompts.at(-1).slice(prefix.length);
      let text = "";
      const toolCalls = [];
      if (command === "wait") {
        if (items.at(-1).type === "function_call_output") throw new Error("Wait ended without cancellation");
        toolCalls.push({ id: WAIT_CALL, name: "bash", arguments: { command: WAIT_COMMAND } });
      } else if (command === "ping") {
        text = `pong ${nonce}`;
      } else {
        const remember = `${prefix}remember `;
        text = prompts.findLast(p => p.startsWith(remember))?.slice(remember.length) ?? "No marker";
      }
      return { text, toolCalls, stopReason: toolCalls.length ? "tool_calls" : "stop", providerId: provider.id, model,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 } };
    },
  };
}

// The launcher supplies an isolated bot-only CLI home and environment.
const emit = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);

export async function startHost(env, { report = emit, spawnConsumer = spawn, runner } = {}) {
  const { QA_CHAT_ID: chat, QA_ACTOR_ID: actor, QA_NONCE: nonce,
    QA_BOT_PROFILE: profile, QA_CANDIDATE_DIR: candidate } = env;
  if (![chat, actor, nonce, profile, candidate].every(value => value?.trim())) {
    throw new Error("Missing smoke host configuration");
  }
  if (env.QA_USER_PROFILE) throw new Error("Bot-only environment required");
  const { OnlyLoopsKernel, createSandboxGuardModule, detectSandboxCapabilities, ApprovalGate, FeishuSessionBridge, LarkCliMessenger, LarkCliEventSource } =
    await import(pathToFileURL(resolve(candidate, "dist/index.js")).href);
  if (!detectSandboxCapabilities().supported) throw new Error("Native sandbox unavailable");
  const sessionRoot = mkdtempSync(resolve(tmpdir(), "feishu-smoke-"));
  const messenger = new LarkCliMessenger({ profile, runner });
  let activeTurn;
  let pending = Promise.resolve();
  const received = new Set();
  const prefix = `QA ${nonce} `;
  let waiting = false;
  let stopRequested = false;
  let activeKernel;
  const bridge = new FeishuSessionBridge({
    gate: new ApprovalGate(),
    messenger: {
      async sendCard(...args) {
        const id = await messenger.sendCard(...args);
        activeTurn.messageId = id;
        return id;
      },
      patchCard: (...args) => messenger.patchCard(...args),
      async replyCard(...args) {
        const id = await messenger.replyCard(...args);
        activeTurn.messageId = id;
        return id;
      },
    },
    createSession(sessionId) {
      const kernel = new OnlyLoopsKernel({
        sessionId, cwd: sessionRoot, sessionDir: resolve(sessionRoot, sessionId),
        transport: fixtureTransport(prefix, nonce), maxTurns: 2, defaultTimeoutSeconds: 25,
        defaultTarget: { model: "fixture", provider: { id: "fixture", name: "Fixture", source: "custom",
          api: "openai-chat", baseUrl: "", authMode: "none", models: [{ id: "fixture" }] } },
        modules: [createSandboxGuardModule({ sandboxMode: "read-only", allowNetwork: false,
          envPolicy: { inherit: "none", set: { PATH: "/usr/bin:/bin", HOME: sessionRoot } },
          guardian: command => ({ allow: command === WAIT_COMMAND, riskLevel: "low" }),
        })],
      });
      let interrupted = false;
      kernel.subscribe(event => {
        if (event.callId !== WAIT_CALL) return;
        if (event.type === "tool_start" && event.command === WAIT_COMMAND) {
          waiting = true;
          report({ event: "started", sessionId });
        }
        if (event.type === "tool_end") {
          waiting = false;
          const result = event.result;
          interrupted = !event.blocked && result.aborted && !result.timedOut && result.exitCode !== 0 &&
            ["bwrap", "seatbelt"].includes(result.backend) && result.durationMs < 20_000;
        }
      });
      return {
        subscribe: listener => kernel.subscribe(listener),
        abort: () => kernel.abort(),
        async run(text) {
          activeKernel = kernel;
          activeTurn.sessionId = sessionId;
          try {
            const result = await kernel.run(text);
            if (activeTurn.case === "wait") {
              if (!stopRequested || !interrupted || result.stopReason !== "cancelled") throw new Error("Wait cancellation failed");
              report({ event: "cancelled", sessionId });
            }
            return result;
          } catch {
            report({ event: "error", kind: "FAIL" });
            throw new Error("Smoke kernel run failed");
          } finally {
            activeKernel = undefined;
            waiting = false;
          }
        },
      };
    },
  });
  const ready = new Set();
  const startTime = Date.now() - 5_000; // Feishu timestamps can lag the runner clock.
  const source = new LarkCliEventSource({
    profile,
    authorize: (chatId, actorId) => chatId === chat && actorId === actor,
    spawn(command, args) {
      const key = args[2];
      // Filter at the consumer so unrelated messages never enter candidate code.
      const filter = key === "im.message.receive_v1" ? [
        `.chat_type == "group"`, `.chat_id == ${JSON.stringify(chat)}`,
        `.sender_id == ${JSON.stringify(actor)}`, `.sender_type == "user"`, `.message_type == "text"`,
        `((.create_time | tonumber) >= ${startTime})`,
        `((.content | startswith(${JSON.stringify(prefix)})) or .content == "/stop")`,
      ].join(" and ") : "false";
      const child = spawnConsumer(command, [...args, "--jq", `select(${filter})`]);
      createInterface({ input: child.stderr }).on("line", line => {
        if (line === `[event] ready event_key=${key}` && !ready.has(key)) {
          ready.add(key);
          if (ready.size === 2) report({ event: "ready" });
        }
      });
      return child;
    },
    onError() {
      source.stop();
      process.exitCode = 1;
      report({ event: "error", kind: "INFRA_ERROR" });
      process.stderr.write("QA_DIAG EVENT_STREAM_CLOSED\n");
    },
  });
  const cleanup = () => rmSync(sessionRoot, { recursive: true, force: true });
  process.once("exit", cleanup);
  source.start({
    handleCardCallback() {},
    async handleMessage(message) {
      const { text, messageId } = message;
      if (!messageId || message.threadId) return;
      if (text === "/stop") {
        if (waiting) {
          stopRequested = true;
          await bridge.handleMessage(message);
        }
        return;
      }
      if (!text.startsWith(prefix)) return;
      const command = text.slice(prefix.length);
      const marker = command.slice("remember ".length);
      const remember = command.startsWith("remember ") && marker.length > 0 && marker.length <= 256 &&
        Array.from(marker).every(char => char.trim());
      if (!remember && !["recall", "wait", "ping"].includes(command)) return;
      const turn = { case: remember ? "remember" : command };
      if (received.has(turn.case)) return;
      received.add(turn.case);
      pending = pending.then(async () => {
        activeTurn = turn;
        try {
          await bridge.handleMessage(message);
        } catch {
          report({ event: "error", kind: "INFRA_ERROR" });
          process.stderr.write("QA_DIAG BOT_API_ERROR\n");
          source.stop();
          process.exitCode = 1;
          return;
        }
        if (turn.messageId && turn.sessionId) report({ event: "final", ...turn });
      });
      await pending;
    },
  });
  return async () => {
    source.stop();
    activeKernel?.abort();
    try { await pending; } finally { cleanup(); process.off("exit", cleanup); }
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const stop = await startHost(process.env);
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch {
    emit({ event: "error", kind: "INFRA_ERROR" });
    process.stderr.write("QA_DIAG HOST_START_FAILED\n");
    process.exitCode = 1;
  }
}
