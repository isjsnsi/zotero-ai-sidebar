const test = require("node:test");
const assert = require("node:assert/strict");
const { DshStream } = require("../addon/dsh-stream.js");

function snapshot(revision = 0, activeAttempt) {
  return { type: "snapshot", assistantStream: { revision, activeAttempt } };
}

function frame(revision, attemptId, type, extra = {}) {
  return { type: "assistant-stream-frame", frame: { type, attemptId, revision, ...extra } };
}

function chunk(revision, attemptId, index, value) {
  return frame(revision, attemptId, "chunk", { index, chunk: value });
}

test("DSH live tracker joins text deltas and never exposes private reasoning", () => {
  const tracker = DshStream.createTracker();
  assert.equal(tracker.accept(snapshot()), null);
  assert.deepEqual(tracker.accept(frame(1, "attempt-a", "start")),
    { kind: "start", reset: true, phase: "thinking" });

  // A reasoning chunk is only a progress heartbeat, never user-visible content.
  assert.deepEqual(tracker.accept(chunk(2, "attempt-a", 0,
    { type: "reasoning-delta", text: "private chain of thought" })), { kind: "activity" });
  assert.equal(tracker.state().text, "");
  assert.equal(tracker.state().phase, "thinking");

  // Frames already represented by the revision counter are ignored.
  assert.equal(tracker.accept(chunk(2, "attempt-a", 0, { type: "text-delta", text: "duplicate" })), null);
  assert.deepEqual(tracker.accept(chunk(3, "attempt-a", 1, { type: "text-delta", text: "Hello" })),
    { kind: "delta", text: "Hello", phase: "answering", recovered: false });
  assert.deepEqual(tracker.accept(chunk(4, "attempt-a", 2, { type: "usage", tokens: 5 })), { kind: "activity" });
  assert.deepEqual(tracker.accept(chunk(5, "attempt-a", 3, { type: "text-delta", text: " world" })),
    { kind: "delta", text: " world", phase: "answering", recovered: false });
  assert.deepEqual(tracker.accept(frame(6, "attempt-a", "end", {
    outcome: { kind: "committed", eventType: "assistant/message" },
  })),
    { kind: "settled", outcome: "committed" });
  assert.equal(tracker.state().text, "Hello world");
  assert.equal(tracker.state().phase, "settling");
});

test("DSH live tracker deduplicates retried chunks by index", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(snapshot());
  tracker.accept(frame(1, "attempt-b", "start"));
  tracker.accept(chunk(2, "attempt-b", 0, { type: "text-delta", text: "A" }));
  assert.equal(tracker.accept(chunk(3, "attempt-b", 0, { type: "text-delta", text: "A" })), null);
  tracker.accept(chunk(4, "attempt-b", 2, { type: "text-delta", text: "C" }));
  assert.equal(tracker.state().text, "AC");
});

test("DSH live tracker unwraps the remote mux item envelope", () => {
  const stream = DshStream.createTracker();
  stream.accept({ type: "item", streamId: "mux-1", value: snapshot(0) });
  stream.accept({
    type: "item", streamId: "mux-1", value: {
      type: "assistant-stream",
      frame: { type: "start", attemptId: "a1", revision: 1, startedAfterSeq: 12, turn: 1, step: 1 },
    },
  });
  const delta = stream.accept({
    type: "item", streamId: "mux-1", value: {
      type: "assistant-stream",
      frame: { type: "chunk", attemptId: "a1", revision: 2, index: 0, time: 1, chunk: { type: "text-delta", index: 0, text: "你好" } },
    },
  });
  assert.deepEqual(delta, { kind: "delta", text: "你好", phase: "answering", recovered: false });
  assert.equal(stream.state().text, "你好");
  assert.equal(stream.accept({ type: "item", streamId: "mux-1", value: { type: "end", streamId: "mux-1" } }), null);
});

test("a fresh attempt clears the previous attempt's preview", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(snapshot());
  tracker.accept(frame(1, "attempt-old", "start"));
  tracker.accept(chunk(2, "attempt-old", 0, { type: "text-delta", text: "stale" }));
  assert.deepEqual(tracker.accept(frame(3, "attempt-new", "start")),
    { kind: "start", reset: true, phase: "thinking" });
  assert.equal(tracker.state().text, "");
  tracker.accept(chunk(4, "attempt-new", 0, { type: "text-delta", text: "fresh" }));
  assert.equal(tracker.state().text, "fresh");
});

test("an abandoned attempt is replaced without leaking its partial answer", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(snapshot());
  tracker.accept(frame(1, "attempt-1", "start"));
  tracker.accept(chunk(2, "attempt-1", 0, { type: "text-delta", text: "half" }));
  assert.deepEqual(tracker.accept(frame(3, "attempt-1", "end", { outcome: { kind: "abandoned" } })),
    { kind: "abandoned", phase: "thinking" });
  assert.equal(tracker.state().text, "");
  tracker.accept(frame(4, "attempt-2", "start"));
  tracker.accept(chunk(5, "attempt-2", 0, { type: "text-delta", text: "whole" }));
  assert.equal(tracker.state().text, "whole");
});

test("reconnecting from a snapshot skips chunks already in the baseline", () => {
  const tracker = DshStream.createTracker();
  assert.deepEqual(tracker.accept(snapshot(7, { attemptId: "attempt-r", nextIndex: 3 })),
    { kind: "recover", phase: "thinking" });
  assert.equal(tracker.state().attemptId, "attempt-r");
  assert.equal(tracker.state().revision, 7);
  assert.equal(tracker.accept(chunk(8, "attempt-r", 2, { type: "text-delta", text: "already seen" })), null);
  assert.deepEqual(tracker.accept(chunk(9, "attempt-r", 3, { type: "text-delta", text: "tail" })),
    { kind: "delta", text: "tail", phase: "answering", recovered: true });
  assert.equal(tracker.state().text, "tail");
});

test("end frames from a previous attempt and unrelated metadata are ignored", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(snapshot());
  tracker.accept(frame(1, "attempt-x", "start"));
  assert.equal(tracker.accept(frame(2, "attempt-y", "end", { outcome: { kind: "committed" } })), null);
  assert.deepEqual(tracker.accept(chunk(3, "attempt-x", 0, { type: "usage", tokens: 12 })), { kind: "activity" });
  assert.equal(tracker.state().phase, "thinking");
  assert.equal(tracker.state().text, "");
});

test("a reconnect that lands on a newer attempt clears the stale preview", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(snapshot());
  tracker.accept(frame(1, "attempt-old", "start"));
  tracker.accept(chunk(2, "attempt-old", 0, { type: "text-delta", text: "stale" }));
  assert.deepEqual(tracker.accept(snapshot(9, { attemptId: "attempt-new", nextIndex: 1 })),
    { kind: "start", reset: true, phase: "thinking" });
  assert.equal(tracker.state().attemptId, "attempt-new");
  assert.equal(tracker.state().text, "");
  assert.equal(tracker.accept(chunk(10, "attempt-new", 0, { type: "text-delta", text: "already seen" })), null);
  assert.deepEqual(tracker.accept(chunk(11, "attempt-new", 1, { type: "text-delta", text: "fresh" })),
    { kind: "delta", text: "fresh", phase: "answering", recovered: true });
  assert.equal(tracker.state().text, "fresh");
  // A snapshot for the same attempt keeps the preview already on screen.
  assert.equal(tracker.accept(snapshot(12, { attemptId: "attempt-new", nextIndex: 2 })), null);
  assert.equal(tracker.state().text, "fresh");
});

test("a missed start frame resets the preview before a new attempt is shown", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(frame(1, "attempt-old", "start"));
  tracker.accept(chunk(2, "attempt-old", 0, { type: "text-delta", text: "stale" }));
  // The first frame of attempt-new arrives without its start frame (reconnect gap).
  assert.deepEqual(tracker.accept(chunk(3, "attempt-new", 0, { type: "reasoning-delta", text: "thinking" })),
    { kind: "activity", reset: true });
  assert.equal(tracker.state().text, "");
  assert.equal(tracker.state().attemptId, "attempt-new");
  assert.deepEqual(tracker.accept(chunk(4, "attempt-new", 1, { type: "text-delta", text: "fresh" })),
    { kind: "delta", text: "fresh", phase: "answering", recovered: true });
  assert.equal(tracker.state().text, "fresh");
});

test("a text chunk from a new attempt carries reset on its delta", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(frame(1, "attempt-old", "start"));
  tracker.accept(chunk(2, "attempt-old", 0, { type: "text-delta", text: "stale" }));
  assert.deepEqual(tracker.accept(chunk(3, "attempt-new", 0, { type: "text-delta", text: "fresh" })),
    { kind: "delta", text: "fresh", phase: "answering", recovered: true, reset: true });
  assert.equal(tracker.state().text, "fresh");
});

test("a committed tool-call step is progress, not a finished answer", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(frame(1, "attempt-tool", "start"));
  assert.deepEqual(tracker.accept(chunk(2, "attempt-tool", 0, {
    type: "tool-call-delta", id: "call-1", name: "win_bash", argumentsDelta: "{\"command\":",
  })), { kind: "phase", phase: "tool" });
  // DSH commits the assistant tool-call message, runs the tool, then starts
  // the next model attempt in the same turn.
  assert.deepEqual(tracker.accept(frame(3, "attempt-tool", "end", {
    outcome: { kind: "committed", eventType: "assistant/message" },
  })), { kind: "phase", phase: "tool" });
  assert.equal(tracker.state().phase, "tool");
  assert.equal(tracker.state().hadTool, true);

  // The next attempt starts fresh; only its final text step settles.
  assert.deepEqual(tracker.accept(frame(4, "attempt-answer", "start")),
    { kind: "start", reset: true, phase: "thinking" });
  assert.equal(tracker.state().hadTool, false);
  assert.deepEqual(tracker.accept(chunk(5, "attempt-answer", 0, { type: "text-delta", text: "最终回答" })),
    { kind: "delta", text: "最终回答", phase: "answering", recovered: false });
  assert.deepEqual(tracker.accept(frame(6, "attempt-answer", "end", {
    outcome: { kind: "committed", eventType: "assistant/message" },
  })), { kind: "settled", outcome: "committed" });
  assert.equal(tracker.state().phase, "settling");
});

test("a tool-call block start/end also marks the step as a tool step", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(frame(1, "attempt-block", "start"));
  assert.deepEqual(tracker.accept(chunk(2, "attempt-block", 0, { type: "block-start", index: 1, blockType: "tool-call" })),
    { kind: "phase", phase: "tool" });
  assert.deepEqual(tracker.accept(chunk(3, "attempt-block", 1, { type: "text-delta", text: "先调用工具。" })),
    { kind: "delta", text: "先调用工具。", phase: "answering", recovered: false });
  assert.deepEqual(tracker.accept(chunk(4, "attempt-block", 2, { type: "block-end", index: 1, block: { type: "tool-call" } })),
    { kind: "phase", phase: "tool" });
  assert.deepEqual(tracker.accept(frame(5, "attempt-block", "end", {
    outcome: { kind: "committed", eventType: "assistant/message" },
  })), { kind: "phase", phase: "tool" });
  assert.notEqual(tracker.state().phase, "settling");
});

test("a committed failed attempt is abandoned, not shown as the answer", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(frame(1, "attempt-fail", "start"));
  tracker.accept(chunk(2, "attempt-fail", 0, { type: "text-delta", text: "半截回答" }));
  assert.deepEqual(tracker.accept(frame(3, "attempt-fail", "end", {
    outcome: { kind: "committed", eventType: "assistant/attempt" },
  })), { kind: "abandoned", phase: "thinking" });
  assert.equal(tracker.state().text, "");
  assert.equal(tracker.state().phase, "thinking");
});

test("a committed reasoning-only step does not claim the answer is ready", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(frame(1, "attempt-think", "start"));
  tracker.accept(chunk(2, "attempt-think", 0, { type: "reasoning-delta", text: "thinking" }));
  assert.equal(tracker.accept(frame(3, "attempt-think", "end", {
    outcome: { kind: "committed", eventType: "assistant/message" },
  })), null);
  assert.equal(tracker.state().phase, "thinking");
  assert.equal(tracker.state().text, "");
});

test("a recovered snapshot remembers tool chunks seen before reconnecting", () => {
  const tracker = DshStream.createTracker();
  tracker.accept(snapshot(4, {
    attemptId: "attempt-recovered-tool",
    nextIndex: 2,
    stream: [
      { type: "tool-call-chunks", index: 1, dt: [], args: ["{"], id: "call-1" },
      { type: "chunk", chunk: { type: "block-start", index: 2, blockType: "tool-call" } },
    ],
  }));
  assert.equal(tracker.state().hadTool, true);
  assert.deepEqual(tracker.accept(chunk(5, "attempt-recovered-tool", 2, { type: "text-delta", text: "继续处理" })),
    { kind: "delta", text: "继续处理", phase: "answering", recovered: true });
  assert.deepEqual(tracker.accept(frame(6, "attempt-recovered-tool", "end", {
    outcome: { kind: "committed", eventType: "assistant/message" },
  })), { kind: "phase", phase: "tool" });
});
