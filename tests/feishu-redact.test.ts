import { createIMAdapterModule } from "../src/modules/protocol-im/adapter.js";
import { expect, it } from "vitest";
import { redact } from "../src/modules/protocol-im/redact.js";
import { renderFeishuFinalCard } from "../src/modules/protocol-im/feishu-cards.js";
import { TurnSnapshotTracker } from "../src/modules/protocol-im/primitives.js";
import { wireText } from "../src/modules/protocol-im/peer-message.js";

it("masks credential forms while preserving ordinary hashes and Feishu IDs", () => {
  const sha = "ab12".repeat(10);
  const id = `ou_${"a1".repeat(16)}`;
  const secrets = ["Bearer abcDEF12+/=", '"api_key": "fixture with spaces"', "Cookie: a=one; b=two",
    "sk-" + "x".repeat(20), "eyJaaaaaaaa.bbbbbbbb.cccccccc", "Ab1z".repeat(12)];
  for (const secret of secrets) {
    const result = redact(`${sha} ${id}\n${secret}`);
    expect(result).toContain(`${sha} ${id}`);
    expect(result).toContain("[redacted]");
    expect(result).not.toContain(secret);
    expect(redact(result)).toBe(result);
  }
});

it("redacts card summaries, options and bot text without changing callback or mention IDs", () => {
  const tracker = new TurnSnapshotTracker("session-42");
  const card = renderFeishuFinalCard(tracker.snapshot,
    "**token=fixture-title**\npassword=fixture-body\nOptions: secret=fixture-option | OK\nReminder: api_key=fixture-reminder");
  expect(JSON.stringify(card)).not.toContain("fixture-");
  expect(JSON.stringify(card)).toContain('"sessionId":"session-42"');
  expect(JSON.parse(wireText("password=fixture-body", [{ id: "ou_test", name: "Test" }])).text)
    .toBe('<at user_id="ou_test">Test</at> password=[redacted]');
});

it("hides home prefixes in paths, cards and outbound text", () => {
  const paths = "/home/alice /data00/home/alice/project /Users/alice/.config /root/log";
  const masked = "~ ~/project ~/.config ~/log";
  expect(redact(paths)).toBe(masked);
  expect(redact(masked)).toBe(masked);
  expect(redact("/tmp/project /rooted https://example.org/home/news")).toBe("/tmp/project /rooted https://example.org/home/news");
  expect(JSON.parse(wireText(paths)).text).toBe(masked);
  const card = renderFeishuFinalCard(new TurnSnapshotTracker("s").snapshot, paths);
  expect(JSON.stringify(card)).not.toContain("alice");
});

it("keeps commit URLs and mixed-case paths intact", () => {
  const paths = ["https://github.com/example-org/sample-project/commit/0123456789abcdef0123456789abcdef01234567",
    "https://github.com/example-org/sample-project/blob/main/src/modules/protocol-im/OAuth2Helper.ts",
    "src/modules/discovery-router/OAuth2PkceProvider.ts"];
  for (const path of paths) expect(redact(path)).toBe(path);
  expect(redact("file:///home/alice/log PATH=/root:/usr/bin (cwd=/root), /root; /root,"))
    .toBe("file://~/log PATH=~:/usr/bin (cwd=~), ~; ~,");
});

it("masks userinfo, camelCase keys, PEM blocks and complete authorization values", () => {
  const samples = ["https://alice:fixture@git.example/repo", "postgres://admin:fixture!@db.example:5432/prod",
    ...["accessToken", "refreshToken", "appSecret", "privateKey"].map(key => JSON.stringify({ [key]: "fixture" })),
    "-----BEGIN RSA PRIVATE KEY-----\nfixture/line\nfixture==\n-----END RSA PRIVATE KEY-----",
    "Authorization: Token fixture", "Authorization: ApiKey fixture", "Bearer tok:fixture$123", "curl -u user:fixture"];
  for (const sample of samples) {
    const result = redact(sample);
    expect(result).not.toContain("fixture");
    expect(result).toContain("[redacted]");
    expect(redact(result)).toBe(result);
  }
});

it("masks event bodies and nested metadata before delivering events and snapshots", async () => {
  const received: unknown[] = [];
  const adapter = createIMAdapterModule({ onIMEvent(e) { received.push(e); }, onSnapshot(s) { received.push(s); } });
  const send = adapter.onEvent!;
  const base = { sessionId: "s", turn: 1, callId: "c" };
  const text = "token=fixture";
  await send({ ...base, type: "tool_start", command: "pwd", description: text });
  await send({ ...base, type: "tool_end", blocked: true, reason: text, result: { output: "", fullOutputPath: "/home/fixture/log",
    exitCode: 1, truncated: false, timedOut: false, aborted: false, durationMs: 1, backend: "test" } });
  await send({ ...base, type: "transcript_edit", record: { turn: 1, timestamp: "now", when: "before_call", itemsBefore: 1,
    itemsAfter: 0, bytesBefore: 1, bytesAfter: 0, bytesSaved: 1, removedCallIds: [], summary: text } });
  for (const delta of ["token=", "fixture"]) await send({ ...base, type: "text_delta", delta });
  for (const stopReason of ["stop", "tool_use"]) await send({ ...base, type: "turn_end", stopReason, text, model: "m",
    providerId: "p", usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 } });
  await send({ ...base, type: "error", message: text });
  expect(JSON.stringify(received)).toContain("~/log");
  expect(JSON.stringify(received)).not.toContain("fixture");
});

it("masks emails and Chinese mobile numbers while preserving git remotes, IDs and timestamps", () => {
  const email = "4438353+ojxio@users.noreply.github.com";
  const samples = [
    `author: Jimi <${email}>`,
    "Contact alice.bob+tag@sub.example.co.uk or mailto:alice@example.com",
    "Please contact alice@example.com.",
    `Verified ${email}.`,
    "Email alice@example.com...",
    '{"email":"alice@example.com"}',
    "邮箱alice@example.com已核对",
    "Call 13812345678 or +86 13812345678 or +86-13987654321",
  ];
  for (const sample of samples) {
    const result = redact(sample);
    expect(result).toContain("[redacted]");
    expect(result).not.toContain("alice");
    expect(result).not.toContain(email);
    expect(result).not.toContain("13812345678");
    expect(result).not.toContain("13987654321");
    expect(redact(result)).toBe(result);
  }
  const safe = [
    "git@github.com:onlyloops/onlyloops.git",
    "@onlyloops/pkg pkg@1.2.3",
    "1798127789 1798127789158",
    "https://github.com/onlyloops/onlyloops/actions/runs/51619266352/job/159550728626",
    "https://example.test/runs/13812345678",
    "fl_13812345678",
  ];
  for (const value of safe) expect(redact(value)).toBe(value);

  expect(redact("Please contact alice@example.com.")).toBe("Please contact [redacted].");
  expect(redact("Email alice@example.com...")).toBe("Email [redacted]...");
  expect(redact("alice@example.com.123")).toBe("alice@example.com.123");

  const card = renderFeishuFinalCard(new TurnSnapshotTracker("session-9").snapshot, `**${email}**\nContact alice@example.com.`);
  const raw = JSON.stringify(card);
  expect(raw).not.toContain("noreply.github.com");
  expect(raw).not.toContain("alice@example.com");
  expect(raw).toContain("[redacted].");
});
