this.SidebarHealth = (() => {
  const rules = [
    [/workflow-ptc|dsh-tool-workflow/i, "DSH_WORKFLOW", "DSH 会话预设仍引用旧工作流组件。请修复 Web 的 standard 预设，重新连接后再试。"],
    [/agent-preset\/invalid|never started/i, "DSH_PRESET", "DSH 会话预设加载失败。请检查宿主升级后是否有不兼容的组件。"],
    [/401|403|无法验证本机|unauthorized|invalid[ _-]?token/i, "AUTH", "连接凭据失效或权限不足。请检查登录状态，复用服务时请重新粘贴最新启动链接。"],
    [/429|rate.limit/i, "RATE", "请求过于频繁，请稍后再试。"],
    [/thread not loaded|session not found|thread not found|会话不存在|找不到这个会话/i, "SESSION", "找不到这个会话，可能已被删除或尚未加载。请返回会话列表重新选择。"],
    [/method not found|unknown method|invalid params|not supported|unsupported/i, "UNSUPPORTED", "当前助手不支持这个操作，可能是插件与本机助手版本不一致。请更新后重试。"],
    [/context length|too many tokens|maximum context|prompt is too long/i, "LIMIT", "这次请求超出了模型上下文长度。请缩短提问或新建会话后重试。"],
    [/ENOSPC|no space left/i, "DISK", "磁盘空间不足，无法写入文件。请清理空间后重试。"],
    [/EACCES|EPERM|permission denied|access is denied/i, "PERMISSION", "没有权限访问所需的文件或服务。请检查权限，或在设置中重新选择可访问的路径。"],
    [/ENOENT|no such file/i, "MISSING", "找不到需要的本机程序或文件。请在设置中重新选择 DSH 或 Codex 的路径，再连接。"],
    [/timeout|timed out|ETIMEDOUT|超时/i, "TIMEOUT", "请求超时。请先检查会话里是否已有回复，避免重复发送。"],
    [/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|network error|已退出|已断开/i, "OFFLINE", "本机助手连接已断开。请确认服务正在运行，再到设置中连接。"],
    [/标准启动链接/, "URL", "请使用本机 DSH 的标准启动链接，包含端口及 token 参数。"],
  ];
  function sanitize(text) {
    return text.replace(/https?:\/\/\S+|(?:Bearer\s+|sk-)[a-z0-9._-]+|(?:token|api[_-]?key|password)\s*[=:]\s*\S+/gi, "[已隐藏]").slice(0, 400);
  }
  function classify(message) {
    const text = String(message || "");
    const rule = rules.find(([re]) => re.test(text));
    if (rule) return { code: rule[1], text: rule[2] };
    // Keep our own Chinese guidance, but never show an unknown raw English
    // backend exception to the user; give Chinese advice instead.
    if (/[\u3400-\u9fff]/.test(text)) return { code: "OTHER", text: sanitize(text) };
    return { code: "OTHER", text: "操作没有成功。请检查连接状态后重试；如果问题持续，请在设置里重新连接，或查看诊断日志 ai-sidebar.log。" };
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
      const version = (typeof aiSidebarVersion === "string" && aiSidebarVersion) || "dev";
      const line = [new Date().toISOString(), version, provider, stage, code].join(" ") + "\n";
      await IOUtils.writeUTF8(file, line, { mode: old && old.size < 131072 ? "append" : "overwrite" });
    }).catch(() => {});
    return queue;
  }
  return { classify, localURL, retryMode, log };
})();
