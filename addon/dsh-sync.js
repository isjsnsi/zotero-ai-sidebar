// Runs in the bundled DSH Node runtime. The API credential stays in this
// process and is sent only to the local Web server that issued it.
async function runDshWebClient() {
  const { createInterface } = await import("node:readline");
  const { randomUUID } = await import("node:crypto");
  const { createRequire } = await import("node:module");
  const allowed = new Set([
    "session/list", "session/create", "session/events", "session/state",
    "session/prompt", "session/cancel", "session/selectModel", "session/projections",
    "workspace/create", "models/catalog", "session/updateQueue",
  ]);
  let origin;
  let cookie;
  let entry;
  let WebSocket;
  let socket = null;
  let streamId = null;
  let generation = 0;

  function notify(method, params) {
    process.stdout.write(JSON.stringify({ method, params }) + "\n");
  }

  function unfollow() {
    generation++;
    const old = socket;
    socket = null;
    streamId = null;
    if (old) {
      old.removeAllListeners();
      old.on("error", () => {});
      try { old.terminate(); } catch {}
    }
    return {};
  }

  function follow(sessionId) {
    unfollow();
    if (!origin || !cookie || !entry || typeof sessionId !== "string" || !sessionId) {
      throw new Error("DSH 实时通道尚未准备好。");
    }
    WebSocket ||= createRequire(entry)("ws");
    const mine = ++generation;
    const id = randomUUID();
    streamId = id;
    const ws = new WebSocket(origin.replace(/^http/, "ws") + "/api/remote.mux", {
      headers: { Cookie: cookie, Origin: origin },
      handshakeTimeout: 12000,
    });
    socket = ws;
    let settled = false;
    const finish = (state, detail = {}) => {
      if (settled || mine !== generation || socket !== ws) return;
      settled = true;
      socket = null;
      notify("dsh/streamTransport", { sessionId, streamId: id, state, ...detail });
    };
    ws.on("open", () => {
      if (mine !== generation || socket !== ws) return;
      ws.send(JSON.stringify({
        type: "open", streamId: id, endpoint: "session/follow",
        payload: { args: { request: {
          address: { kind: "session", sessionId }, activate: true, assistantStream: true, maxMessages: 1,
        } } },
      }));
      notify("dsh/streamTransport", { sessionId, streamId: id, state: "connected" });
    });
    ws.on("message", data => {
      if (mine !== generation || socket !== ws) return;
      let message;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (message.streamId && message.streamId !== id) return;
      notify("dsh/mux", { sessionId, streamId: id, value: message });
    });
    ws.on("unexpected-response", (_request, response) => {
      response.resume();
      finish("error", { message: "DSH 实时通道返回 HTTP " + response.statusCode + "。" });
      try { ws.terminate(); } catch {}
    });
    ws.on("error", error => finish("error", { message: error.message || "DSH 实时通道连接失败。" }));
    ws.on("close", code => {
      if (settled) return;
      finish("closed", { code });
    });
    return { streamId: id };
  }

  async function dispatch(message) {
    if (message.method === "connect") {
      const launch = new URL(message.params.url);
      const token = launch.searchParams.get("token");
      if (launch.protocol !== "http:" || launch.hostname !== "127.0.0.1" ||
          !launch.port || launch.username || launch.password || !token) {
        throw new Error("DSH 返回的本机连接地址无效。");
      }
      const target = new URL("/connect", launch.origin);
      target.searchParams.set("token", token);
      target.searchParams.set("interactions", "none");
      const response = await fetch(target, { redirect: "manual", signal: AbortSignal.timeout(15000) });
      const credential = response.headers.getSetCookie().find(value => /^dsh-auth-[\w-]+=/.test(value));
      await response.body?.cancel();
      if (response.status !== 302 || !credential) throw new Error("无法验证本机 DSH Web 会话。");
      origin = launch.origin;
      cookie = credential.split(";", 1)[0];
      entry = message.params.entry;
      WebSocket = null;
      return {};
    }
    if (message.method === "follow") return follow(message.params.sessionId);
    if (message.method === "unfollow") return unfollow();
    if (!origin || !cookie || !allowed.has(message.method)) throw new Error("DSH 同步请求无效。");
    const rpcId = randomUUID();
    const endpoint = message.method;
    const response = await fetch(origin + "/api/" + endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(22000),
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: origin },
      body: JSON.stringify({ type: "client-request", rpcId, method: endpoint, payload: { args: message.params } }),
    });
    if (!response.ok) throw new Error("DSH Web 返回 HTTP " + response.status + "。");
    const result = await response.json();
    if (result.type !== "server-response" || result.rpcId !== rpcId) {
      throw new Error("DSH Web 响应无效。");
    }
    if (!result.result.ok) throw new Error(result.result.error?.message || "DSH Web 请求失败。");
    return result.result.value ?? {};
  }

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", line => {
    const message = JSON.parse(line);
    void dispatch(message).then(
      result => process.stdout.write(JSON.stringify({ id: message.id, result }) + "\n"),
      error => process.stdout.write(JSON.stringify({ id: message.id, error: { message: error.message } }) + "\n"),
    );
  });
}

const webClientProgram = `(${runDshWebClient.toString()})().catch(() => { process.exitCode = 1; });`;
const resolveCommand = this.dshCommand;
const syncHealth = this.SidebarHealth, syncPaper = this.PaperContext, syncStream = this.DshStream;
const { setTimeout: syncTimer, clearTimeout: clearSyncTimer } =
  ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");

function messageFromDshRecord(record) {
  const event = record.event;
  if (event?.surfaceOp !== "append") return null;
  const user = event.type === "user/message" && event.data?.source?.kind === "user";
  const assistant = event.type === "assistant/message";
  if (!user && !assistant) return null;
  const content = user ? event.data.content : event.data.message?.content;
  const text = (content ?? []).flatMap(block => {
    if (block.type === "text") return [block.text];
    if (block.type === "image") return ["[图片]"];
    if (block.type === "file") return ["[附件]"];
    return [];
  }).join("\n");
  return text.trim() ? {
    author: user ? "你" : "DSH", text, seq: event.seq,
    rpcId: user ? event.data.source?.rpcId : undefined,
    toolCalls: assistant && (content ?? []).some(block => block?.type === "tool-call"),
  } : null;
}

class DshSync extends this.JsonLineConnection {
  constructor(onEvent, onDisconnect, web) {
    super(onEvent, onDisconnect);
    this.web = web;
    this.cwd = PathUtils.join(PathUtils.tempDir, "zotero-dsh-sidebar");
    this.catalog = null;
  }

  async open(path, external = "") {
    const { node, entry } = await resolveCommand(path);
    this.nativeURL = external ? syncHealth.localURL(external) : await this.web.open(path);
    if (this.closed) throw new Error("连接已关闭。");
    if (!external) this.web.clients.add(this);
    if (!external) void this.web.process.wait().then(() => {
      if (!this.closed) this.close(new Error("DSH Web 已退出，请重新连接并打开原会话。"));
    });
    await this.openProcess(node, ["--input-type=module", "--eval", webClientProgram], this.cwd);
    await this.request("connect", { url: this.nativeURL, entry });
    if (external) this.web.releaseUnused(this.nativeURL);
    return { requiresOpenaiAuth: false };
  }

  notify(method, params) {
    const watch = this.watchState;
    if (method === "dsh/mux") {
      if (this.closed || !watch?.stream || params.sessionId !== watch.id) return;
      if (watch.streamId && params.streamId && params.streamId !== watch.streamId) return;
      const event = watch.stream.accept(params.value);
      if (event) {
        this.onEvent("dsh/stream", { threadId: watch.id, ...event });
        if (event.kind === "settled" || event.kind === "start") {
          clearSyncTimer(watch.timer);
          void this.refresh(watch);
        }
      }
      return;
    }
    if (method === "dsh/streamTransport") {
      if (this.closed || !watch || !watch.stream || params.sessionId !== watch.id) return;
      if (watch.streamId && params.streamId && params.streamId !== watch.streamId) return;
      if (params.state === "connected") {
        watch.streamFailures = 0;
        watch.streamConnected = true;
        this.onEvent("dsh/streamState", { threadId: watch.id, state: "connected", attempts: 0 });
      } else {
        watch.streamConnected = false;
        watch.streamFailures = (watch.streamFailures || 0) + 1;
        this.onEvent("dsh/streamState", {
          threadId: watch.id, state: "reconnecting", attempts: watch.streamFailures,
          message: params.message || (params.code ? "实时通道已关闭（" + params.code + "）。" : "实时通道已断开。"),
        });
        clearSyncTimer(watch.streamTimer);
        const delay = Math.min(10000, 1000 * 2 ** Math.min(watch.streamFailures - 1, 4));
        watch.streamTimer = syncTimer(() => {
          watch.streamTimer = null;
          this.followStream(watch);
        }, delay);
      }
      return;
    }
    super.notify(method, params);
  }

  followStream(watch) {
    if (this.closed || this.watchState !== watch) return;
    clearSyncTimer(watch.streamTimer);
    watch.streamTimer = null;
    watch.streamId = null;
    this.request("follow", { sessionId: watch.id }).then(result => {
      if (this.watchState !== watch || this.closed) return;
      watch.streamId = result.streamId;
    }).catch(error => {
      if (this.watchState !== watch || this.closed) return;
      watch.streamFailures = (watch.streamFailures || 0) + 1;
      this.onEvent("dsh/streamState", {
        threadId: watch.id, state: "reconnecting", attempts: watch.streamFailures, message: error.message,
      });
      const delay = Math.min(10000, 1000 * 2 ** Math.min(watch.streamFailures - 1, 4));
      watch.streamTimer = syncTimer(() => {
        watch.streamTimer = null;
        this.followStream(watch);
      }, delay);
    });
  }

  unfollowStream(watch) {
    if (!watch) return;
    clearSyncTimer(watch.streamTimer);
    watch.streamTimer = null;
    watch.streamId = null;
    watch.stream = null;
    if (!this.closed) void this.request("unfollow", {}).catch(() => {});
  }

  api(endpoint, request) {
    return this.request(endpoint, request === undefined ? {} :
      endpoint === "session/list" ? { _request: request } : { request });
  }

  async listThreads(cwd, offset, allWorkspaces = false) {
    const { items } = await this.api("session/list", {});
    const folder = (cwd || this.cwd).toLowerCase();
    const titled = items.map(item => ({
      item,
      title: syncPaper.displayTitle(item.projections?.values?.title),
    }));
    const sessions = titled.filter(({ item, title }) => (!item.blank || item.running || title) &&
      (allWorkspaces || item.cwd?.toLowerCase() === folder));
    const start = Number(offset) || 0;
    return {
      entries: sessions.slice(start, start + 40).map(({ item, title }) => ({
        id: item.sessionId,
        name: title || "未命名会话",
        unnamed: !title,
        cwd: item.cwd,
        updatedAt: item.updatedAt,
      })),
      nextCursor: start + 40 < sessions.length ? String(start + 40) : undefined,
    };
  }

  async models(id) {
    this.catalog ||= await this.api("models/catalog");
    const valueFor = selection => JSON.stringify([selection.provider, selection.model]);
    const snapshot = await this.api("session/projections", { sessionId: id });
    const selection = snapshot?.values?.modelSelection;
    const selected = selection?.next ?? selection?.lastUsed ?? this.catalog.default;
    const options = this.catalog.groups.flatMap(group => group.models.map(model => ({
      value: valueFor({ provider: group.id, model: model.id }), name: model.name,
    })));
    return { options, value: selected?.provider ? valueFor(selected) : "" };
  }

  async startThread(cwd) {
    const { workspace } = await this.api("workspace/create", { path: cwd || this.cwd });
    const { sessionId } = await this.api("session/create", { workspaceId: workspace.workspaceId });
    return { id: sessionId, models: await this.models(sessionId).catch(() => null), cursor: -1 };
  }

  async resumeThread(id) {
    const [history, models] = await Promise.all([this.loadHistory(id), this.models(id).catch(() => null)]);
    return { id, models, ...history };
  }

  page(id, before, through) {
    return this.api("session/events", {
      address: { kind: "session", sessionId: id }, maxMessages: 60,
      beforeSeq: before, throughSeq: through,
    });
  }

  async loadHistory(id, before) {
    const page = await this.page(id, before);
    return {
      messages: page.records.map(messageFromDshRecord).filter(Boolean),
      previous: page.hasMore ? page.records[0]?.event?.seq : undefined,
      cursor: page.cursor,
    };
  }

  async setModel(id, value) {
    const [provider, model] = JSON.parse(value);
    await this.api("session/selectModel", { sessionId: id, provider, model });
    return this.models(id);
  }

  watch(id, cursor) {
    const previous = this.watchState;
    if (previous) {
      clearSyncTimer(previous.timer);
      this.unfollowStream(previous);
    }
    const watch = {
      id, cursor, visible: true, stream: syncStream.createTracker(),
      streamFailures: 0, streamConnected: false, streamId: null, streamTimer: null,
      syncFailures: 0,
    };
    this.watchState = watch;
    this.followStream(watch);
    void this.refresh(watch);
  }

  setVisible(visible) {
    const watch = this.watchState;
    if (!watch) return;
    watch.visible = visible;
    if (!visible && !watch.pending) clearSyncTimer(watch.timer);
    if (visible) {
      clearSyncTimer(watch.timer);
      void this.refresh(watch);
    }
  }

  async refresh(watch) {
    if (this.closed || this.watchState !== watch) return;
    if (watch.refreshing) { watch.again = true; return; }
    if (!watch.visible && !watch.pending) return;
    watch.refreshing = true;
    const pending = watch.pending?.accepted ? watch.pending : null;
    let failed = false;
    let running = false;
    try {
      const state = await this.api("session/state", { sessionId: watch.id });
      if (this.watchState !== watch || (!watch.visible && !watch.pending)) return;
      running = Boolean(state.running);
      if (state.cursor > watch.cursor) {
        const through = state.cursor;
        let before;
        const newer = [];
        do {
          const page = await this.page(watch.id, before, through);
          if (this.watchState !== watch || (!watch.visible && !watch.pending)) return;
          newer.unshift(...page.records.filter(record => record.event?.seq > watch.cursor));
          const first = page.records[0]?.event?.seq;
          if (before !== undefined && first >= before) throw new Error("DSH 历史分页异常。");
          before = page.hasMore && first > watch.cursor ? first : undefined;
        } while (before !== undefined);
        // Check visibility after each await, before advancing the cursor. A parked
        // provider must deliver the same rows when it becomes visible again.
        const metadataChanged = newer.some(record =>
          ["model/selection", "session/title"].includes(record.event.type));
        const snapshot = metadataChanged ?
          await this.api("session/projections", { sessionId: watch.id }).catch(() => null) : null;
        if (this.watchState !== watch || (!watch.visible && !watch.pending)) return;
        watch.cursor = through;
        const messages = newer.map(messageFromDshRecord).filter(Boolean);
        if (messages.length) this.onEvent("dsh/messages", { threadId: watch.id, messages });
        for (const { event } of newer) {
          if (!watch.pending) break;
          if (event.type === "user/message" && event.data.source?.rpcId === watch.pending.id) {
            watch.pending.admitted = true;
          }
          if (watch.pending.admitted && event.type === "turn/end" && !watch.pending.end) {
            watch.pending.end = event.data.reason?.kind || "completed";
            watch.pending.endReason = event.data.reason || { kind: watch.pending.end };
          }
        }
        if (snapshot) this.onEvent("dsh/metadata", { threadId: watch.id,
          title: snapshot.values.title, modelSelection: snapshot.values.modelSelection });
      }
      if (watch.syncFailures) {
        watch.syncFailures = 0;
        this.onEvent("dsh/syncRecovered", { threadId: watch.id });
      }
      const pendingInput = !!state.pendingInput?.length;
      this.onEvent("dsh/state", { threadId: watch.id, running: state.running, pendingInput });
      if (pending && pending === watch.pending && (pending.end || (!state.running &&
          !state.queue?.some(item => item.rpcId === pending.id)))) {
        watch.pending = null;
        this.onEvent("turn/completed", { threadId: watch.id, turn: {
          status: pending.stopped ? "interrupted" : pending.end || (pending.admitted ? "completed" : "failed"),
          id: pending.id, reason: pending.stopped ? { kind: "interrupted" } : pending.endReason,
          error: pending.endReason?.kind === "error" ? pending.endReason.error : undefined,
        } });
      }
    } catch (error) {
      failed = true;
      watch.syncFailures = (watch.syncFailures || 0) + 1;
      if (this.watchState === watch && !this.closed) {
        this.onEvent("dsh/syncError", {
          threadId: watch.id, attempts: watch.syncFailures, message: error?.message || "同步请求失败。",
        });
      }
    } finally {
      watch.refreshing = false;
      if (this.watchState === watch && !this.closed && (watch.visible || watch.pending)) {
        // While idle, the live follow stream wakes us on new activity, so poll
        // slowly; an active turn or a pending reply still refreshes quickly.
        const delay = watch.again ? 0 : watch.pending ? 900 : failed
          ? Math.min(8000, 1000 * 2 ** (watch.syncFailures - 1)) : running ? 2000 : 8000;
        watch.timer = syncTimer(() => { void this.refresh(watch); }, delay);
        watch.again = false;
      }
    }
  }

  async prompt(threadId, text, _model, requestId) {
    const watch = this.watchState;
    if (watch?.id !== threadId) throw new Error("请先打开要同步的 DSH 会话。");
    const id = requestId || Services.uuid.generateUUID().toString().slice(1, -1);
    watch.pending = { id };
    try {
      await this.api("session/prompt", { sessionId: threadId, requestId: id, mode: "queue",
        content: [{ type: "text", text }] });
      watch.pending.accepted = true;
    } catch (error) {
      watch.pending = null;
      throw error;
    }
    this.onEvent("turn/started", { threadId, turn: { id } });
    clearSyncTimer(watch.timer);
    void this.refresh(watch);
    return id;
  }

  async interrupt(threadId) {
    const watch = this.watchState;
    const pending = watch?.pending;
    if (!pending || watch.id !== threadId) return;
    const state = await this.api("session/state", { sessionId: threadId });
    if (watch.pending !== pending || pending.end) return;
    const item = state.queue?.find(item => item.rpcId === pending.id);
    if (item) {
      await this.api("session/updateQueue", { sessionId: threadId, itemId: item.id, action: { kind: "remove" } });
      watch.pending = null;
      this.onEvent("turn/completed", { threadId, turn: { status: "interrupted" } });
    } else if (pending.admitted && state.running && state.cursor === watch.cursor) {
      await this.api("session/cancel", { sessionId: threadId });
      pending.stopped = true;
    } else {
      void this.refresh(watch);
      throw new Error("会话状态已变化，请稍后再试。");
    }
    clearSyncTimer(watch.timer);
    void this.refresh(watch);
  }

  async closeThread() {
    const watch = this.watchState;
    clearSyncTimer(watch?.timer);
    this.watchState = null;
    this.unfollowStream(watch);
  }

  close(reason) {
    this.web.clients.delete(this);
    void this.closeThread();
    super.close(reason);
  }
}

this.DshSync = DshSync;
