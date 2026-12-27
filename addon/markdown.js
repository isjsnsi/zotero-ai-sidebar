// Parse the model output into tokens, never as HTML in Zotero's privileged window.
const { MarkdownIt, katex, hljs } = this.ZoteroMarkdown;
const markdown = new MarkdownIt({ html: false, linkify: false, maxNesting: 40 });
const mathPairs = [["$$", "$$"], ["\\[", "\\]"], ["\\(", "\\)"], ["$", "$"]];

markdown.inline.ruler.before("escape", "formula", (state, silent) => {
  const { src, pos, posMax } = state;
  if (src[pos] !== "$" && src[pos] !== "\\") return false;
  const pair = mathPairs.find(([start]) => src.startsWith(start, pos));
  if (!pair) return false;
  const [start, end] = pair;
  const from = pos + start.length;
  if (start === "$" && /\s/.test(src[from])) return false;
  let close = from;
  while ((close = src.indexOf(end, close)) !== -1 && close + end.length <= posMax) {
    let i = close;
    while (i > from && src[i - 1] === "\\") i--;
    if ((close - i) % 2 === 0) break;
    close += end.length;
  }
  if (close <= from || close + end.length > posMax) return false;
  if (start === "$" && (/\s/.test(src[close - 1]) || /\d/.test(src[close + 1]))) return false;
  if (!silent) {
    const token = state.push("formula", "", 0);
    token.content = src.slice(from, close);
    token.markup = start;
  }
  state.pos = close + end.length;
  return true;
});

// A display equation can contain blank lines and alignment rows that look like Markdown.
markdown.block.ruler.before("fence", "equation", (state, line, limit, silent) => {
  if (state.sCount[line] - state.blkIndent >= 4) return false;
  const first = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
  const env = /^\\begin\{((?:equation|align|gather|alignat|multline)\*?|aligned|cases|[pbBvV]?matrix)\}/.exec(first);
  const start = first.startsWith("$$") ? "$$" : first.startsWith("\\[") ? "\\[" : env?.[0];
  if (!start) return false;
  const end = env ? "\\end{" + env[1] + "}" : start === "$$" ? "$$" : "\\]";
  let last = line;
  for (; last < limit; last++) {
    const value = last === line ? first.slice(start.length) : state.src.slice(state.bMarks[last], state.eMarks[last]);
    if (!value.includes(end)) continue;
    if (value.slice(value.indexOf(end) + end.length).trim()) return false;
    break;
  }
  if (last === limit) return false;
  if (silent) return true;
  const token = state.push("formula", "", 0);
  token.markup = env ? "$$" : start;
  const raw = state.getLines(line, last + 1, state.blkIndent, false).trim();
  token.content = env ? raw : raw.slice(2, -2);
  state.line = last + 1;
  return true;
}, { alt: ["paragraph", "blockquote", "list"] });

const tags = new Set(["p", "strong", "em", "s", "blockquote", "ul", "ol", "li", "table",
  "thead", "tbody", "tr", "th", "td", "h1", "h2", "h3", "h4", "h5", "h6"]);

function createMarkdownView(doc, openURL, copyText) {
  const win = doc.defaultView;
  const parser = new win.DOMParser();
  function node(tag, cls, text) {
    const el = doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    return el;
  }

  function equation(token) {
    const block = token.markup === "$$" || token.markup === "\\[";
    const el = node("span", block ? "md-equation" : "md-inline-math");
    const source = token.content.trim();
    try {
      const xml = katex.renderToString(source, {
        displayMode: block, output: "mathml", trust: false, strict: "ignore",
        maxExpand: 500, maxSize: 10, throwOnError: true,
      });
      const math = parser.parseFromString(xml, "application/xml").documentElement.firstElementChild;
      if (!math || math.localName !== "math") throw new Error();
      for (const part of [math, ...math.querySelectorAll("*")]) {
        if (part.namespaceURI !== "http://www.w3.org/1998/Math/MathML") throw new Error();
        for (const attr of [...part.attributes]) {
          if (/^(on|href|style|src)/i.test(attr.localName)) part.removeAttributeNode(attr);
        }
      }
      el.append(doc.importNode(math, true));
    } catch {
      const end = mathPairs.find(pair => pair[0] === token.markup)[1];
      el.append(node("code", null, token.markup + token.content + end));
    }
    return el;
  }

  function codeBlock(token) {
    const source = token.content;
    const lang = (token.info || "").trim().split(/\s+/)[0].toLowerCase().slice(0, 32);
    const box = node("div", "md-code");
    const bar = node("div", "md-code-bar");
    const copy = node("button", null, "复制代码");
    copy.type = "button";
    copy.addEventListener("click", () => {
      try {
        copyText(source);
        copy.textContent = "已复制";
      } catch { copy.textContent = "复制失败"; }
      win.setTimeout(() => { copy.textContent = "复制代码"; }, 1500);
    });
    bar.append(node("span", null, lang || "代码"), copy);
    const pre = node("pre");
    const code = node("code");
    // Only copy text and highlighting spans. Unknown languages keep the original text.
    if (lang && source.length < 50000 && hljs.getLanguage(lang)) {
      try {
        const result = hljs.highlight(source, { language: lang, ignoreIllegals: true });
        const root = parser.parseFromString("<code>" + result.value + "</code>", "application/xml").documentElement;
        function color(parent, part) {
          for (const child of part.childNodes) {
            if (child.nodeType === 3) parent.append(child.data);
            else if (child.localName === "span") {
              const span = node("span", child.getAttribute("class"));
              parent.append(span);
              color(span, child);
            }
          }
        }
        color(code, root);
      } catch { /* use plain code below */ }
    }
    if (code.textContent !== source) code.textContent = source;
    pre.append(code);
    box.append(bar, pre);
    return box;
  }

  function renderTokens(root, tokens) {
    const stack = [root];
    for (const token of tokens) {
      if (token.hidden) continue;
      const parent = stack[stack.length - 1];
      const { tag, type, content } = token;
      if (token.nesting < 0) { stack.pop(); continue; }
      if (token.nesting > 0) {
        let child = node(tags.has(tag) ? tag : "span");
        if (tag === "a") {
          const href = token.attrGet("href");
          if (/^https?:\/\//i.test(href)) {
            child = node("a");
            child.href = href;
            child.title = href;
            child.addEventListener("click", event => {
              event.preventDefault();
              openURL(href);
            });
          }
        }
        if (tag === "ol" && token.attrGet("start")) child.start = Number(token.attrGet("start"));
        if (tag === "td" || tag === "th") {
          const align = /^text-align:(left|center|right)$/.exec(token.attrGet("style"));
          if (align) child.style.textAlign = align[1];
        }
        if (tag === "table") {
          const scroll = node("div", "md-table");
          scroll.append(child);
          parent.append(scroll);
        } else parent.append(child);
        stack.push(child);
      } else if (type === "inline") renderTokens(parent, token.children);
      else if (type === "formula") parent.append(equation(token));
      else if (type === "code_inline") parent.append(node("code", null, content));
      else if (type === "fence" && token.info.trim() === "math") parent.append(equation({ markup: "$$", content }));
      else if (type === "fence" || type === "code_block") parent.append(codeBlock(token));
      else if (type === "softbreak" || type === "hardbreak") parent.append(node("br"));
      else if (type === "hr") parent.append(node("hr"));
      else if (type === "image") parent.append(content || "[图片]");
      else if (content) parent.append(content);
    }
  }

  return (body, source) => {
    try {
      const fragment = doc.createDocumentFragment();
      renderTokens(fragment, markdown.parse(source, {}));
      body.replaceChildren(fragment);
      body.classList.add("md-reply");
    } catch {
      body.classList.remove("md-reply");
      body.textContent = source;
    }
  };
}

function escapeHTML(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function noteFormulaSource(token) {
  const content = String(token.content || "").trim();
  if (/^\\begin\{/.test(content)) return content;
  const pair = mathPairs.find(([start]) => start === token.markup);
  return pair ? token.markup + content + pair[1] : "$$" + content + "$$";
}

// Serialize the same parsed tokens to static, escaped HTML for Zotero notes.
// Formulas stay as their LaTeX source because Zotero note editing does not
// render MathML generated by KaTeX.
function renderNoteTokens(tokens) {
  let out = "";
  const stack = [];
  for (const token of tokens) {
    if (token.hidden) continue;
    const { tag, type, content } = token;
    if (type === "inline") { out += renderNoteTokens(token.children || []); continue; }
    if (type === "formula") {
      const source = escapeHTML(noteFormulaSource(token));
      const block = token.markup === "$$" || token.markup === "\\[";
      out += block ? "<pre>" + source + "</pre>" : "<code>" + source + "</code>";
      continue;
    }
    if (type === "code_inline") { out += "<code>" + escapeHTML(content) + "</code>"; continue; }
    if (type === "fence" || type === "code_block") {
      const math = type === "fence" && String(token.info || "").trim() === "math";
      out += "<pre>" + (math ? "$$\n" + escapeHTML(content) + "$$" : "<code>" + escapeHTML(content) + "</code>") + "</pre>";
      continue;
    }
    if (token.nesting < 0) { const closing = stack.pop(); if (closing) out += "</" + closing + ">"; continue; }
    if (token.nesting > 0) {
      let openTag = tags.has(tag) ? tag : "span";
      let attrs = "";
      if (tag === "a") {
        const href = token.attrGet("href") || "";
        if (/^https?:\/\//i.test(href)) {
          openTag = "a";
          attrs = ' href="' + escapeHTML(href) + '"';
        }
      }
      if (tag === "ol" && token.attrGet("start")) attrs += ' start="' + escapeHTML(token.attrGet("start")) + '"';
      if (tag === "td" || tag === "th") {
        const align = /^text-align:(left|center|right)$/.exec(token.attrGet("style") || "");
        if (align) attrs += ' style="text-align:' + align[1] + '"';
      }
      out += "<" + openTag + attrs + ">";
      stack.push(openTag);
      continue;
    }
    if (type === "softbreak") out += "\n";
    else if (type === "hardbreak") out += "<br>";
    else if (type === "hr") out += "<hr>";
    else if (type === "image") out += escapeHTML(content || token.attrGet("alt") || "[图片]");
    else if (content) out += escapeHTML(content);
  }
  while (stack.length) out += "</" + stack.pop() + ">";
  return out;
}

function renderMarkdownNote(source) {
  return renderNoteTokens(markdown.parse(String(source ?? ""), {}));
}

this.createMarkdownView = createMarkdownView;
this.renderMarkdownNote = renderMarkdownNote;
