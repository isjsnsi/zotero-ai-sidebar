this.SidebarHealth = (() => {
  const rules = [
    [/workflow-ptc|dsh-tool-workflow/i, "DSH_WORKFLOW", "DSH 会话预设仍引用旧工作流组件。请修复 Web 的 standard 预设，重新连接后再试。"],
    [/agent-preset\/invalid|never started/i, "DSH_PRESET", "DSH 会话预设加载失败。请检查宿主升级后是否有不兼容的组件。"],
    [/401|403|无法验证本机/, "AUTH", "连接凭据失效或权限不足。请检查登录状态，复用服务时请重新粘贴最新启动链接。"],
    [/429|rate.limit/i, "RATE", "请求过于频繁，请稍后再试。"],
    [/timeout|timed out|超时/i, "TIMEOUT", "请求超时。请先检查会话里是否已有回复，避免重复发送。"],
    [/ECONNREFUSED|fetch failed|socket hang up|已退出|已断开/i, "OFFLINE", "本机助手连接已断开。请确认服务正在运行，再到设置中连接。"],
    [/标准启动链接/, "URL", "请使用本机 DSH 的标准启动链接，包含端口及 token 参数。"],
  ];
  function classify(message) {
    const text = String(message || "");
    const rule = rules.find(([re]) => re.test(text));
    if (rule) return { code: rule[1], text: rule[2] };
    return { code: "OTHER", text: text.replace(/https?:\/\/\S+|(?:Bearer\s+|sk-)[a-z0-9._-]+|(?:token|api[_-]?key|password)\s*[=:]\s*\S+/gi, "[已隐藏]").slice(0, 400) };
  }
  function localURL(input) {
    const value = input.trim();
    const m = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/\?token=[A-Za-z0-9._~%=-]+$/.exec(value);
    if (!m || +m[1] < 1 || +m[1] > 65535) throw new Error("请使用本机 DSH 的标准启动链接。");
    return value;
  }
  function retryMode(request, draft, paper) {
    if (!draft.trim()) return "empty";
    return draft.trim() === request.text && paper === request.paper ? "restored" : "changed";
  }
  let queue = Promise.resolve();
  function log(provider, stage, code) {
    if (!/^(dsh|codex|sidebar)$/.test(provider) || !/^(start|connect|reuse|send|finish|error|sync)$/.test(stage)) return;
    if (!["OK","OTHER",...rules.map(r => r[1])].includes(code)) return;
    queue = queue.then(async () => {
      const file = PathUtils.join(PathUtils.profileDir, "ai-sidebar.log");
      const old = await IOUtils.stat(file).catch(() => null);
      const line = [new Date().toISOString(), "3.8.1", provider, stage, code].join(" ") + "\n";
      await IOUtils.writeUTF8(file, line, { mode: old && old.size < 131072 ? "append" : "overwrite" });
    }).catch(() => {});
    return queue;
  }
  return { classify, localURL, retryMode, log };
})();
