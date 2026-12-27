const dshSubprocess = this.Subprocess;

const { setTimeout: setDshTimer, clearTimeout: clearDshTimer } =
  ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");

async function dshCommand(explicitPath) {
  const appData = Services.env.get("APPDATA");
  let npmRoot = appData ? PathUtils.join(appData, "npm") : null;
  let entry;
  if (explicitPath && PathUtils.filename(explicitPath).toLowerCase() === "dsh.cmd") {
    npmRoot = PathUtils.parent(explicitPath);
  } else if (explicitPath) {
    entry = explicitPath;
  }
  if (npmRoot && !entry) {
    entry = PathUtils.join(npmRoot, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  }
  if (!entry || !(await IOUtils.exists(entry))) {
    throw new Error("没有找到 DeepSeek Harness。请在设置中选择 dsh.cmd 或 DSH 的 bin.js。");
  }

  if (npmRoot) {
    for (const node of [PathUtils.join(npmRoot, "node.exe"), PathUtils.join(npmRoot, "dsh-node24", "node.exe")]) {
      if (await IOUtils.exists(node)) return { node, entry };
    }
  }
  try {
    return { node: await dshSubprocess.pathSearch("node.exe"), entry };
  } catch {
    throw new Error("找不到运行 DSH 所需的 Node.js。");
  }
}

class DshWeb {
  clients = new Set();

  releaseUnused(url) {
    if (this.clients.size || this.nativeOpened || !this.process) return;
    if (this.ownedURL && this.ownedURL.split("?")[0] !== url.split("?")[0]) this.close();
  }

  async open(explicitPath, cwd) {
    if (!this.opening) {
      this.opening = this.start(explicitPath, cwd).catch(error => {
        this.close();
        throw error;
      });
    }
    this.ownedURL = await this.opening;
    return this.ownedURL;
  }

  async start(explicitPath, cwd) {
    const { node, entry } = await dshCommand(explicitPath);
    if (this.destroyed) throw new Error("DSH 界面启动已取消。");
    const process = await dshSubprocess.call({
      command: node, workdir: cwd || PathUtils.tempDir, stderr: "pipe",
      arguments: [entry, "--profile", "web", "--host", "127.0.0.1", "--port", "0", "--no-open"],
    });
    if (this.destroyed) {
      await process.kill();
      throw new Error("DSH 界面启动已取消。");
    }
    this.process = process;
    this.nativeOpened = false;
    void process.wait().then(() => {
      if (this.process === process) {
        this.process = null;
        this.opening = null;
      }
    });
    const readURL = async (stream, accept) => {
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const bytes = await stream.read();
        if (!bytes.byteLength) return;
        buffer += decoder.decode(bytes, { stream: true });
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).replace(/\x1b\[[0-9;]*m/g, "");
          buffer = buffer.slice(newline + 1);
          const match = /^dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/\S*)\s*$/i.exec(line.trim());
          if (match) accept(match[1]);
        }
        buffer = buffer.slice(-8192);
      }
    };
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setDshTimer(() => reject(new Error("DSH 原生界面启动超时。")), 30000);
        void readURL(process.stdout, resolve).catch(() => {});
        void readURL(process.stderr, resolve).catch(() => {});
        void process.wait().then(() => reject(new Error("DSH 原生界面启动失败。")));
      });
    } finally {
      clearDshTimer(timer);
    }
  }

  close() {
    const process = this.process;
    this.process = null;
    this.opening = null;
    process?.kill().catch(() => {});
  }

  destroy() {
    this.destroyed = true;
    this.close();
  }
}

this.dshCommand = dshCommand;
this.DshWeb = DshWeb;

