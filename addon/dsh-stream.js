// Read DSH's live assistant stream without exposing its private reasoning text.
// Durable session events remain the authority; this only drives the preview.
const DshStream = (() => {
  function createTracker() {
    let revision = null;
    let attemptId = null;
    let text = "";
    let phase = "idle";
    let seen = new Set();
    let recovered = false;
    let hadTool = false;

    function freshAttempt(id) {
      attemptId = id || null;
      text = "";
      phase = "thinking";
      seen = new Set();
      recovered = false;
      hadTool = false;
    }

    function setPhase(next) {
      if (next === phase) return null;
      phase = next;
      return { kind: "phase", phase };
    }

    function isToolChunk(chunk) {
      if (!chunk || typeof chunk.type !== "string") return false;
      if (chunk.type.startsWith("tool")) return true;
      if (chunk.type === "block-start" && chunk.blockType === "tool-call") return true;
      return chunk.type === "block-end" && chunk.block?.type === "tool-call";
    }

    function streamHadTool(stream) {
      return Array.isArray(stream) && stream.some(record => record?.type === "tool-call-chunks" ||
        (record?.type === "chunk" && (record.chunk?.type === "tool-call-delta" ||
          record.chunk?.block?.type === "tool-call")));
    }

    function acceptSnapshot(value) {
      const baseline = value.assistantStream || {};
      revision = Number.isFinite(baseline.revision) ? baseline.revision : 0;
      const active = baseline.activeAttempt;
      if (!active) return null;
      const id = active.attemptId || active.id || attemptId;
      const nextIndex = Number.isInteger(active.nextIndex) ? active.nextIndex : null;
      const baselineSeen = nextIndex !== null ?
        new Set(Array.from({ length: Math.max(0, nextIndex) }, (_, i) => i)) : null;
      if (!text) {
        freshAttempt(id);
        if (baselineSeen) seen = baselineSeen;
        hadTool = streamHadTool(active.stream);
        recovered = true;
        return { kind: "recover", phase };
      }
      if (id && id !== attemptId) {
        // The reconnect landed on a different attempt while the previous
        // attempt's preview was still on screen. Tell the UI to drop it.
        freshAttempt(id);
        if (baselineSeen) seen = baselineSeen;
        hadTool = streamHadTool(active.stream);
        recovered = true;
        return { kind: "start", reset: true, phase };
      }
      // We already hold earlier deltas for this attempt. Keep them until the
      // complete durable message replaces the preview.
      if (baselineSeen) seen = baselineSeen;
      if (streamHadTool(active.stream)) hadTool = true;
      return null;
    }

    function accept(value) {
      if (!value || typeof value !== "object") return null;
      // The multiplexer wraps every stream payload in an item envelope.
      if (value.type === "item") value = value.value;
      if (!value || typeof value !== "object") return null;
      if (value.type === "snapshot") return acceptSnapshot(value);
      if (value.type === "error") {
        return { kind: "error", message: value.error?.message || value.message || "实时通道报告了错误。" };
      }
      if (value.type !== "assistant-stream" && value.type !== "assistant-stream-frame") return null;
      const frame = value.frame || value.value || value;
      if (!frame || typeof frame !== "object") return null;
      const frameRevision = Number.isFinite(frame.revision) ? frame.revision : null;
      if (frameRevision !== null && revision !== null) {
        if (frameRevision <= revision) return null;
        revision = frameRevision;
      } else if (frameRevision !== null) {
        revision = frameRevision;
      }

      if (frame.type === "start") {
        const same = frame.attemptId && frame.attemptId === attemptId;
        if (!same) freshAttempt(frame.attemptId);
        return { kind: "start", reset: !same, phase };
      }
      if (frame.type === "chunk") {
        let reset = false;
        if (!attemptId || frame.attemptId !== attemptId) {
          // The start frame was missed (for example after reconnecting).
          reset = Boolean(text) && (frame.attemptId || null) !== attemptId;
          freshAttempt(frame.attemptId);
          recovered = true;
        }
        const mark = event => reset ? { ...event, reset: true } : event;
        if (Number.isInteger(frame.index)) {
          if (seen.has(frame.index)) return null;
          seen.add(frame.index);
        }
        const chunk = frame.chunk;
        if (!chunk || typeof chunk !== "object") return null;
        if (isToolChunk(chunk)) {
          hadTool = true;
          return mark(setPhase("tool") || { kind: "activity" });
        }
        if (chunk.type === "text-delta") {
          if (typeof chunk.text !== "string" || !chunk.text) return null;
          text += chunk.text;
          phase = "answering";
          return mark({ kind: "delta", text: chunk.text, phase, recovered });
        }
        if (typeof chunk.type === "string" && chunk.type.startsWith("reasoning")) {
          // Reasoning is useful as a progress signal only. Never return its text.
          return mark(setPhase("thinking") || { kind: "activity" });
        }
        return mark({ kind: "activity" });
      }
      if (frame.type === "end") {
        if (attemptId && frame.attemptId !== attemptId) return null;
        const kind = frame.outcome?.kind;
        if (kind === "committed") {
          // A committed tool-call step is a durable intermediate message: DSH
          // executes the tools after settling it and then runs another model
          // step. It is not the end of the answer. A committed failed attempt
          // ("assistant/attempt") is also not a final answer.
          if (frame.outcome?.eventType !== "assistant/message") {
            text = "";
            phase = "thinking";
            seen = new Set();
            hadTool = false;
            return { kind: "abandoned", phase };
          }
          if (hadTool) {
            phase = "tool";
            return { kind: "phase", phase };
          }
          if (!text.trim()) {
            // Only reasoning arrived in this step; DSH will continue with
            // another attempt. Do not claim an answer is ready yet.
            return null;
          }
          phase = "settling";
          return { kind: "settled", outcome: kind };
        }
        if (kind === "abandoned") {
          text = "";
          phase = "thinking";
          seen = new Set();
          hadTool = false;
          return { kind: "abandoned", phase };
        }
      }
      return null;
    }

    function state() {
      return { text, phase, attemptId, revision, recovered, hadTool };
    }

    return { accept, state };
  }

  return { createTracker };
})();

this.DshStream = DshStream;
