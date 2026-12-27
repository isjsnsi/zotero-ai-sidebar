const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
const { setTimeout, clearTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");

function desktopCodexPaths() {
  const repository = Cc["@mozilla.org/windows-registry-key;1"].createInstance(Ci.nsIWindowsRegKey);
  const paths = [];
  try {
    repository.open(repository.ROOT_KEY_CURRENT_USER,
      "Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages",
      repository.ACCESS_READ);
    const packages = [];
    for (let index = 0; index < repository.childCount; index++) {
      const name = repository.getChildName(index);
      if (name.startsWith("OpenAI.Codex_")) packages.push(name);
    }
    packages.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const name of packages) {
      const entry = repository.openChild(name, repository.ACCESS_READ);
      try {
        if (entry.hasValue("PackageRootFolder")) {
          paths.push(PathUtils.join(entry.readStringValue("PackageRootFolder"),
            "app", "resources", "codex.exe"));
        }
      } finally {
        entry.close();
      }
    }
  } catch {
    // A standalone CLI has no Store package registration.
  } finally {
    if (repository.key) repository.close();
  }
  return paths;
}

async function findCodex(explicitPath) {
  if (explicitPath) {
    if (await IOUtils.exists(explicitPath)) return explicitPath;
    throw new Error("找不到设定的 Codex 可执行文件，请重新选择。");
  }
  try {
    return await Subprocess.pathSearch("codex.exe");
  } catch {
    for (const command of desktopCodexPaths()) {
      if (await IOUtils.exists(command)) return command;
    }
    throw new Error("没有找到 Codex CLI。请在连接设置中选择 codex.exe。");
  }
}

class JsonLineConnection {
  constructor(onEvent, onDisconnect) {
    this.onEvent = onEvent;
    this.onDisconnect = onDisconnect;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
  }

  async openProcess(command, args, cwd) {
    await IOUtils.makeDirectory(cwd, { ignoreExisting: true });
    if (this.closed) throw new Error("连接已关闭。");
    // GUI launches on Windows may have no usable inherited stderr handle.
    const process = await Subprocess.call({ command, workdir: cwd, arguments: args, stderr: "pipe" });
    if (this.closed) {
      await process.kill();
      throw new Error("连接已关闭。");
    }
    this.process = process;
    this.drainStderr();
    this.read().catch(error => this.close(error));
  }

  drainStderr() {
    // Keep the child pipe flowing without logging backend output that may contain session data.
    void (async () => {
      while (!this.closed && (await this.process.stderr.read()).byteLength) {
        // Discard command diagnostics. JSON-RPC errors are reported by receive().
      }
    })().catch(() => {});
  }

  async read() {
    let buffer = "";
    while (!this.closed) {
      const chunk = await this.process.stdout.readString();
      if (!chunk) break;
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1 && !this.closed) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) await this.receive(JSON.parse(line));
      }
    }
    if (this.closed) return;
    const { exitCode } = await this.process.wait();
    this.close(new Error(exitCode ? "本机助手已退出（退出码 " + exitCode + "），请重试连接。" :
      "连接已断开，请重试连接。"));
  }

  async receive(message) {
    if (message.method) {
      if (Object.hasOwn(message, "id")) {
        await this.answer(message);
      } else {
        this.notify(message.method, message.params ?? {});
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message || "助手请求失败。"));
    else pending.resolve(message.result);
  }

  notify(method, params) {
    this.onEvent(method, params);
  }

  answer(message) {
    return this.write({ id: message.id, error: { code: -32601, message: "Request unsupported by Zotero sidebar" } });
  }

  write(message) {
    if (this.closed || !this.process) return Promise.reject(new Error("助手尚未连接。"));
    return this.process.stdin.write(JSON.stringify(message) + "\n");
  }

  timeoutFor(method) {
    // Cheap control requests keep the default; slow disk/history work gets more
    // room so one large session does not tear down the whole connection.
    const limits = {
      connect: 45000, initialize: 60000, "account/read": 60000,
      "model/list": 60000, "models/catalog": 60000, "session/list": 60000,
      "session/events": 60000, "session/prompt": 60000,
      "workspace/create": 60000, "session/create": 60000,
      "thread/list": 60000, "thread/start": 60000, "thread/resume": 90000,
      "thread/turns/list": 90000, "turn/start": 60000,
    };
    return limits[method] ?? 30000;
  }

  request(method, params, timeout) {
    if (this.closed) return Promise.reject(new Error("连接已关闭。"));
    const id = ++this.nextId;
    const limit = timeout === undefined ? this.timeoutFor(method) : timeout;
    return new Promise((resolve, reject) => {
      const timer = limit ? setTimeout(() => {
        this.close(new Error("助手响应超时（" + method + "），请重新连接。"));
      }, limit) : null;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params }).catch(error => this.close(error));
    });
  }

  close(reason = new Error("连接已关闭。")) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason);
    }
    this.pending.clear();
    this.process?.kill().catch(() => {});
    this.onDisconnect(reason);
  }
}

class CodexConnection extends JsonLineConnection {
  async open(explicitPath) {
    const command = await findCodex(explicitPath);
    this.cwd = PathUtils.join(PathUtils.tempDir, "zotero-codex-sidebar");
    await this.openProcess(command, ["app-server", "--stdio"], this.cwd);
    await this.request("initialize", {
      clientInfo: {
        name: "zotero_codex_sidebar", title: "Zotero Codex Sidebar",
        version: (typeof aiSidebarVersion === "string" && aiSidebarVersion) || "dev",
      },
    });
    await this.write({ method: "initialized", params: {} });
    return this.request("account/read", { refreshToken: false });
  }

  async listModels() {
    const { data } = await this.request("model/list", { includeHidden: false, limit: 100 });
    return { options: data.map(model => ({ value: model.model, name: model.displayName || model.model })) };
  }

  async listThreads(cwd, cursor, allWorkspaces = false) {
    const { data, nextCursor } = await this.request("thread/list", {
      cwd: allWorkspaces ? undefined : cwd || this.cwd, archived: false, limit: 40, cursor,
      sourceKinds: ["cli", "vscode", "appServer", "exec"], currentAccountOnly: true,
    });
    return {
      entries: data.map(thread => ({
        id: thread.id, name: thread.name || thread.preview || thread.id,
        cwd: thread.cwd, updatedAt: thread.updatedAt,
      })),
      nextCursor,
    };
  }

  async startThread(cwd, model) {
    const result = await this.request("thread/start", {
      cwd: cwd || this.cwd, model: model || undefined,
      approvalPolicy: "never", sandbox: "read-only", ephemeral: false,
    });
    return { id: result.thread.id };
  }

  async loadHistory(id, before) {
    const { data, nextCursor } = await this.request("thread/turns/list", {
      threadId: id, itemsView: "full", limit: 20, sortDirection: "desc", cursor: before,
    });
    const messages = [];
    for (const turn of data.reverse()) {
      for (const item of turn.items ?? []) {
        if (item.type === "userMessage") {
          const text = item.content.filter(part => part.type === "text").map(part => part.text).join("\n");
          if (text) messages.push({ author: "你", text });
        } else if (item.type === "agentMessage" && item.text) {
          messages.push({ author: "Codex", text: item.text });
        }
      }
    }
    return { messages, previous: nextCursor || undefined };
  }

  async resumeThread(id, cwd) {
    const history = await this.loadHistory(id);
    await this.request("thread/resume", {
      threadId: id, cwd: cwd || this.cwd, excludeTurns: true,
      approvalPolicy: "never", sandbox: "read-only",
    });
    return { id, ...history };
  }

  async prompt(threadId, text, model) {
    const result = await this.request("turn/start", {
      threadId, model: model || undefined, input: [{ type: "text", text }],
    });
    return result.turn.id;
  }

  interrupt(threadId, turnId) {
    return this.request("turn/interrupt", { threadId, turnId });
  }

  closeThread(threadId) {
    return this.request("thread/unsubscribe", { threadId });
  }
}

this.CodexConnection = CodexConnection;
this.JsonLineConnection = JsonLineConnection;
this.Subprocess = Subprocess;
