const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const src = fs.readFileSync(path.join(__dirname, "../addon/codex.js"), "utf8");

function load(options = {}) {
  const timers = [];
  const context = {
    ChromeUtils: {
      importESModule: spec => spec.includes("Timer") ? {
        setTimeout: (fn, ms) => { timers.push(ms); return timers.length; },
        clearTimeout: () => {},
      } : {},
    },
    aiSidebarVersion: options.version,
  };
  vm.runInNewContext(src, context);
  return { context, timers };
}

const turn = (question, answer) => ({
  items: [
    { type: "userMessage", content: [{ type: "text", text: question }] },
    { type: "agentMessage", text: answer },
  ],
});
const plain = value => JSON.parse(JSON.stringify(value));

test("Codex history pages through turns with the server cursor", async () => {
  const { context } = load();
  const calls = [];
  const connection = new context.CodexConnection(() => {}, () => {});
  connection.request = async (method, params, timeout) => {
    calls.push({ method, params, timeout });
    if (method === "thread/turns/list") {
      if (!params.cursor) return { data: [turn("q2", "a2"), turn("q1", "a1")], nextCursor: "older-1" };
      return { data: [turn("q0", "a0")], nextCursor: null };
    }
    return {};
  };
  const recent = await connection.resumeThread("thread-1", "C:\\work");
  assert.deepEqual(plain(recent), {
    id: "thread-1",
    messages: [
      { author: "你", text: "q1" }, { author: "Codex", text: "a1" },
      { author: "你", text: "q2" }, { author: "Codex", text: "a2" },
    ],
    previous: "older-1",
  });
  const older = await connection.loadHistory("thread-1", "older-1");
  assert.deepEqual(plain(older), {
    messages: [{ author: "你", text: "q0" }, { author: "Codex", text: "a0" }],
  });
  assert.equal(older.previous, undefined);
  const turns = calls.filter(call => call.method === "thread/turns/list");
  assert.equal(turns.length, 2);
  assert.equal(turns[1].params.cursor, "older-1");
  assert.equal(turns[0].params.cursor, undefined);
  assert.equal(calls.some(call => call.method === "thread/resume"), true);
});

test("JSON-RPC timeouts are per method and closed connections reject immediately", async () => {
  const { context, timers } = load();
  const connection = new context.JsonLineConnection(() => {}, () => {});
  assert.equal(connection.timeoutFor("thread/turns/list"), 90000);
  assert.equal(connection.timeoutFor("thread/resume"), 90000);
  assert.equal(connection.timeoutFor("session/events"), 60000);
  assert.equal(connection.timeoutFor("turn/start"), 60000);
  assert.equal(connection.timeoutFor("unknown/method"), 30000);

  connection.write = async () => {};
  const pending = connection.request("thread/resume", {});
  assert.equal(timers.at(-1), 90000);
  connection.close(new Error("done"));
  await assert.rejects(pending, /done/);

  const closed = new context.JsonLineConnection(() => {}, () => {});
  closed.closed = true;
  await assert.rejects(closed.request("thread/resume", {}), /连接已关闭/);
  assert.equal(timers.length, 1, "closed connection must not arm a timer");
});
