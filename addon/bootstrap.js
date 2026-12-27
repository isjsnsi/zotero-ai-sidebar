const HTML = "http://www.w3.org/1999/xhtml";
const PREF = "extensions.zotero.ai-sidebar.";
const sidebars = new Map();
let runtime;
let web;
let paperObserverSequence = 0;
let addonVersion = "";

function startup({ id, rootURI, version }) {
  addonVersion = version || "";
  Zotero.Reader.registerEventListener("renderTextSelectionPopup", renderSelectionAction, id);
  Zotero.Reader.registerEventListener("createViewContextMenu", addSelectionMenuItem, id);
  Zotero.Reader.registerEventListener("renderSidebarAnnotationHeader", renderAnnotationNoteHeader, id);
  Zotero.Reader.registerEventListener("createAnnotationContextMenu", addAnnotationNoteMenuItem, id);
  for (const window of Zotero.getMainWindows()) {
    mountSidebar(window, rootURI);
  }
}

function onMainWindowLoad({ window, rootURI }) {
  mountSidebar(window, rootURI);
}

function onMainWindowUnload({ window }) {
  sidebars.get(window)?.destroy();
  sidebars.delete(window);
}

function shutdown() {
  Zotero.Reader.unregisterEventListener("renderTextSelectionPopup", renderSelectionAction);
  Zotero.Reader.unregisterEventListener("createViewContextMenu", addSelectionMenuItem);
  Zotero.Reader.unregisterEventListener("renderSidebarAnnotationHeader", renderAnnotationNoteHeader);
  Zotero.Reader.unregisterEventListener("createAnnotationContextMenu", addAnnotationNoteMenuItem);
  for (const sidebar of sidebars.values()) sidebar.destroy();
  sidebars.clear();
  web?.destroy();
  web = null;
  runtime = null;
}

function sidebarForReader(reader) {
  if (reader.type !== "pdf") return null;
  const owner = sidebars.has(reader._window) ? reader._window : Zotero.getMainWindow();
  const sidebar = sidebars.get(owner);
  if (!sidebar) return null;
  return {
    label: "发送到 " + sidebar.providerName(),
    codex: sidebar.providerName() === "Codex" ? text => {
      const paper = runtime.PaperContext.paperFromReader(reader);
      sidebar.openCodexDraft(runtime.PaperContext.buildPrompt(text, paper));
    } : null,
    send(text) {
      if (owner !== reader._window) owner.focus();
      const paper = runtime.PaperContext.paperFromReader(reader);
      void sidebar.sendSelection(text, paper, reader);
    },
  };
}

function codexNewURL(workspace, draft) {
  const query = [];
  if (workspace) query.push("path=" + encodeURIComponent(workspace));
  if (draft) query.push("prompt=" + encodeURIComponent(draft));
  const url = "codex://threads/new" + (query.length ? "?" + query.join("&") : "");
  if (url.length > 8000) throw new Error("选段太长，无法通过桌面端链接带入。请使用侧栏发送。");
  return url;
}

function renderSelectionAction({ reader, doc, params, append }) {
  const sidebar = sidebarForReader(reader);
  if (!sidebar) return;
  const annotation = params.annotation;
  let text = annotation?.text?.trim();
  if (!text) return;
  const ranges = reader._internalReader?._lastView?._selectionRanges;
  // Zotero's popup annotation covers at most two pages. Match its first page before extending it.
  if (ranges?.length > 2 && ranges[0].position === annotation.position) {
    text = ranges.map(range => range.text).join("\n").trim();
  }
  const action = doc.createElement("button");
  action.id = "zotero-ai-sidebar-send-selection";
  action.type = "button";
  action.className = "toolbar-button wide-button";
  action.setAttribute("data-tabstop", "1");
  action.textContent = sidebar.label;
  action.addEventListener("click", () => sidebar.send(text));
  append(action);
}

function addSelectionMenuItem({ reader, append }) {
  const sidebar = sidebarForReader(reader);
  if (!sidebar) return;
  // The context-menu event has a pointer position, while the active PDF view holds its copy ranges.
  const ranges = reader._internalReader?._lastView?._selectionRanges;
  const text = ranges?.filter(range => !range.collapsed).map(range => range.text).join("\n").trim();
  if (!text) return;
  append({ label: sidebar.label, onCommand: () => sidebar.send(text) });
  if (sidebar.codex) append({ label: "把选段带入 Codex 桌面端", onCommand: () => sidebar.codex(text) });
}

const annotationNoteLinks = new Map();
const preloadedNoteAttachments = new Set();

function linkCacheKey(libraryID, annotationKey) {
  return libraryID + "/" + annotationKey;
}

function cachedAnnotationItem(attachment, annotationKey) {
  try {
    const annotation = Zotero.Items.getByLibraryAndKey(attachment.libraryID, annotationKey);
    if (annotation?.isAnnotation?.()) return annotation;
  } catch {
    // The annotation item is lazily loaded from the database.
  }
  try {
    return attachment.getAnnotations(true).find(item => item.key === annotationKey) || null;
  } catch {
    return null;
  }
}

function linkedNoteKeys(attachmentID, annotationKey) {
  try {
    const attachment = Zotero.Items.get(attachmentID);
    if (!attachment || !annotationKey) return null;
    const key = linkCacheKey(attachment.libraryID, annotationKey);
    const cached = annotationNoteLinks.get(key);
    if (cached?.length) return cached;
    const annotation = cachedAnnotationItem(attachment, annotationKey);
    if (!annotation?.isAnnotation?.()) return null;
    const keys = annotation.relatedItems;
    if (Array.isArray(keys) && keys.length) {
      annotationNoteLinks.set(key, keys);
      return keys;
    }
    return null;
  } catch {
    return null;
  }
}

async function relatedNoteKeys(annotation) {
  try {
    return annotation.relatedItems || [];
  } catch {
    await annotation.loadDataType("relations");
    return annotation.relatedItems || [];
  }
}

async function preloadAnnotationNoteLinks(attachmentID) {
  if (!attachmentID || preloadedNoteAttachments.has(attachmentID)) return;
  preloadedNoteAttachments.add(attachmentID);
  try {
    const attachment = Zotero.Items.get(attachmentID);
    if (!attachment?.isAttachment?.()) return;
    let annotations = [];
    try {
      annotations = attachment.getAnnotations(true);
    } catch {
      await attachment.loadDataType("childItems");
      annotations = attachment.getAnnotations(true);
    }
    for (const annotation of annotations) {
      if (!annotation?.isAnnotation?.()) continue;
      try {
        const keys = await relatedNoteKeys(annotation);
        if (keys.length) annotationNoteLinks.set(linkCacheKey(attachment.libraryID, annotation.key), keys);
      } catch {
        // Ignore single unreadable annotations.
      }
    }
  } catch {
    preloadedNoteAttachments.delete(attachmentID);
  }
}

async function linkedNoteFor(attachment, annotationKey) {
  let annotation = cachedAnnotationItem(attachment, annotationKey);
  if (!annotation) {
    const id = Zotero.Items.getIDFromLibraryAndKey(attachment.libraryID, annotationKey);
    if (id) annotation = await Zotero.Items.getAsync(id);
  }
  if (!annotation?.isAnnotation?.()) return null;
  for (const key of await relatedNoteKeys(annotation)) {
    const id = Zotero.Items.getIDFromLibraryAndKey(attachment.libraryID, key);
    if (!id) continue;
    const note = await Zotero.Items.getAsync(id);
    if (note?.isNote?.() && !note.deleted) return note;
  }
  return null;
}

async function openAnnotationNote(reader, annotationKey) {
  try {
    const attachment = Zotero.Items.get(reader?.itemID);
    if (!attachment) return;
    const note = await linkedNoteFor(attachment, annotationKey);
    if (note) await Zotero.Notes.open(note.id);
  } catch (error) {
    Zotero.logError?.(error);
  }
}

function renderAnnotationNoteHeader({ reader, doc, params, append }) {
  hookAnnotationNotePopup(reader);
  const annotation = params?.annotation;
  if (!annotation?.id || !linkedNoteKeys(reader?.itemID, annotation.id)) return;
  const action = doc.createElement("button");
  action.type = "button";
  action.textContent = "打开条目笔记";
  action.addEventListener("click", event => {
    event.stopPropagation();
    void openAnnotationNote(reader, annotation.id);
  });
  append(action);
}

function addAnnotationNoteMenuItem({ reader, params, append }) {
  const id = (params?.ids || []).find(item => linkedNoteKeys(reader?.itemID, item));
  if (!id) return;
  append({ label: "打开条目笔记", onCommand: () => { void openAnnotationNote(reader, id); } });
}

const hookedNotePopups = new WeakSet();

function hookAnnotationNotePopup(reader) {
  void preloadAnnotationNoteLinks(reader?.itemID);
  try {
    const view = reader?._internalReader?._lastView;
    const options = view?._options;
    if (!options || typeof options.onSetAnnotationPopup !== "function" || hookedNotePopups.has(options)) return;
    const original = options.onSetAnnotationPopup;
    options.onSetAnnotationPopup = popup => {
      const annotation = popup?.annotation;
      if (annotation?.type === "note" && annotation.id && linkedNoteKeys(reader.itemID, annotation.id)) {
        void openAnnotationNote(reader, annotation.id);
        return;
      }
      return original.call(options, popup);
    };
    hookedNotePopups.add(options);
  } catch {
    // The sidebar and context-menu entry points remain available if the view is not hookable.
  }
}

function mountSidebar(window, rootURI) {
  if (sidebars.has(window)) return;
  const doc = window.document;
  const toolbar = doc.getElementById("zotero-tabs-toolbar");
  const appContent = doc.getElementById("appcontent");
  if (!toolbar || !appContent) return;

  if (!runtime) {
    const scope = { Cc, Ci, ChromeUtils, Services, IOUtils, PathUtils, TextDecoder: window.TextDecoder };
    scope.aiSidebarVersion = addonVersion;
    Services.scriptloader.loadSubScript(rootURI + "health.js", scope, "UTF-8");
    scope.SidebarHealth.log("sidebar", "start", "OK");
    Services.scriptloader.loadSubScript(rootURI + "paper-context.js", scope, "UTF-8");
    Services.scriptloader.loadSubScript(rootURI + "codex.js", scope, "UTF-8");
    Services.scriptloader.loadSubScript(rootURI + "dsh.js", scope, "UTF-8");
    Services.scriptloader.loadSubScript(rootURI + "dsh-stream.js", scope, "UTF-8");
    Services.scriptloader.loadSubScript(rootURI + "dsh-sync.js", scope, "UTF-8");
    Services.scriptloader.loadSubScript(rootURI + "vendor/markdown.js", scope, "UTF-8");
    Services.scriptloader.loadSubScript(rootURI + "markdown.js", scope, "UTF-8");
    Services.scriptloader.loadSubScript(rootURI + "notes.js", scope, "UTF-8");
    runtime = scope;
  }

  const renderReply = runtime.createMarkdownView(doc, url => Zotero.launchURL(url), text =>
    Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString(text));

  function element(name, className, text) {
    const node = doc.createElementNS(HTML, name);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function button(label, action, title = label) {
    const node = element("button", null, label);
    node.type = "button";
    node.title = title;
    node.setAttribute("aria-label", title);
    node.addEventListener("click", action);
    return node;
  }

  const stylesheet = element("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = rootURI + "sidebar.css";
  doc.documentElement.append(stylesheet);

  const toggle = doc.createXULElement("toolbarbutton");
  toggle.id = "zotero-ai-sidebar-toggle";
  toggle.className = "zotero-tb-button";
  toggle.setAttribute("label", "AI 侧栏");
  toggle.setAttribute("tooltiptext", "显示或隐藏 AI 侧栏");
  toggle.setAttribute("aria-controls", "zotero-ai-sidebar");
  toolbar.prepend(toggle);

  const divider = element("div");
  divider.id = "zotero-ai-sidebar-divider";
  divider.tabIndex = 0;
  divider.setAttribute("role", "separator");
  divider.setAttribute("aria-label", "调整侧栏宽度");
  divider.setAttribute("aria-orientation", "vertical");
  divider.setAttribute("aria-controls", "zotero-ai-sidebar");

  const panel = doc.createXULElement("vbox");
  panel.id = "zotero-ai-sidebar";
  panel.setAttribute("role", "complementary");
  panel.setAttribute("aria-label", "AI 侧栏");
  const header = element("div", "codex-header");
  const actions = element("div", "codex-actions");
  const paths = {
    history: "M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2",
    compose: "M11 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-5M9 15l1-4 9-9 3 3-9 9z",
    settings: "M10 2h4l.6 2.4 2.2 1.3 2.4-.7 2 3.5-1.8 1.8v3.4l1.8 1.8-2 3.5-2.4-.7-2.2 1.3L14 22h-4l-.6-2.4-2.2-1.3-2.4.7-2-3.5 1.8-1.8v-3.4L2.8 8.5l2-3.5 2.4.7 2.2-1.3zM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0",
    close: "M5 5l14 14M19 5 5 19",
    refresh: "M20 10a8 8 0 1 0-1 7M20 4v6h-6",
    folder: "M2 7V6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2zM2 10h20",
    send: "M12 20V4M5 11l7-7 7 7",
    stop: "M6 6h12v12H6z",
    back: "M20 12H4m7-7-7 7 7 7",
    down: "m6 9 6 6 6-6",
    up: "m6 15 6-6 6 6",
    codex: "M6 6a6 6 0 0 1 11-1 6 6 0 0 1 4 10 6 6 0 0 1-8 6 6 6 0 0 1-9-5A6 6 0 0 1 6 6Zm2 3 3 3-3 3m5 0h3",
    dsh: "M2 8q4-2 7 1l4 4q4 3 6-3-1-4 3-6v5l-3 2q0 8-8 8Q4 19 2 8Zm3 0q3-6 8-1l4 4M6 12h.1",
    paper: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h6",
  };
  function icon(name) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = doc.createElementNS(ns, "path");
    path.setAttribute("d", paths[name]);
    svg.append(path);
    return svg;
  }
  function iconButton(name, action, title) {
    const control = button("", action, title);
    control.className = "codex-icon";
    control.append(icon(name));
    return control;
  }
  const historyToggle = iconButton("history", openHistory, "查看最近会话");
  const newChat = iconButton("compose", newThread, "新建会话");
  newChat.classList.add("codex-new-chat");
  const settingsToggle = iconButton("settings", () => {
    settings.hidden = !settings.hidden;
    settingsToggle.setAttribute("aria-expanded", String(!settings.hidden));
  }, "连接设置");
  settingsToggle.setAttribute("aria-expanded", "false");
  actions.append(historyToggle, settingsToggle, newChat, iconButton("close", () => {
    setVisible(false);
    toggle.focus();
  }, "关闭 AI 侧栏"));
  const providerSelect = element("select", "codex-provider");
  providerSelect.setAttribute("aria-label", "选择对话助手");
  const providers = {
    dsh: { name: "DSH", pathPref: "dshPath", hint: "自动查找 dsh.cmd 或选择 DSH 的 bin.js" },
    codex: { name: "Codex", pathPref: "codexPath", hint: "留空时自动查找 codex.exe" },
  };
  for (const [id, provider] of Object.entries(providers)) {
    const option = element("option", null, provider.name);
    option.value = id;
    providerSelect.append(option);
  }
  let selected = Services.prefs.getStringPref(PREF + "provider", "dsh");
  if (!Object.hasOwn(providers, selected)) selected = "dsh";
  providerSelect.value = selected;
  const providerGroup = element("label", "codex-brand");
  const brand = element("span", "codex-mark");
  providerGroup.append(brand, providerSelect, icon("down"));
  header.append(providerGroup, actions);

  const settings = element("div", "codex-settings");
  settings.hidden = true;
  const pathLabel = element("label", null, "本地程序路径");
  const pathInput = element("input");
  pathLabel.append(pathInput);
  const settingsActions = element("div", "codex-actions");
  const choose = button("浏览", chooseExecutable);
  choose.classList.add("codex-button-soft");
  const connectButton = button("连接", () => {
    void connect();
  });
  connectButton.classList.add("codex-button-primary");
  const login = button("用 ChatGPT 登录", signIn);
  login.classList.add("codex-button-primary");
  login.hidden = true;
  settingsActions.append(choose, connectButton, login);
  const linkLabel = element("label", null, "复用 DSH 服务（可选，仅本次运行）");
  const linkInput = element("input");
  linkInput.type = "password";
  linkInput.autocomplete = "off";
  linkInput.placeholder = "粘贴本机启动链接，留空由侧栏启动";
  linkLabel.append(linkInput);
  settings.append(pathLabel, linkLabel, settingsActions,
    element("small", null, "AI 侧栏 " + (runtime.aiSidebarVersion || "dev") + " · 诊断日志 ai-sidebar.log"));

  const projectControls = element("div", "codex-project");

  function field(labelText, select, ...buttons) {
    const label = element("label", null, labelText);
    label.append(select);
    const row = element("div", "codex-project-row");
    row.append(label, ...buttons);
    projectControls.append(row);
  }

  function addOption(select, value, title) {
    const option = element("option", null, title);
    option.value = value;
    option.title = title;
    select.append(option);
  }

  const workspaceSelect = element("select");
  const addWorkspace = button("添加", chooseWorkspace, "添加工作区文件夹");
  const removeWorkspace = button("移除", forgetWorkspace, "从侧栏移除工作区");
  addWorkspace.classList.add("codex-button-soft");
  removeWorkspace.classList.add("codex-button-soft", "codex-button-danger");
  field("工作区", workspaceSelect, addWorkspace, removeWorkspace);
  projectControls.hidden = true;
  projectControls.id = "zotero-ai-sidebar-project";
  const nativeActions = element("div", "codex-actions codex-native");
  const nativeButton = button("打开原生界面", openNative);
  nativeButton.classList.add("codex-button-wide");
  nativeActions.append(nativeButton);
  projectControls.append(nativeActions);

  const history = element("section", "codex-history");
  const historyHeader = element("div", "codex-history-header");
  const historyTitle = element("h2", null, "最近会话");
  const historyActions = element("div", "codex-actions");
  const historyScope = element("select", "codex-history-scope");
  historyScope.setAttribute("aria-label", "会话查询范围");
  addOption(historyScope, "all", "全部工作区");
  addOption(historyScope, "workspace", "当前工作区");
  const refreshSessions = iconButton("refresh", () => runNavigation(() => loadThreads()), "刷新会话列表");
  const returnToThread = iconButton("back", () => showHistory(false), "返回对话");
  const collapseHistory = iconButton("up", () => {
    expandedHistory = false;
    drawThreads();
    historyBody.scrollTop = 0;
    if (!moreHistory.hidden && !moreHistory.disabled) moreHistory.focus();
    else if (!historyScope.disabled) historyScope.focus();
  }, "收起会话历史");
  historyActions.append(historyScope, refreshSessions, returnToThread, collapseHistory);
  historyHeader.append(historyTitle, historyActions);
  const recentList = element("ul", "codex-recent");
  const historyEmpty = element("p", "codex-empty");
  const moreHistory = button("查看全部会话", expandHistory);
  moreHistory.className = "codex-history-more";
  const historyBody = element("div", "codex-history-body");
  const watermark = element("div", "codex-watermark");
  historyBody.append(recentList, historyEmpty, moreHistory, watermark);
  history.append(historyHeader, historyBody);

  const threadBar = element("div", "codex-thread-bar");
  const threadName = element("strong", "codex-thread-name");
  const sync = button("同步中", openNative, "打开 DSH 原生界面，在网页中选择同名会话");
  sync.className = "codex-sync";
  threadBar.append(threadName, sync);
  threadBar.hidden = true;
  const transcript = element("div", "codex-transcript");
  transcript.setAttribute("role", "log");
  transcript.setAttribute("aria-live", "off");
  const olderHistory = button("加载更早的消息", loadOlderHistory);
  olderHistory.className = "codex-older-messages";
  olderHistory.hidden = true;
  const empty = element("div", "codex-empty codex-welcome");
  transcript.append(olderHistory, empty);

  const composer = element("form", "codex-composer");
  const prompt = element("textarea");
  prompt.rows = 2;
  const modelSelect = element("select", "codex-model");
  modelSelect.setAttribute("aria-label", "选择模型");
  const loadModels = button("选择模型", () => runNavigation(startThread), "新建 DSH 会话并选择模型");
  loadModels.classList.add("codex-button-soft");
  const composerActions = element("div", "codex-actions");
  const stop = iconButton("stop", interrupt, "停止回复");
  stop.classList.add("codex-stop");
  const send = element("button", "codex-send");
  send.append(icon("send"));
  send.setAttribute("aria-label", "发送");
  send.title = "发送（Ctrl+Enter）";
  send.type = "submit";
  composerActions.append(modelSelect, loadModels, stop, send);
  const projectToggle = button("临时工作区", () => {
    projectControls.hidden = !projectControls.hidden;
    projectToggle.setAttribute("aria-expanded", String(!projectControls.hidden));
  }, "切换或管理工作区");
  projectToggle.className = "codex-workspace";
  const projectName = element("span");
  projectToggle.replaceChildren(icon("folder"), projectName);
  projectToggle.setAttribute("aria-controls", projectControls.id);
  projectToggle.setAttribute("aria-expanded", "false");
  const composerTools = element("div", "codex-composer-tools");
  composerTools.append(projectToggle, composerActions);
  const paperContext = element("div", "codex-paper codex-composer-paper");
  const composerPaperTitle = element("span", "codex-paper-title");
  paperContext.append(icon("paper"), element("span", "codex-paper-label", "当前论文"), composerPaperTitle);
  paperContext.hidden = true;
  const status = element("div", "codex-status");
  status.setAttribute("role", "status");
  const composerBox = element("div", "codex-composer-box");
  composerBox.append(paperContext, prompt, composerTools);
  composer.append(status, composerBox);
  panel.append(header, projectControls, settings, history, threadBar, transcript, composer);
  appContent.after(divider, panel);

  let connection;
  let threadId;
  let turnId;
  let ready = false;
  let busy = false;
  let connecting = false;
  let navigating = false;
  let launchingNative = false;
  let opening;
  let workspace = Services.prefs.getStringPref(PREF + "workspace." + selected, "");
  let workspacePaths;
  try {
    workspacePaths = JSON.parse(Services.prefs.getStringPref(PREF + "workspaces", "[]"));
  } catch {
    workspacePaths = [];
  }
  if (!Array.isArray(workspacePaths)) workspacePaths = [];
  workspacePaths = workspacePaths.filter(path => typeof path === "string" && path);
  if (!workspacePaths.includes(workspace)) workspace = "";
  let models = { options: [] };
  let knownThreads = new Map();
  let threadCursor;
  let messageCursor;
  let viewingHistory = true;
  let expandedHistory = false;
  let allWorkspaces = !workspace;
  let destroyed = false;
  let visible = false;
  let drag = null;
  let activePaper = null;
  let draftPaper = null;
  let activeReader = null;
  let requestedWidth = Services.prefs.getIntPref(PREF + "width", 420);
  const replies = new Map();
  const DSH_LIVE_KEY = Symbol("dsh-live");
  let liveReply = null;
  let liveClock = null;
  let statusTone = "info";
  let lastRequest = null;

  // Only the inactive assistant lives here. Keep its rendered replies and live session
  // in this window, never in preferences or on disk.
  const parked = new Map();
  const relativeTime = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
  let followOutput = true;
  let scrollPinFrame = null;
  let expectedScrollTop = null;

  function atTranscriptBottom(slack = 48) {
    return transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < slack;
  }

  function pinTranscriptToBottom() {
    followOutput = true;
    const pin = () => {
      if (destroyed || !followOutput) return;
      transcript.scrollTop = transcript.scrollHeight;
      expectedScrollTop = transcript.scrollTop;
    };
    pin();
    window.setTimeout(pin, 0);
    if (scrollPinFrame === null) {
      scrollPinFrame = window.requestAnimationFrame(() => {
        scrollPinFrame = null;
        pin();
      });
    }
  }

  transcript.addEventListener("scroll", () => {
    const expected = expectedScrollTop;
    expectedScrollTop = null;
    if (expected !== null && Math.abs(transcript.scrollTop - expected) <= 1) return;
    followOutput = atTranscriptBottom(48);
  }, { passive: true });

  function folderName(path) {
    return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
  }

  function setProviderFields() {
    const provider = providers[selected];
    panel.dataset.provider = selected;
    brand.replaceChildren(icon(selected));
    watermark.replaceChildren(icon(selected), element("span", null, "选择一段对话继续"));
    empty.replaceChildren(
      icon(selected),
      element("strong", "codex-welcome-title", "开始一段阅读对话"),
      element("span", "codex-welcome-text", "在下方提问，或在 PDF 里选中文字发给我"),
      element("kbd", "codex-welcome-key", "Ctrl + Enter 发送")
    );
    linkLabel.hidden = selected !== "dsh";
    pathInput.placeholder = provider.hint;
    pathInput.value = Services.prefs.getStringPref(PREF + provider.pathPref, "");
    prompt.placeholder = "问 " + provider.name + "…";
    prompt.setAttribute("aria-label", "发送给 " + provider.name + " 的消息");
    nativeButton.textContent = selected === "codex" ? "打开 Codex 桌面端" : "打开 DSH 原生界面";
    nativeButton.setAttribute("aria-label", nativeButton.textContent);
  }

  function drawWorkspaces() {
    workspaceSelect.replaceChildren();
    addOption(workspaceSelect, "", "临时工作区");
    for (const directory of workspacePaths) {
      addOption(workspaceSelect, directory, folderName(directory));
      workspaceSelect.lastElementChild.title = directory;
    }
    if (workspace && !workspacePaths.includes(workspace)) {
      addOption(workspaceSelect, workspace, folderName(workspace));
    }
    workspaceSelect.value = workspace;
    workspaceSelect.title = workspace;
    projectName.textContent = workspace ? folderName(workspace) : "临时工作区";
    projectToggle.title = workspace || "切换或管理工作区";
  }

  function drawThreads() {
    threadName.title = threadName.textContent = knownThreads.get(threadId)?.name || "当前会话";
    const rows = [...knownThreads.values()];
    const visibleRows = expandedHistory ? rows : rows.slice(0, 4);
    recentList.replaceChildren();
    for (const entry of visibleRows) {
      const item = element("li");
      const row = button("", () => selectThread(entry), "打开会话 " + entry.name);
      row.className = "codex-recent-row";
      row.dataset.threadId = entry.id;
      if (entry.unnamed) row.title = entry.name + " · " + entry.id;
      if (entry.id === threadId) row.setAttribute("aria-current", "true");
      const summary = element("span", "codex-recent-name", entry.name);
      const detail = entry.cwd && entry.cwd !== connection?.cwd ? folderName(entry.cwd) : "";
      if (detail && expandedHistory) summary.append(element("small", null, detail));
      if (detail) row.title += " · " + detail;
      const rowIcon = element("span", "codex-recent-icon");
      rowIcon.append(icon("compose"));
      row.append(rowIcon, summary);
      if (entry.updatedAt) {
        const lastActivity = typeof entry.updatedAt === "number" && entry.updatedAt < 1e12
          ? entry.updatedAt * 1000 : new Date(entry.updatedAt).getTime();
        if (Number.isFinite(lastActivity)) {
          const minutes = Math.max(0, Math.floor((Date.now() - lastActivity) / 60000));
          const time = minutes < 1 ? "刚刚" : minutes < 60 ? relativeTime.format(-minutes, "minute")
            : minutes < 1440 ? relativeTime.format(-Math.floor(minutes / 60), "hour")
              : relativeTime.format(-Math.floor(minutes / 1440), "day");
          row.append(element("span", "codex-recent-time", time));
        }
      }
      item.append(row);
      recentList.append(item);
    }
    historyScope.value = allWorkspaces ? "all" : "workspace";
    historyTitle.textContent = expandedHistory ? "会话历史" : "聊天";
    watermark.hidden = expandedHistory || !rows.length;
    collapseHistory.hidden = !expandedHistory;
    historyEmpty.hidden = Boolean(rows.length);
    historyEmpty.textContent = ready ? "这个范围还没有会话。可以直接在下方开始。" : "连接助手后显示会话。";
    moreHistory.hidden = expandedHistory ? !threadCursor : rows.length <= 4 && !threadCursor;
    moreHistory.replaceChildren(expandedHistory ? "加载更多" : "查看全部" +
      (threadCursor ? "" : "（" + rows.length + "）"), icon("down"));
    returnToThread.hidden = !threadId;
    updateControls();
  }

  function showHistory(show) {
    viewingHistory = show;
    history.hidden = !show;
    transcript.hidden = show;
    threadBar.hidden = show || !threadId;
    sync.hidden = selected !== "dsh";
    historyToggle.setAttribute("aria-pressed", String(show));
  }

  function openHistory() {
    if (viewingHistory && threadId) {
      showHistory(false);
      return;
    }
    showHistory(true);
    if (ready) void runNavigation(() => loadThreads());
  }

  function expandHistory() {
    if (!expandedHistory) {
      expandedHistory = true;
      drawThreads();
      historyBody.scrollTop = 0;
      if (knownThreads.size) return;
    }
    void runNavigation(() => loadThreads(true));
  }

  function selectThread(entry) {
    return runNavigation(async () => {
      if (entry.id === threadId) {
        showHistory(false);
        return;
      }
      const backend = connection;
      const directory = selected === "dsh" ? entry.cwd || "" : await requireWorkspace(entry.cwd || workspace);
      showStatus("正在打开会话…");
      // Resume first so a conversation that fails to open leaves the current
      // conversation attached instead of dropping it.
      const result = await backend.resumeThread(entry.id, directory);
      if (destroyed || connection !== backend || backend.closed) return;
      await detachThread();
      if (destroyed || connection !== backend) return;
      workspace = directory.toLowerCase() === backend.cwd.toLowerCase() ? "" : directory;
      Services.prefs.setStringPref(PREF + "workspace." + selected, workspace);
      drawWorkspaces();
      attachThread(result);
    });
  }

  function showModels(catalog = { options: [] }) {
    models = catalog;
    modelSelect.replaceChildren();
    if (selected === "codex") addOption(modelSelect, "", "跟随 Codex 默认模型");
    else if (!catalog.options.length) addOption(modelSelect, "", "DSH 模型");
    for (const option of catalog.options) addOption(modelSelect, option.value, option.name);
    const preferred = selected === "codex"
      ? Services.prefs.getStringPref(PREF + "model.codex", "") : catalog.value;
    if ([...modelSelect.options].some(option => option.value === preferred)) modelSelect.value = preferred;
    modelSelect.hidden = selected === "dsh" && !catalog.options.length;
    loadModels.hidden = !modelSelect.hidden;
    updateControls();
  }

  async function requireWorkspace(path = workspace) {
    if (path && (await IOUtils.stat(path)).type !== "directory") {
      throw new Error("工作区路径需要是文件夹。");
    }
    return path;
  }

  async function loadThreads(more = false) {
    if (!ready || (more && !threadCursor)) return;
    const backend = connection;
    const scope = allWorkspaces;
    const directory = scope ? "" : await requireWorkspace();
    const page = await backend.listThreads(directory, more ? threadCursor : undefined, scope);
    if (destroyed || connection !== backend || scope !== allWorkspaces ||
        (!scope && directory !== workspace)) return;
    const current = knownThreads.get(threadId);
    if (!more) knownThreads = new Map();
    if (threadId && selected === "dsh" && !page.entries.some(entry => entry.id === threadId)) {
      knownThreads.set(threadId, current || { id: threadId, name: "当前会话", cwd: workspace });
    }
    for (const entry of page.entries) knownThreads.set(entry.id, entry);
    threadCursor = page.nextCursor;
    drawThreads();
  }

  async function runNavigation(action) {
    if (busy || navigating || connecting || destroyed) return;
    navigating = true;
    updateControls();
    try {
      await action();
    } catch (error) {
      if (!destroyed) showStatus(error.message, "error");
    } finally {
      navigating = false;
      updateControls();
    }
  }

  function detachThread() {
    const id = threadId;
    if (!id) return;
    const backend = connection;
    const canClose = ready && backend && !backend.closed;
    // Always clear the local conversation first: a backend that cannot close
    // the old thread must never trap the sidebar in it.
    resetThread();
    if (!canClose) return;
    try {
      void backend.closeThread(id).catch(() => {});
    } catch {
      // Closing the old backend thread is best effort; the UI is already free.
    }
  }

  async function changeWorkspace(path) {
    await requireWorkspace(path);
    if (workspace === path) return;
    await detachThread();
    workspace = path;
    allWorkspaces = !workspace;
    Services.prefs.setStringPref(PREF + "workspace." + selected, workspace);
    knownThreads.clear();
    threadCursor = null;
    drawWorkspaces();
    drawThreads();
    await loadThreads();
    if (ready) showStatus(workspace || "临时工作区");
  }

  function chooseWorkspace() {
    return runNavigation(async () => {
      const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
      picker.init(window.browsingContext, "选择工作区文件夹", Ci.nsIFilePicker.modeGetFolder);
      if (workspace) {
        picker.displayDirectory = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        picker.displayDirectory.initWithPath(workspace);
      }
      const result = await new Promise(resolve => picker.open(resolve));
      if (destroyed || result !== Ci.nsIFilePicker.returnOK) return;
      const directory = picker.file.path;
      if (!workspacePaths.includes(directory)) {
        workspacePaths.push(directory);
        Services.prefs.setStringPref(PREF + "workspaces", JSON.stringify(workspacePaths));
      }
      await changeWorkspace(directory);
    });
  }

  function forgetWorkspace() {
    return runNavigation(async () => {
      const forgotten = workspace;
      await changeWorkspace("");
      workspacePaths = workspacePaths.filter(path => path !== forgotten);
      Services.prefs.setStringPref(PREF + "workspaces", JSON.stringify(workspacePaths));
      drawWorkspaces();
    });
  }

  function attachThread(result) {
    threadId = result.id;
    if (result.models) showModels(result.models);
    if (!knownThreads.has(threadId)) knownThreads.set(threadId, {
      id: threadId, name: "当前会话", cwd: workspace,
    });
    drawThreads();
    showHistory(false);
    messageCursor = result.previous;
    olderHistory.hidden = messageCursor === undefined;
    let historyPaper = null;
    for (const message of result.messages ?? []) {
      if (message.author === "你") {
        historyPaper = runtime.PaperContext.parsePrompt(message.text)?.paper ?? null;
        addMessage(message.author, message.text);
      } else {
        addMessage(message.author, message.text, historyPaper);
      }
    }
    sync.textContent = "同步中";
    sync.dataset.state = "waiting";
    connection.watch?.(threadId, result.cursor);
    if (!visible) connection.setVisible?.(false);
    showStatus("");
  }

  function loadOlderHistory() {
    return runNavigation(async () => {
      if (messageCursor === undefined || !threadId) return;
      try {
        const result = await connection.loadHistory(threadId, messageCursor);
        if (destroyed) return;
        const top = transcript.scrollTop;
        const height = transcript.scrollHeight;
        let historyPaper = null;
        const older = result.messages.map(message => {
          if (message.author === "你") {
            historyPaper = runtime.PaperContext.parsePrompt(message.text)?.paper ?? null;
            return makeMessage(message.author, message.text);
          }
          return makeMessage(message.author, message.text, historyPaper);
        });
        olderHistory.after(...older);
        messageCursor = result.previous;
        olderHistory.hidden = messageCursor === undefined;
        transcript.scrollTop = top + transcript.scrollHeight - height;
        showStatus("");
      } catch {
        showStatus("暂时无法加载更早的消息。");
      }
    });
  }

  function newThread() {
    return runNavigation(async () => {
      await detachThread();
      showHistory(false);
      prompt.focus();
    });
  }

  async function startThread() {
    if (threadId || !ready) return;
    const directory = await requireWorkspace();
    attachThread(await connection.startThread(directory, modelSelect.value));
  }

  async function openNative() {
    if (launchingNative || (busy && selected !== "dsh") || navigating) return;
    launchingNative = true;
    updateControls();
    try {
      let url;
      if (selected === "codex") {
        url = threadId ? "codex://threads/" + encodeURIComponent(threadId)
          : codexNewURL(await requireWorkspace(), prompt.value.trim());
      } else {
        web ||= new runtime.DshWeb();
        url = ready ? connection.nativeURL : linkInput.value.trim()
          ? runtime.SidebarHealth.localURL(linkInput.value) : await web.open(pathInput.value.trim().replace(/^"(.*)"$/, "$1"));
      }
      if (!destroyed) {
        if (selected === "codex") await detachThread();
        if (destroyed) return;
        if (selected === "dsh" && url === web.ownedURL) web.nativeOpened = true;
        Zotero.launchURL(url);
        showStatus(selected === "dsh" && threadId ? "请在 DSH 网页中选择上方同名会话。" :
          "已打开 " + providers[selected].name + " 原生界面。");
      }
    } catch (error) {
      if (!destroyed) showStatus(error.message, "error");
    } finally {
      launchingNative = false;
      updateControls();
    }
  }

  workspaceSelect.addEventListener("change", () => {
    void runNavigation(() => changeWorkspace(workspaceSelect.value)).finally(drawWorkspaces);
  });
  historyScope.addEventListener("change", () => {
    void runNavigation(async () => {
      allWorkspaces = historyScope.value === "all";
      threadCursor = null;
      await loadThreads();
    });
  });
  modelSelect.addEventListener("change", () => {
    const model = modelSelect.value;
    if (selected === "codex") {
      Services.prefs.setStringPref(PREF + "model.codex", model);
    } else if (threadId && model) {
      void runNavigation(async () => {
        try {
          showModels(await connection.setModel(threadId, model));
        } catch (error) {
          showModels(models);
          throw error;
        }
      });
    }
  });

  function parkProvider() {
    connection?.setVisible?.(false);
    parked.set(selected, {
      lastRequest,
      connection, ready, threadId, workspace, allWorkspaces, models, knownThreads,
      threadCursor, messageCursor, viewingHistory, expandedHistory,
      draft: prompt.value, selection: [prompt.selectionStart, prompt.selectionEnd],
      draftPaper,
      messages: Array.from(transcript.querySelectorAll("article")),
      scrollTop: transcript.scrollTop, listTop: historyBody.scrollTop,
      status: status.textContent, statusTone, path: pathInput.value,
      syncLabel: sync.textContent, syncState: sync.dataset.state,
    });
    connection = null;
    threadId = null;
    ready = false;
    draftPaper = null;
    clearReplies();
  }

  function restoreProvider() {
    const saved = parked.get(selected);
    parked.delete(selected);
    lastRequest = saved?.lastRequest || null;
    connection = saved?.connection;
    ready = Boolean(saved?.ready && connection && !connection.closed);
    threadId = saved?.threadId;
    workspace = saved?.workspace ?? Services.prefs.getStringPref(PREF + "workspace." + selected, "");
    if (!saved && !workspacePaths.includes(workspace)) workspace = "";
    allWorkspaces = saved?.allWorkspaces ?? !workspace;
    expandedHistory = saved?.expandedHistory ?? false;
    knownThreads = saved?.knownThreads ?? new Map();
    threadCursor = saved?.threadCursor;
    messageCursor = saved?.messageCursor;
    setProviderFields();
    if (saved) pathInput.value = saved.path;
    if (selected === "dsh" && threadId) {
      sync.textContent = ready ? saved.syncLabel : "同步中";
      sync.dataset.state = ready ? saved.syncState : "waiting";
    }
    login.hidden = true;
    settings.hidden = true;
    settingsToggle.setAttribute("aria-expanded", "false");
    prompt.value = saved?.draft ?? "";
    draftPaper = saved?.draftPaper ?? null;
    if (saved) prompt.setSelectionRange(...saved.selection);
    fitPrompt();
    updatePaperContext();
    transcript.replaceChildren(olderHistory, empty, ...(saved?.messages ?? []));
    empty.hidden = Boolean(saved?.messages.length);
    olderHistory.hidden = messageCursor === undefined;
    drawWorkspaces();
    showModels(saved?.models);
    drawThreads();
    showHistory(saved?.viewingHistory ?? true);
    showStatus(saved?.status ?? "", saved?.statusTone ?? "info");
    transcript.scrollTop = saved?.scrollTop ?? 0;
    historyBody.scrollTop = saved?.listTop ?? 0;
    if (ready) {
      connection.setVisible?.(visible);
    } else {
      void connect();
    }
  }

  providerSelect.addEventListener("change", () => {
    if (busy || connecting || navigating || launchingNative) {
      providerSelect.value = selected;
      return;
    }
    if (selected === providerSelect.value) return;
    parkProvider();
    selected = providerSelect.value;
    Services.prefs.setStringPref(PREF + "provider", selected);
    restoreProvider();
  });

  function updateControls() {
    const locked = busy || navigating || connecting || launchingNative;
    send.disabled = !ready || locked || !prompt.value.trim();
    send.hidden = busy;
    providerGroup.dataset.ready = String(ready);
    providerGroup.title = providers[selected].name + (ready ? " 已连接" : " 未连接");
    stop.hidden = !busy;
    stop.disabled = !turnId;
    newChat.disabled = locked;
    choose.disabled = locked;
    pathInput.disabled = locked;
    connectButton.disabled = locked;
    providerSelect.disabled = locked || launchingNative;
    workspaceSelect.disabled = locked || launchingNative;
    addWorkspace.disabled = locked || launchingNative;
    removeWorkspace.disabled = locked || !workspacePaths.includes(workspace);
    historyScope.disabled = !ready || locked;
    for (const row of recentList.querySelectorAll("button")) row.disabled = !ready || locked;
    modelSelect.disabled = !ready || locked || !models.options.length;
    loadModels.disabled = !ready || locked;
    refreshSessions.disabled = !ready || locked;
    moreHistory.disabled = !ready || locked;
    olderHistory.disabled = !ready || locked;
    sync.disabled = nativeButton.disabled = launchingNative || navigating || (busy && selected !== "dsh");
  }

  function showStatus(message, tone = "info") {
    if (tone === "error" && message) {
      const info = runtime.SidebarHealth.classify(message);
      runtime.SidebarHealth.log(selected, "error", info.code);
      message = info.text;
    }
    status.textContent = message;
    status.hidden = !message;
    statusTone = message ? tone : "";
    if (message) status.dataset.tone = tone;
    else delete status.dataset.tone;
  }

  function paperChip(paper, label) {
    const chip = element("div", "codex-paper codex-message-paper");
    chip.append(icon("paper"), element("span", "codex-paper-label", label),
      element("span", "codex-paper-title", runtime.PaperContext.paperTitle(paper)));
    const tooltip = runtime.PaperContext.paperTooltip(paper, label);
    chip.title = tooltip;
    chip.setAttribute("aria-label", tooltip.replace(/\n/g, "；"));
    return chip;
  }

  function updatePaperContext() {
    const paper = draftPaper || activePaper;
    paperContext.hidden = !paper;
    if (!paper) {
      composerPaperTitle.textContent = "";
      paperContext.removeAttribute("title");
      paperContext.removeAttribute("aria-label");
      panel.removeAttribute("data-paper-key");
      return;
    }
    const tooltip = runtime.PaperContext.paperTooltip(paper, "当前论文");
    composerPaperTitle.textContent = runtime.PaperContext.paperTitle(paper);
    paperContext.title = tooltip;
    paperContext.setAttribute("aria-label", tooltip.replace(/\n/g, "；"));
    if (paper.itemKey) panel.dataset.paperKey = paper.itemKey;
    else panel.removeAttribute("data-paper-key");
  }

  function refreshPaperContext() {
    const tabs = window.Zotero_Tabs || Zotero.getMainWindow()?.Zotero_Tabs;
    const reader = tabs?.selectedType === "reader" ? Zotero.Reader.getByTabID(tabs.selectedID) : null;
    activeReader = reader;
    hookAnnotationNotePopup(reader);
    activePaper = runtime.PaperContext.paperFromReader(reader);
    updatePaperContext();
  }

  function pageHeightAt(view, pageIndex) {
    try {
      const box = view?._pdfPages?.[pageIndex]?.viewBox;
      if (!Array.isArray(box) || box.length < 4) return null;
      const height = Number(box[3]) - Number(box[1]);
      return Number.isFinite(height) && height > 0 ? height : null;
    } catch {
      return null;
    }
  }

  function captureReaderAnchor(reader = activeReader) {
    try {
      if (!reader || reader.type !== "pdf" || !reader.itemID) return null;
      const internal = reader._internalReader;
      const view = internal?._lastView;
      const stats = internal?._state?.primaryViewStats || {};
      const labelFor = index => {
        try {
          return view?._getPageLabel?.(index, true) || "";
        } catch {
          return "";
        }
      };
      const ranges = Array.isArray(view?._selectionRanges) ? view._selectionRanges : [];
      const selected = ranges
        .filter(range => range && !range.collapsed && Number.isInteger(range.position?.pageIndex)
          && Array.isArray(range.position.rects) && Array.isArray(range.position.rects[0]))
        .sort((left, right) => left.position.pageIndex - right.position.pageIndex);
      if (selected.length) {
        const first = selected[0];
        const pageIndex = first.position.pageIndex;
        return {
          attachmentID: reader.itemID,
          pageIndex,
          pageLabel: labelFor(pageIndex) || String(stats.pageLabel || ""),
          sortIndex: String(first.sortIndex || ""),
          rects: first.position.rects.map(rect => rect.slice(0, 4)),
          pageHeight: pageHeightAt(view, pageIndex),
          source: "selection",
        };
      }
      if (Number.isInteger(stats.pageIndex) && stats.pageIndex >= 0) {
        return {
          attachmentID: reader.itemID,
          pageIndex: stats.pageIndex,
          pageLabel: labelFor(stats.pageIndex) || String(stats.pageLabel || ""),
          sortIndex: "",
          rects: [],
          pageHeight: pageHeightAt(view, stats.pageIndex),
          source: "page",
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  function libraryItem(paper) {
    if (!paper?.itemKey) return null;
    for (const library of Zotero.Libraries.getAll()) {
      try {
        const item = Zotero.Items.getByLibraryAndKey(library.libraryID, paper.itemKey);
        if (item) return item;
      } catch {
        // The item key belongs to another library; keep looking.
      }
    }
    return null;
  }

  async function saveReplyAsNote(article) {
    const source = String(article._source || "").trim();
    if (!source) {
      showStatus("这条回答还没有可保存的内容。", "warning");
      return;
    }
    const paper = article._paper || activePaper || draftPaper;
    let anchor = article._anchor || null;
    if (!anchor) {
      const current = captureReaderAnchor(activeReader);
      if (current && (!paper?.itemKey || activePaper?.itemKey === paper.itemKey)) anchor = current;
    }
    if (!anchor?.attachmentID) {
      showStatus("找不到这条回答对应的 PDF 页面。请打开这篇论文的 PDF 后再试。", "warning");
      return;
    }
    const attachment = Zotero.Items.get(anchor.attachmentID);
    if (!attachment || attachment.deleted || !attachment.isAttachment?.()) {
      showStatus("找不到这条回答对应的 PDF 附件。", "warning");
      return;
    }
    const target = libraryItem(paper);
    if (target && attachment.parentItemID !== target.id) {
      showStatus("这条回答对应的 PDF 附件与论文条目不匹配。", "warning");
      return;
    }
    const control = article.querySelector(".codex-save-note");
    if (control?.disabled) return;
    if (control) control.disabled = true;
    try {
      const notes = runtime.SidebarNotes;
      const rendered = notes.build(source, runtime.renderMarkdownNote);
      const note = new Zotero.Item("note");
      note.libraryID = attachment.libraryID;
      const parentID = target?.id || attachment.parentItemID || false;
      if (parentID) note.parentID = parentID;
      note.setNote(rendered.html);
      await note.saveTx();
      const json = notes.annotation({
        key: Zotero.DataObjectUtilities.generateKey(),
        anchor,
        comment: notes.markerComment(rendered.title),
      });
      const annotation = await Zotero.Annotations.saveFromJSON(attachment, json);
      annotation.addRelatedItem(note);
      await annotation.saveTx();
      annotationNoteLinks.set(linkCacheKey(attachment.libraryID, json.key), [note.key]);
      if (!destroyed) showStatus("已保存为条目笔记，并在论文对应位置加了标记；点击标记或侧栏的「打开条目笔记」即可查看。");
    } catch (error) {
      if (!destroyed) showStatus(error.message || "保存条目笔记失败。", "error");
    } finally {
      if (control) control.disabled = false;
    }
  }

  function makeMessage(author, text, paper = null, sourceText = text, anchor = null) {
    const message = element("article", "codex-message");
    const body = element("div", "codex-message-body");
    const withSource = author === "你" ? runtime.PaperContext.parsePrompt(text) : null;
    if (author === "你") {
      if (withSource) {
        body.textContent = withSource.question;
      } else {
        body.textContent = text;
      }
    } else if (text) {
      renderReply(body, text);
    }
    message.dataset.author = author;
    message.append(element("strong", null, author));
    if (withSource) message.append(paperChip(withSource.paper, "来源论文"));
    message.append(body);
    message._body = body;
    message._source = author === "你" ? (withSource ? withSource.question : text) : sourceText;
    message._paper = paper || withSource?.paper || null;
    message._anchor = anchor || null;
    if (author !== "你") {
      const actions = element("div", "codex-message-actions");
      const saveNote = button("存为条目笔记", () => { void saveReplyAsNote(message); }, "把这条回答存为论文的条目笔记，并在 PDF 对应位置加标记");
      saveNote.classList.add("codex-save-note");
      saveNote.hidden = !message._source.trim();
      actions.append(saveNote);
      message.append(actions);
    }
    return message;
  }

  function addMessage(author, text = "", paper = null, anchor = null) {
    empty.hidden = true;
    const message = makeMessage(author, text, paper, text, anchor);
    transcript.append(message);
    pinTranscriptToBottom();
    return message._body;
  }

  function prepareRetry(issue) {
    if (issue.detail && ["error", "warning"].includes(issue.tone)) {
      issue = { ...issue, detail: runtime.SidebarHealth.classify(issue.detail).text };
    }
    if (issue.retry && !issue.request) {
      return { ...issue, request: lastRequest };
    }
    return issue;
  }

  function replyRetryButton(issue) {
    const retry = button("重试", () => retryRequest(issue.request), "重新发送这条未完成的消息");
    retry.classList.add("codex-retry");
    return retry;
  }

  function appendReplyNotice(reply, issue) {
    const note = element("div", "codex-reply-note");
    note.dataset.tone = issue.tone || "warning";
    note.append(element("strong", "codex-reply-note-title", issue.title));
    note.append(element("span", "codex-reply-note-detail", issue.detail));
    if (issue.retry) note.append(replyRetryButton(issue));
    reply.body.append(note);
  }

  function paintReply(reply) {
    window.clearTimeout(reply.timer);
    reply.timer = null;
    syncReplyActions(reply);
    if (reply.mode === "waiting" || reply.mode === "issue") return;
    const atBottom = followOutput || atTranscriptBottom(48);
    renderReply(reply.body, reply.source);
    if (reply.article) reply.article._source = reply.source;
    reply.body.classList.remove("codex-reply-waiting");
    reply.body.classList.toggle("codex-reply-streaming", Boolean(reply.streaming && reply.source));
    reply.body.classList.toggle("codex-reply-notice", Boolean(reply.notice));
    if (reply.notice) appendReplyNotice(reply, reply.notice);
    if (atBottom) pinTranscriptToBottom();
  }

  function syncReplyActions(reply) {
    const control = reply.article?.querySelector(".codex-save-note");
    if (control) control.hidden = !(reply.finalized && reply.mode === "text" && !reply.streaming && reply.source.trim());
  }

  function updateReply(itemId, text, append) {
    let reply = replies.get(itemId);
    if (!reply) {
      reply = {
        body: addMessage(providers[selected].name, "", lastRequest?.paper, lastRequest?.anchor || null),
        source: "", timer: null, mode: "text",
      };
      reply.article = reply.body.parentElement;
      replies.set(itemId, reply);
    }
    reply.streaming = Boolean(append);
    reply.source = append ? reply.source + text : text;
    if (!append) paintReply(reply);
    else reply.timer ??= window.setTimeout(() => paintReply(reply), 100);
  }

  function stopLiveClock() {
    if (liveClock !== null) window.clearInterval(liveClock);
    liveClock = null;
  }

  function waitingText(reply, now) {
    const elapsed = now - reply.startedAt;
    if (reply.phase === "settling") return "回答已生成，正在同步完整内容…";
    if (reply.phase === "recovering") return "实时通道已重连，正在等待完整回答…";
    if (reply.phase === "tool") {
      return elapsed >= 30000 ? "工具仍在运行，尚未生成正文…" : "模型正在调用工具，尚未生成正文…";
    }
    if (reply.phase === "thinking") {
      return elapsed >= 30000 ? "模型仍在思考，尚未生成正文…" : "模型正在思考，尚未生成正文…";
    }
    return elapsed >= 30000 ? "等待较久，模型可能仍在排队或思考…" : "已发送，等待模型回应…";
  }

  function waitingState(reply, now) {
    if (reply.phase === "settling") return "settling";
    if (reply.phase === "recovering") return "waiting";
    if (now - reply.startedAt >= 30000) return "slow";
    return reply.phase === "thinking" || reply.phase === "tool" ? "thinking" : "waiting";
  }

  function updateWaitingClock(reply) {
    if (!reply || reply.finalized || reply.mode !== "waiting") return;
    const now = Date.now();
    if (reply.waitLabel) reply.waitLabel.textContent = waitingText(reply, now);
    if (reply.waitTime) reply.waitTime.textContent = " · " + Math.max(0, Math.floor((now - reply.startedAt) / 1000)) + " 秒";
  }

  function showWaitingReply(reply) {
    window.clearTimeout(reply.timer);
    reply.timer = null;
    reply.mode = "waiting";
    reply.streaming = false;
    reply.waitLabel = null;
    reply.waitTime = null;
    reply.body.classList.remove("md-reply", "codex-reply-streaming", "codex-reply-notice");
    reply.body.classList.add("codex-reply-waiting");
    const thinking = element("div", "codex-thinking");
    thinking.setAttribute("role", "status");
    const dots = element("span", "codex-thinking-dots");
    dots.setAttribute("aria-hidden", "true");
    dots.append(element("i"), element("i"), element("i"));
    const copy = element("span", "codex-thinking-copy");
    const label = element("span", "codex-thinking-label", waitingText(reply, Date.now()));
    const time = element("span", "codex-thinking-elapsed");
    copy.append(label, time);
    thinking.append(dots, copy);
    reply.body.replaceChildren(thinking);
    syncReplyActions(reply);
    reply.waitLabel = label;
    reply.waitTime = time;
    reply.article.dataset.state = waitingState(reply, Date.now());
    updateWaitingClock(reply);
  }

  function setIssueReply(reply, issue) {
    issue = prepareRetry(issue);
    stopLiveClock();
    window.clearTimeout(reply.timer);
    reply.timer = null;
    reply.mode = "issue";
    reply.streaming = false;
    reply.finalized = true;
    reply.phase = "done";
    reply.waitLabel = null;
    reply.waitTime = null;
    reply.body.classList.remove("md-reply", "codex-reply-streaming", "codex-reply-waiting", "codex-reply-notice");
    const card = element("div", "codex-reply-issue");
    const mark = element("span", "codex-issue-mark", issue.tone === "stopped" ? "■" : "!");
    mark.setAttribute("aria-hidden", "true");
    const copy = element("div", "codex-issue-copy");
    copy.append(element("strong", "codex-issue-title", issue.title));
    copy.append(element("span", "codex-issue-detail", issue.detail));
    card.append(mark, copy);
    if (issue.retry) card.append(replyRetryButton(issue));
    reply.body.replaceChildren(card);
    syncReplyActions(reply);
    reply.article.dataset.state = issue.tone === "stopped" ? "stopped" : issue.tone === "warning" ? "warning" : "error";
    if (followOutput || atTranscriptBottom(48)) pinTranscriptToBottom();
  }

  function attachIssue(reply, issue) {
    issue = prepareRetry(issue);
    stopLiveClock();
    window.clearTimeout(reply.timer);
    reply.timer = null;
    reply.streaming = false;
    reply.finalized = true;
    reply.phase = "done";
    reply.notice = issue;
    reply.mode = "text";
    if (reply.source.trim()) {
      reply.article.dataset.state = issue.tone === "stopped" ? "stopped" : issue.tone === "warning" ? "warning" : "error";
      paintReply(reply);
    } else {
      setIssueReply(reply, issue);
    }
  }

  function beginDshLive() {
    if (liveReply && replies.get(DSH_LIVE_KEY) === liveReply) return liveReply;
    const reply = {
      body: addMessage(providers[selected].name, "", lastRequest?.paper, lastRequest?.anchor || null),
      source: "", timer: null, mode: "waiting", streaming: false, finalized: false,
      phase: "accepted", startedAt: Date.now(), lastActivityAt: Date.now(),
      streamOutcome: null, notice: null, transportWarning: null, syncWarning: null,
    };
    reply.article = reply.body.parentElement;
    replies.set(DSH_LIVE_KEY, reply);
    liveReply = reply;
    showWaitingReply(reply);
    if (liveClock === null) liveClock = window.setInterval(tickDshLive, 1000);
    const note = liveStatus(reply, Date.now());
    showStatus(note.text, note.tone);
    return reply;
  }

  function finalizeLiveReply(reply, text, seq) {
    stopLiveClock();
    window.clearTimeout(reply.timer);
    reply.timer = null;
    reply.source = text;
    reply.mode = "text";
    reply.streaming = false;
    reply.finalized = true;
    reply.phase = "done";
    reply.seq = seq;
    reply.notice = null;
    reply.article.dataset.state = "done";
    reply.body.classList.remove("codex-reply-waiting", "codex-reply-streaming");
    paintReply(reply);
  }

  function liveStatus(reply, now) {
    const elapsed = now - reply.startedAt;
    const idle = now - reply.lastActivityAt;
    if (reply.transportWarning) {
      return { text: reply.transportWarning + " 已切换为回退同步，不会丢失回答。", tone: "warning" };
    }
    if (reply.syncWarning) {
      return { text: reply.syncWarning + " 将自动重试。", tone: "warning" };
    }
    if (reply.phase === "settling") {
      return { text: "回答已生成，正在同步完整内容…", tone: "info" };
    }
    if (!reply.source.trim()) {
      if (reply.phase === "tool") {
        return {
          text: elapsed >= 30000 ? "工具仍在运行，尚未生成正文…" : "DSH 正在调用工具，尚未生成正文…",
          tone: "info",
        };
      }
      if (reply.phase === "thinking") {
        return {
          text: elapsed >= 30000 ? "模型仍在思考，尚未生成正文…" : "DSH 正在思考，尚未生成正文…",
          tone: "info",
        };
      }
      if (elapsed >= 30000) {
        return {
          text: "已等待 " + Math.floor(elapsed / 1000) + " 秒仍无正文。模型可能仍在排队或思考；可以继续等待，或停止后重试。",
          tone: "warning",
        };
      }
      return { text: "已发送，等待 DSH 回应…", tone: "info" };
    }
    if (reply.phase === "tool") {
      return {
        text: idle >= 20000 ? "工具仍在运行，回答尚未完成…" : "DSH 正在调用工具，回答尚未完成…",
        tone: "info",
      };
    }
    if (idle >= 20000) {
      return {
        text: "回答暂停了 " + Math.floor(idle / 1000) + " 秒没有新内容，模型可能仍在处理。可以继续等待，或点击停止。",
        tone: "warning",
      };
    }
    return { text: "DSH 正在回答…", tone: "info" };
  }

  function tickDshLive() {
    const reply = liveReply;
    if (!reply || reply.finalized || !busy) {
      stopLiveClock();
      return;
    }
    const now = Date.now();
    updateWaitingClock(reply);
    if (reply.mode === "waiting") {
      let state = waitingState(reply, now);
      if (reply.phase !== "settling" && now - reply.lastActivityAt >= 20000) state = "slow";
      reply.article.dataset.state = state;
    } else if (reply.mode === "text" && reply.streaming) {
      reply.article.dataset.state = now - reply.lastActivityAt >= 20000 ? "slow" : "streaming";
    }
    const note = liveStatus(reply, now);
    showStatus(note.text, note.tone);
  }

  function handleDshStream(event) {
    if (!event) return;
    let reply = liveReply;
    if (!reply && busy) reply = beginDshLive();
    if (!reply || reply.finalized) return;
    const now = Date.now();
    if (event.kind === "error") {
      const message = String(event.message || "未知错误").replace(/[。.\s]+$/, "");
      reply.transportWarning = "实时预览出错（" + message + "）";
      tickDshLive();
      return;
    }
    reply.lastActivityAt = now;
    if (event.reset) {
      // A new attempt (or a reconnect that landed on it) must never keep the
      // previous attempt's partial text on screen.
      reply.source = "";
      reply.streamOutcome = null;
      reply.phase = "thinking";
      reply.streaming = false;
      showWaitingReply(reply);
    }
    if (event.kind === "activity") return;
    if (event.kind === "start") {
      reply.phase = "thinking";
      reply.streamOutcome = null;
      if (reply.mode === "waiting" && !event.reset) {
        showWaitingReply(reply);
      }
      reply.article.dataset.state = waitingState(reply, now);
    } else if (event.kind === "phase") {
      reply.phase = event.phase;
      if (reply.mode === "text" && event.phase === "tool") {
        reply.streaming = false;
        reply.article.classList.remove("codex-reply-streaming");
      }
      if (reply.mode === "waiting") {
        reply.article.dataset.state = waitingState(reply, now);
        updateWaitingClock(reply);
      }
    } else if (event.kind === "recover") {
      reply.phase = event.phase || "thinking";
      if (reply.mode === "waiting") {
        reply.article.dataset.state = waitingState(reply, now);
        updateWaitingClock(reply);
      }
    } else if (event.kind === "delta") {
      if (reply.mode === "waiting") reply.mode = "text";
      reply.phase = "answering";
      reply.source += event.text;
      reply.streaming = true;
      reply.article.dataset.state = "streaming";
      reply.timer ??= window.setTimeout(() => paintReply(reply), 100);
    } else if (event.kind === "settled") {
      reply.streamOutcome = "committed";
      reply.phase = "settling";
      reply.streaming = false;
      if (reply.mode === "waiting") {
        reply.article.dataset.state = "settling";
        updateWaitingClock(reply);
      } else if (reply.mode === "text") {
        reply.article.dataset.state = "settling";
        reply.article.classList.remove("codex-reply-streaming");
      }
      showStatus("回答已生成，正在同步完整内容…", "info");
    } else if (event.kind === "abandoned") {
      reply.streamOutcome = null;
      reply.phase = "thinking";
      reply.source = "";
      reply.streaming = false;
      showWaitingReply(reply);
      if (!reply.transportWarning) showStatus("模型正在重新生成回答…", "info");
    }
    const note = liveStatus(reply, now);
    if (!(reply.mode === "waiting" && reply.transportWarning)) showStatus(note.text, note.tone);
  }

  function clearReplies(flush = false) {
    for (const reply of replies.values()) {
      if (reply.timer === null) continue;
      if (flush) paintReply(reply);
      else window.clearTimeout(reply.timer);
    }
    replies.clear();
  }

  function resetThread() {
    threadBar.hidden = true;
    lastRequest = null;
    threadId = null;
    turnId = null;
    stopLiveClock();
    liveReply = null;
    clearReplies();
    messageCursor = undefined;
    olderHistory.hidden = true;
    empty.hidden = false;
    transcript.replaceChildren(olderHistory, empty);
    if (selected === "dsh") showModels();
    drawThreads();
    showStatus(ready ? "" : status.textContent);
    updateControls();
  }

  async function applyAccount(result) {
    ready = Boolean(result.account) || result.requiresOpenaiAuth === false;
    login.hidden = ready || selected !== "codex";
    if (!ready) {
      settings.hidden = false;
      settingsToggle.setAttribute("aria-expanded", "true");
    }
    const name = providers[selected].name;
    showStatus(ready ? "" : "请登录 " + name + " 后开始对话。");
    updateControls();
    if (!ready) return;
    const tasks = [loadThreads()];
    if (selected === "codex") tasks.push(connection.listModels().then(showModels));
    for (const result of await Promise.allSettled(tasks)) {
      if (result.status === "rejected" && !destroyed) showStatus(result.reason.message, "error");
    }
  }

  function connect() {
    if (opening) return opening;
    if (busy || navigating || destroyed) return;
    opening = openConnection().finally(() => { opening = null; });
    return opening;
  }

  async function openConnection() {
    if (connecting || busy || destroyed) return;
    connecting = true;
    ready = false;
    const previous = connection;
    const previousThread = threadId;
    const external = selected === "dsh" ? linkInput.value.trim() : "";
    const resume = previous?.closed && previousThread;
    const wasHistory = viewingHistory;
    connection = null;
    if (previous && !previous.closed && previousThread && !external) {
      void previous.closeThread(previousThread).catch(() => {}).finally(() => previous.close());
    } else {
      previous?.close();
    }
    if (!resume) {
      if (threadId) resetThread();
      knownThreads.clear();
      threadCursor = null;
      drawThreads();
      showModels();
    }
    const provider = providers[selected];
    const target = pathInput.value.trim().replace(/^"(.*)"$/, "$1");
    Services.prefs.setStringPref(PREF + provider.pathPref, target);
    login.hidden = true;
    showStatus(resume ? "正在恢复 " + provider.name + " 会话…" : "正在连接本机 " + provider.name + "…");
    updateControls();
    if (selected === "dsh") web ||= new runtime.DshWeb();
    const Connection = selected === "dsh" ? runtime.DshSync : runtime.CodexConnection;
    const current = new Connection((method, params) => {
      if (connection === current) onEvent(method, params);
    }, error => {
      if (destroyed || connection !== current) return;
      ready = false;
      sync.textContent = "已断开";
      sync.dataset.state = "waiting";
      finish(error.message, "error", { title: "连接中断", retry: true });
      settings.hidden = false;
      settingsToggle.setAttribute("aria-expanded", "true");
    }, web);
    connection = current;
    try {
      const account = await current.open(target, external);
      runtime.SidebarHealth.log(selected, external ? "reuse" : "connect", "OK");
      if (destroyed || connection !== current || current.closed) return;
      await applyAccount(account);
      if (resume && !ready) {
        resetThread();
        showHistory(true);
      }
      if (resume && ready && !destroyed && connection === current) {
        try {
          const result = await current.resumeThread(previousThread, workspace);
          if (destroyed || connection !== current || current.closed) return;
          resetThread();
          attachThread(result);
          if (wasHistory) showHistory(true);
        } catch (error) {
          if (destroyed || connection !== current || current.closed) return;
          resetThread();
          showHistory(true);
          showStatus("已重新连接，请重新选择会话。", "info");
        }
      }
    } catch (error) {
      current.close(error);
    } finally {
      connecting = false;
      updateControls();
    }
  }

  async function chooseExecutable() {
    const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    picker.init(window.browsingContext, "选择 " + providers[selected].name + " 程序", Ci.nsIFilePicker.modeOpen);
    if (selected === "dsh") picker.appendFilter("DeepSeek Harness", "*.cmd; *.js");
    else picker.appendFilter("Codex CLI", "*.exe");
    const result = await new Promise(resolve => picker.open(resolve));
    if (destroyed || result !== Ci.nsIFilePicker.returnOK) return;
    pathInput.value = picker.file.path;
    await connect();
  }

  async function signIn() {
    const current = connection;
    login.disabled = true;
    try {
      const result = await current.request("account/login/start", { type: "chatgpt" });
      if (destroyed || connection !== current) return;
      const url = Services.io.newURI(result.authUrl);
      if (!url.schemeIs("https") || !["auth.openai.com", "auth0.openai.com"].includes(url.host)) {
        throw new Error("Codex 返回了无法识别的登录网址。");
      }
      Zotero.launchURL(url.spec);
      showStatus("请在浏览器完成登录。");
    } catch (error) {
      showStatus(error.message, "error");
    } finally {
      login.disabled = false;
    }
  }

  function onEvent(method, params) {
    if (destroyed) return;
    if (method === "account/login/completed") {
      if (params.success) {
        const current = connection;
        void current.request("account/read", { refreshToken: false }).then(result => {
          if (!destroyed && connection === current) return applyAccount(result);
        }).catch(error => showStatus(error.message, "error"));
      } else {
        showStatus(params.error || "Codex 登录未完成。", "error");
      }
      return;
    }
    if (params.threadId !== threadId) return;
    if (method === "dsh/messages") {
      const follow = followOutput || atTranscriptBottom(48);
      empty.hidden = true;
      let historyPaper = null;
      for (const message of params.messages) {
        if (message.author === "你") {
          historyPaper = runtime.PaperContext.parsePrompt(message.text)?.paper ?? null;
          const echoes = [...transcript.querySelectorAll(
            '.codex-message[data-local-echo="dsh"]:not([data-durable="true"])')];
          const rpcId = message.rpcId || "";
          // Match by request id so a message sent from another client cannot
          // consume this sidebar's still-pending echo.
          const echo = rpcId ?
            echoes.find(node => node.dataset.rpcId === rpcId) || echoes.find(node => !node.dataset.rpcId) :
            echoes.find(node => !node.dataset.rpcId) || echoes[0];
          if (echo) {
            echo.dataset.durable = "true";
            continue;
          }
        }
        if (message.author !== "你" && busy && liveReply && !liveReply.finalized) {
          // A step that contains tool calls is an intermediate narration; DSH
          // will run another step after the tools finish. Never finalize it.
          if (message.toolCalls) continue;
          finalizeLiveReply(liveReply, message.text, message.seq);
          showStatus("回答已生成，正在完成本轮…", "info");
          continue;
        }
        transcript.append(makeMessage(message.author, message.text, message.author === "你" ? null : historyPaper));
      }
      if (follow) pinTranscriptToBottom();
      return;
    }
    if (method === "dsh/metadata") {
      const entry = knownThreads.get(threadId);
      const title = runtime.PaperContext.displayTitle(params.title);
      if (entry && title) {
        entry.name = title;
        entry.unnamed = false;
        drawThreads();
      }
      const choice = params.modelSelection?.next ?? params.modelSelection?.lastUsed;
      const value = JSON.stringify([choice?.provider, choice?.model]);
      if (models.options.some(option => option.value === value)) modelSelect.value = models.value = value;
      return;
    }
    if (method === "dsh/streamState") {
      if (params.state === "reconnecting") {
        if (busy && liveReply && !liveReply.finalized) {
          liveReply.transportWarning = "实时通道断开，正在重连（第 " + params.attempts + " 次）" +
            (params.message ? "：" + params.message : "");
          tickDshLive();
        }
      } else if (liveReply && !liveReply.finalized && liveReply.transportWarning) {
        liveReply.transportWarning = null;
        liveReply.lastActivityAt = Date.now();
        if (liveReply.mode === "waiting") showWaitingReply(liveReply);
        tickDshLive();
      }
      return;
    }
    if (method === "dsh/stream") {
      handleDshStream(params);
      return;
    }
    if (method === "dsh/syncRecovered") {
      sync.dataset.state = "online";
      sync.textContent = busy ? "回复中 ↗" : "已同步 ↗";
      if (liveReply && !liveReply.finalized) {
        liveReply.syncWarning = null;
        liveReply.lastActivityAt = Date.now();
        tickDshLive();
      }
      return;
    }
    if (method === "dsh/state" || method === "dsh/syncError") {
      const failed = method === "dsh/syncError";
      if (failed && params.attempts === 1) runtime.SidebarHealth.log(selected, "sync", runtime.SidebarHealth.classify(params.message).code);
      sync.dataset.state = failed || params.pendingInput ? "waiting" : "online";
      sync.textContent = failed ? "同步重试中" : params.pendingInput ? "打开网页确认 ↗" :
        params.running ? "回复中 ↗" : "已同步 ↗";
      if (failed) {
        const message = params.message || "同步请求失败。";
        if (busy && !destroyed) {
          const reply = liveReply || beginDshLive();
          reply.syncWarning = "同步暂时失败（第 " + params.attempts + " 次重试）：" + message;
          showStatus(reply.syncWarning + " 将自动重试。", "warning");
        }
      } else if (busy && liveReply?.syncWarning) {
        liveReply.syncWarning = null;
        tickDshLive();
      }
      return;
    }
    if (!busy) return;
    if (method === "turn/started") {
      turnId = params.turn.id;
      if (selected === "dsh") beginDshLive();
      updateControls();
    } else if (method === "item/agentMessage/delta") {
      updateReply(params.itemId, params.delta, true);
    } else if (method === "item/completed" && params.item.type === "agentMessage") {
      updateReply(params.item.id, params.item.text, false);
    } else if (method === "turn/completed") {
      const turn = params.turn;
      if (selected === "dsh") {
        completeDshTurn(turn);
      } else {
        const message = turn.status === "completed" ? "" : turn.error?.message ||
          (turn.status === "interrupted" ? "已停止回复。" : providers[selected].name + " 未完成回复。");
        finish(message, message ? (turn.status === "interrupted" ? "info" : "error") : "info");
      }
    }
  }

  function completeDshTurn(turn) {
    const status = turn?.status || "failed";
    const kind = turn?.reason?.kind || status;
    const errorDetail = turn?.error?.message || turn?.reason?.error?.message || "";
    const name = providers[selected].name;
    const reply = liveReply || (busy ? beginDshLive() : null);
    if (status === "completed") {
      if (!reply || reply.finalized) {
        finish("");
      } else if (reply.source.trim() && reply.streamOutcome === "committed") {
        finalizeLiveReply(reply, reply.source);
        finish("");
      } else if (reply.source.trim()) {
        const message = "DSH 已结束本轮，但最终消息没有同步回来；下面是已收到的部分内容。";
        attachIssue(reply, { title: "回复可能不完整", detail: message, tone: "warning", retry: true });
        finish(message, "warning", { skipLive: true });
      } else {
        const message = "DSH 已结束这一轮，但没有返回可显示的正文。模型可能只给出了思考内容，或没有生成回答。";
        attachIssue(reply, {
          title: "没有收到可显示的回复", detail: message + " 可以重试一次。", tone: "error", retry: true,
        });
        finish(message, "error", { skipLive: true });
      }
      return;
    }
    if (kind === "aborted" || kind === "interrupted" || status === "interrupted") {
      const stopped = kind === "interrupted" || status === "interrupted";
      const title = stopped ? "回复已停止" : "回复被中断";
      const detail = reply?.source.trim() ? "已停止生成，以上为收到的部分内容。" : "没有收到可显示的回复。";
      if (reply) attachIssue(reply, { title, detail, tone: "stopped", retry: true });
      finish(stopped ? "已停止回复。" : "回复被中断，没有完整返回。", "info", { skipLive: true });
      return;
    }
    if (kind === "error") {
      const detail = errorDetail || "模型调用失败，请稍后重试。";
      if (reply) attachIssue(reply, { title: "模型调用失败", detail, tone: "error", retry: true });
      finish(detail, "error", { skipLive: true, title: "模型调用失败", retry: true });
      return;
    }
    if (kind === "max-tokens") {
      const message = "回答因长度限制提前结束，以上内容可能不完整。必要时可以重试或继续提问。";
      if (reply) attachIssue(reply, { title: "回复达到长度上限", detail: message, tone: "warning", retry: true });
      finish("回复达到长度上限，内容可能不完整。", "warning", { skipLive: true });
      return;
    }
    if (kind === "blocked") {
      const detail = errorDetail || "模型服务阻止了本轮请求，没有生成回答。可以检查请求内容后重试。";
      if (reply) attachIssue(reply, { title: "本轮未能完成", detail, tone: "error", retry: true });
      finish(detail, "error", { skipLive: true });
      return;
    }
    if (kind === "failed" || status === "failed") {
      const detail = errorDetail || "DSH 没有进入本轮生成，没有收到回复。可以重试一次。";
      if (reply) attachIssue(reply, { title: "消息未被接受", detail, tone: "error", retry: true });
      finish(detail, "error", { skipLive: true });
      return;
    }
    const detail = errorDetail || "DSH 未完成回复（原因：" + kind + "），没有返回可显示的内容。可以重试一次。";
    if (reply) attachIssue(reply, { title: name + " 未完成回复", detail, tone: "error", retry: true });
    finish(detail, "error", { skipLive: true });
  }

  function finish(message = "", tone = "info", options = {}) {
    if (!message && busy) runtime.SidebarHealth.log(selected, "finish", "OK");
    const reply = liveReply;
    if (!options.skipLive && reply && !reply.finalized) {
      if (message) {
        const title = options.title || (tone === "error" ? "回复未能完成" : "回复已中断");
        attachIssue(reply, {
          title, detail: message, tone: tone === "error" ? "error" : tone === "warning" ? "warning" : "stopped",
          retry: options.retry !== undefined ? options.retry : tone === "error",
        });
      } else if (reply.source.trim()) {
        finalizeLiveReply(reply, reply.source);
      } else {
        attachIssue(reply, {
          title: options.title || "没有收到回复",
          detail: options.detail || "DSH 已结束，但没有返回可显示的内容。可以重试一次。",
          tone: tone === "error" ? "error" : "warning", retry: options.retry !== false,
        });
      }
    } else if (!options.skipLive && reply?.finalized && reply.mode === "text" && message && tone === "error") {
      reply.notice = {
        title: options.title || "回复未完整结束", detail: message, tone: "error", retry: options.retry === true,
      };
      paintReply(reply);
    }
    stopLiveClock();
    liveReply = null;
    for (const reply of replies.values()) {
      if (reply.mode !== "text") continue;
      reply.finalized = true;
      syncReplyActions(reply);
    }
    clearReplies(true);
    busy = false;
    turnId = null;
    showStatus(message, tone);
    updateControls();
  }

  function retryRequest(request) {
    if (busy || navigating || connecting || launchingNative || !ready) return;
    if (!request) return;
    if (request.provider !== selected) {
      showStatus("请先切换到之前使用的对话助手，再重试这条消息。", "warning");
      return;
    }
    const mode = runtime.SidebarHealth.retryMode(request, prompt.value, draftPaper);
    if (mode === "changed") {
      showStatus("草稿内容或论文已变更。请核对后按 Ctrl+Enter 发送当前草稿。", "info");
      prompt.focus();
      return;
    }
    if (mode === "restored") {
      prompt.value = "";
      draftPaper = null;
      fitPrompt();
      updatePaperContext();
    }
    showStatus("");
    void sendText(request.text, request.restore, request.paper, request.anchor || null);
  }

  async function sendText(text, restoreDraft, paper = null, anchor = null) {
    const outgoing = runtime.PaperContext.buildPrompt(text, paper);
    runtime.SidebarHealth.log(selected, "send", "OK");
    lastRequest = {
      text, paper, provider: selected, restore: restoreDraft,
      anchor: anchor || captureReaderAnchor(activeReader),
    };

    busy = true;
    showHistory(false);
    showStatus("正在等待 " + providers[selected].name + " 回复…");
    updateControls();
    let localEcho = null;
    try {
      if (!threadId) {
        await startThread();
        showStatus("正在等待 " + providers[selected].name + " 回复…");
      }
      const current = connection;
      if (selected === "codex") {
        addMessage("你", outgoing);
      } else {
        localEcho = addMessage("你", outgoing).parentElement;
        localEcho.dataset.localEcho = "dsh";
        pinTranscriptToBottom();
      }
      const entry = knownThreads.get(threadId);
      if (entry?.name === "当前会话") {
        entry.name = text.replace(/\s+/g, " ").slice(0, 90);
        drawThreads();
      }
      let requestId;
      if (selected === "dsh") {
        requestId = Services.uuid.generateUUID().toString().slice(1, -1);
        localEcho.dataset.rpcId = requestId;
      }
      const id = await current.prompt(threadId, outgoing, modelSelect.value, requestId);
      if (busy && !destroyed) {
        turnId = id;
        updateControls();
      }
    } catch (error) {
      if (!destroyed) {
        restoreDraft();
        if (selected === "dsh" && localEcho && localEcho.dataset.durable !== "true") localEcho.remove();
        if (busy) {
          if (selected === "dsh" && !liveReply) beginDshLive();
          finish(error.message, "error", { title: "发送失败", retry: true });
        } else {
          showStatus(error.message, "error");
        }
      }
    }
  }

  function sendPrompt(event) {
    event.preventDefault();
    const text = prompt.value.trim();
    if (!text || !ready || busy || navigating || connecting || launchingNative) return;
    refreshPaperContext();
    const paper = draftPaper || activePaper;
    prompt.value = "";
    draftPaper = null;
    updatePaperContext();
    fitPrompt();
    updateControls();
    void sendText(text, () => {
      if (!prompt.value) {
        prompt.value = text;
        draftPaper = paper;
      }
      fitPrompt();
      updatePaperContext();
      updateControls();
    }, paper);
  }

  function stageSelection(text, paper = null) {
    const hadText = Boolean(prompt.value.trim());
    prompt.value = [prompt.value.trimEnd(), text].filter(Boolean).join("\n\n");
    if (!hadText || !draftPaper) draftPaper = paper || activePaper || null;
    fitPrompt();
    updatePaperContext();
    updateControls();
  }

  async function sendSelection(text, paper = null, sourceReader = null) {
    if (destroyed) return;
    if (!paper) refreshPaperContext();
    const sourcePaper = paper || activePaper || null;
    const anchor = captureReaderAnchor(sourceReader || activeReader);
    const provider = selected;
    setVisible(true);
    if (!busy && !navigating) {
      if (opening) await opening;
      else if (!connection || connection.closed) await connect();
    }
    if (destroyed) return;
    if (busy || navigating || connecting || launchingNative || !ready || selected !== provider) {
      stageSelection(text, sourcePaper);
      if (busy || navigating || connecting || launchingNative) showStatus("选中文字已放入输入框。当前操作结束后可发送。");
      else if (selected !== provider) showStatus("已切换助手，选中文字已放入输入框。");
      else showStatus(["选中文字已放入输入框。", status.textContent].filter(Boolean).join(" "));
      return;
    }
    await sendText(text, () => stageSelection(text, sourcePaper), sourcePaper, anchor);
  }

  async function interrupt() {
    if (!turnId) return;
    stop.disabled = true;
    try {
      await connection.interrupt(threadId, turnId);
    } catch (error) {
      showStatus(error.message, "error");
      updateControls();
    }
  }

  function fitPrompt() {
    if (!visible) return;
    prompt.style.height = "auto";
    if (prompt.value) prompt.style.height = prompt.scrollHeight + "px";
  }

  composer.addEventListener("submit", sendPrompt);
  prompt.addEventListener("input", () => {
    if (!prompt.value.trim()) draftPaper = null;
    fitPrompt();
    updatePaperContext();
    updateControls();
  });
  prompt.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing || !event.ctrlKey) return;
    event.preventDefault();
    if (!send.disabled) composer.requestSubmit();
  });

  function setVisible(show) {
    visible = show;
    connection?.setVisible?.(show);
    panel.hidden = !show;
    divider.hidden = !show;
    toggle.setAttribute("aria-expanded", String(show));
    if (show) {
      refreshPaperContext();
      resize();
      if (!ready && (!connection || connection.closed)) void connect();
    }
  }

  function resize() {
    const max = Math.max(180, Math.min(800, Math.floor(window.innerWidth * 0.65)));
    const min = Math.min(290, max);
    const width = Math.max(min, Math.min(max, requestedWidth));
    panel.style.width = width + "px";
    fitPrompt();
    divider.setAttribute("aria-valuemin", String(min));
    divider.setAttribute("aria-valuemax", String(max));
    divider.setAttribute("aria-valuenow", String(width));
    return width;
  }

  function saveWidth() {
    requestedWidth = resize();
    Services.prefs.setIntPref(PREF + "width", requestedWidth);
  }

  function refreshActiveSession() {
    refreshPaperContext();
    if (!visible) return;
    if (connection?.closed && threadId && !launchingNative) void connect();
    else connection?.setVisible?.(true);
  }
  window.addEventListener("activate", refreshActiveSession);
  const paperObserverID = "zotero-ai-sidebar-paper-" + (++paperObserverSequence);
  Zotero.Notifier.registerObserver({
    notify(event, type) {
      if (type !== "tab" || !["select", "load", "close"].includes(event)) return;
      window.setTimeout(() => {
        if (!destroyed) refreshPaperContext();
      }, 0);
    },
  }, ["tab"], paperObserverID);
  toggle.addEventListener("command", () => setVisible(!visible));
  window.addEventListener("resize", resize);
  divider.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    drag = { pointer: event.pointerId, x: event.clientX, width: resize() };
    divider.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  divider.addEventListener("pointermove", event => {
    if (drag?.pointer !== event.pointerId) return;
    requestedWidth = drag.width + drag.x - event.clientX;
    resize();
  });
  divider.addEventListener("lostpointercapture", () => {
    drag = null;
    saveWidth();
  });
  divider.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    requestedWidth = resize() + (event.key === "ArrowLeft" ? 20 : -20);
    saveWidth();
    event.preventDefault();
  });

  setVisible(false);
  showHistory(true);
  drawWorkspaces();
  drawThreads();
  showModels();
  setProviderFields();
  refreshPaperContext();
  showStatus("打开侧栏时连接本机 " + providers[selected].name + "。");
  updateControls();
  sidebars.set(window, {
    providerName: () => providers[selected].name,
    openCodexDraft(text) {
      const active = Services.prefs.getStringPref(PREF + "workspace.codex", "");
      void requireWorkspace(active).then(directory => Zotero.launchURL(codexNewURL(directory, text)))
        .catch(error => { setVisible(true); showStatus(error.message, "error"); });
    },
    sendSelection,
    destroy() {
      destroyed = true;
      stopLiveClock();
      liveReply = null;
      clearReplies();
      connection?.close();
      for (const saved of parked.values()) saved.connection?.close();
      parked.clear();
      Zotero.Notifier.unregisterObserver(paperObserverID);
      window.removeEventListener("activate", refreshActiveSession);
      window.removeEventListener("resize", resize);
      panel.remove();
      divider.remove();
      toggle.remove();
      stylesheet.remove();
    },
  });
}
