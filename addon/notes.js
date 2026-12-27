// Turn a completed reply into a note annotation anchored in the source PDF.
this.SidebarNotes = (() => {
  const NOTE_COLOR = "#ffd400";
  const NOTE_SIZE = 22;
  const NOTE_MARGIN = 14;

  function escapeHTML(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function titleFrom(source) {
    const line = String(source ?? "").split(/\r?\n/).map(item => item.trim()).find(Boolean) || "";
    const cleaned = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~>]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return (cleaned || "AI 回答").slice(0, 80);
  }

  function build(source, renderHtml) {
    const text = String(source ?? "").trim();
    if (!text) throw new Error("这条回答还没有可保存的内容。");
    let body;
    try {
      body = String(renderHtml(text) || "").trim();
    } catch {
      body = "";
    }
    if (!body) {
      body = "<p>" + escapeHTML(text).replace(/\r?\n/g, "<br>") + "</p>";
    }
    const firstLine = text.split(/\r?\n/).find(line => line.trim()) || "";
    const hasHeading = /^\s*#{1,6}\s+\S/.test(firstLine);
    const heading = hasHeading ? "" : "<h1>" + escapeHTML(titleFrom(text)) + "</h1>";
    return {
      title: titleFrom(text),
      html: '<div data-schema-version="9">' + heading + body + "</div>",
    };
  }

  const mathEntities = {
    amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0",
  };
  const invisibleMath = /[\u2061-\u2064]/g;
  const spacedMathOps = new Set([
    "=", "<", ">", "\u2264", "\u2265", "\u2260", "\u2248", "\u2261", "\u223c", "\u2264",
    "\u2265", "\u2208", "\u2209", "\u220b", "\u2282", "\u2283", "\u2286", "\u2287",
    "\u222a", "\u2229", "\u2227", "\u2228", "\u2295", "\u2297", "\u00b1", "\u2213",
    "\u00d7", "\u00b7", "\u00f7", "\u2192", "\u2190", "\u2194", "\u21d2", "\u21d0",
    "\u21d4", "\u21a6", "\u221d", "+", "-", "\u2212", "\u2225", "\u2016", "|",
  ]);
  const bigMathOps = new Set([
    "\u2211", "\u220f", "\u2210", "\u222b", "\u222c", "\u222d", "\u222e",
    "\u22c3", "\u22c2", "\u2a01", "\u2a00", "\u2a02",
  ]);
  const overAccents = {
    "^": "\u0302", "\u02c6": "\u0302", "~": "\u0303", "\u02dc": "\u0303",
    "\u00af": "\u0304", "\u02c9": "\u0304", "\u203e": "\u0304", "-": "\u0304", ".": "\u0307",
    "\u02d9": "\u0307", "\u00a8": "\u0308", "\u02c7": "\u030c", "\u02d8": "\u0306",
    "\u2192": "\u20d7", "\u20d7": "\u20d7", "\u0301": "\u0301", "\u0300": "\u0300",
  };
  const underAccents = { "_": "\u0332", "\u203e": "\u0332", "\u00af": "\u0332", "-": "\u0332" };

  function decodeMathEntities(value) {
    return String(value).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, name) => {
      if (name[0] === "#") {
        const hex = name[1] === "x" || name[1] === "X";
        const code = parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      return mathEntities[name.toLowerCase()] ?? match;
    });
  }

  function parseMathML(xml) {
    const root = { tag: "", attrs: "", children: [] };
    const stack = [root];
    let i = 0;
    while (i < xml.length) {
      const lt = xml.indexOf("<", i);
      if (lt === -1) {
        stack[stack.length - 1].children.push(xml.slice(i));
        break;
      }
      if (lt > i) stack[stack.length - 1].children.push(xml.slice(i, lt));
      const gt = xml.indexOf(">", lt);
      if (gt === -1) break;
      let tag = xml.slice(lt + 1, gt).trim();
      i = gt + 1;
      if (!tag || tag[0] === "?" || tag[0] === "!") continue;
      if (tag[0] === "/") {
        const name = tag.slice(1).trim();
        for (let j = stack.length - 1; j > 0; j--) {
          if (stack[j].tag === name) {
            stack.length = j;
            break;
          }
        }
        continue;
      }
      const selfClosing = tag.endsWith("/");
      if (selfClosing) tag = tag.slice(0, -1).trim();
      const name = tag.split(/\s+/)[0];
      const node = { tag: name, attrs: tag.slice(name.length), children: [] };
      stack[stack.length - 1].children.push(node);
      if (!selfClosing) stack.push(node);
    }
    return root;
  }

  function mathText(node) {
    if (typeof node === "string") return decodeMathEntities(node);
    return (node?.children || []).map(mathText).join("");
  }

  function mathSimple(value) {
    return /^[A-Za-z0-9.]+$/.test(value) || [...value].length <= 1;
  }

  function mathWrap(value) {
    return mathSimple(value) ? value : "(" + value + ")";
  }

  function mathScript(prefix, node) {
    const value = mathNode(node).trim();
    return prefix + (mathSimple(value) ? value : "(" + value + ")");
  }

  function mathNode(node) {
    if (typeof node === "string") return decodeMathEntities(node);
    if (!node) return "";
    const tag = node.tag || "";
    if (!tag) return (node.children || []).map(mathNode).join("");
    if (tag === "annotation") return "";
    if (tag === "semantics") {
      const first = (node.children || []).find(child => typeof child !== "string" && child.tag !== "annotation");
      return first ? mathNode(first) : "";
    }
    if (tag === "mi" || tag === "mn" || tag === "mtext") return mathText(node);
    if (tag === "mo") {
      let op = mathText(node).replace(invisibleMath, "");
      if (op === "\u2212") op = "-";
      if (op === ",") return ", ";
      if (op === ";") return "; ";
      if (!op) return "";
      if (spacedMathOps.has(op)) return " " + op + " ";
      if (bigMathOps.has(op)) return op + " ";
      return op;
    }
    if (tag === "mspace" || tag === "mphantom") return " ";
    if (tag === "mfrac") {
      const [num, den] = node.children || [];
      return mathWrap(mathNode(num).trim()) + "/" + mathWrap(mathNode(den).trim());
    }
    if (tag === "msqrt") return "\u221a" + mathWrap(((node.children || []).map(mathNode).join("")).trim());
    if (tag === "mroot") {
      const [base, index] = node.children || [];
      return "\u221a[" + mathNode(index).trim() + "](" + mathNode(base).trim() + ")";
    }
    if (tag === "msup") {
      const [base, sup] = node.children || [];
      const baseText = mathNode(base).trim();
      return baseText + mathScript("^", sup) + (bigMathOps.has(baseText) ? " " : "");
    }
    if (tag === "msub") {
      const [base, sub] = node.children || [];
      const baseText = mathNode(base).trim();
      return baseText + mathScript("_", sub) + (bigMathOps.has(baseText) ? " " : "");
    }
    if (tag === "msubsup") {
      const [base, sub, sup] = node.children || [];
      const baseText = mathNode(base).trim();
      return baseText + mathScript("_", sub) + mathScript("^", sup) + (bigMathOps.has(baseText) ? " " : "");
    }
    if (tag === "munder" || tag === "mover" || tag === "munderover") {
      const [base, second, third] = node.children || [];
      const baseText = mathNode(base).trim();
      const gap = bigMathOps.has(baseText) ? " " : "";
      if (tag === "munderover") return baseText + mathScript("_", second) + mathScript("^", third) + gap;
      const script = second;
      const scriptText = mathNode(script).trim();
      const accent = (tag === "mover" && /\baccent\b/.test(node.attrs)) || (tag === "munder" && /\baccentunder\b/.test(node.attrs));
      if (accent) {
        const mark = tag === "mover" ? overAccents[scriptText] : underAccents[scriptText];
        if (mark) return baseText + mark;
      }
      return baseText + mathScript(tag === "munder" ? "_" : "^", script) + gap;
    }
    if (tag === "mtable") {
      const rows = (node.children || []).filter(child => typeof child !== "string" && child.tag === "mtr");
      const lines = rows.map(row => {
        const cells = (row.children || []).filter(child => typeof child !== "string" && child.tag === "mtd");
        return cells.map(cell => mathNode(cell).replace(/\s+/g, " ").trim()).filter(Boolean).join(" ");
      });
      return lines.join("\n");
    }
    return (node.children || []).map(mathNode).join("");
  }

  // Annotation comments are plain text, so linearize KaTeX's MathML into readable math.
  function mathToText(source, block = true) {
    const latex = String(source ?? "").trim();
    if (!latex) return "";
    try {
      const katex = (typeof ZoteroMarkdown !== "undefined" && ZoteroMarkdown?.katex)
        || (typeof globalThis !== "undefined" && globalThis.ZoteroMarkdown?.katex);
      if (!katex) return latex;
      const html = katex.renderToString(latex, {
        displayMode: block, output: "mathml", trust: false, strict: "ignore",
        maxExpand: 500, maxSize: 10, throwOnError: true,
      });
      const start = html.indexOf("<math");
      const end = html.indexOf("</math>");
      if (start === -1 || end === -1) return latex;
      const math = parseMathML(html.slice(start, end + 7)).children
        .find(child => typeof child !== "string" && child.tag === "math");
      const text = mathNode(math)
        .replace(/[\u2009\u200a\u200b]/g, " ")
        .replace(/ {2,}/g, " ")
        .split("\n")
        .map(line => line.trim())
        .filter(Boolean)
        .join("\n");
      return text || latex;
    } catch {
      return latex;
    }
  }

  function mathFromMarkup(markup) {
    const clean = decodeMathEntities(markup).trim();
    if (clean.startsWith("$$") && clean.endsWith("$$") && clean.length >= 4) return { source: clean.slice(2, -2), block: true };
    if (clean.startsWith("\\[") && clean.endsWith("\\]") && clean.length >= 4) return { source: clean.slice(2, -2), block: true };
    if (clean.startsWith("\\(") && clean.endsWith("\\)") && clean.length >= 4) return { source: clean.slice(2, -2), block: false };
    if (clean.startsWith("$") && clean.endsWith("$") && clean.length >= 2) return { source: clean.slice(1, -1), block: false };
    return { source: clean, block: clean.startsWith("\\begin{") };
  }

  function plainText(source, renderHtml) {
    const text = String(source ?? "").trim();
    if (!text) throw new Error("这条回答还没有可保存的内容。");
    let html;
    try {
      html = String(renderHtml(text) || "").trim();
    } catch {
      html = "";
    }
    if (!html) return text;
    const formulas = [];
    const stash = value => "\u0000MATH" + (formulas.push(value) - 1) + "\u0000";
    html = html
      .replace(/<pre(?:\s+class="math")?>((?:\$\$|\\\[|\\begin\{)[\s\S]*?)<\/pre>/g, (match, inner) => {
        const math = mathFromMarkup(inner);
        return "\n" + stash(mathToText(math.source, true)) + "\n";
      })
      .replace(/<span class="math">((?:\$[\s\S]*?\$|\\\([\s\S]*?\\\)))<\/span>/g, (match, inner) => {
        const math = mathFromMarkup(inner);
        return stash(mathToText(math.source, false));
      });
    let plain = html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/t[dh]\s*>/gi, "\t")
      .replace(/<li\b[^>]*>/gi, "- ")
      .replace(/<\/(p|div|h[1-6]|li|tr|pre|blockquote|table|thead|tbody|section|article)\s*>/gi, "\n")
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, "\"")
      .replace(/&#(?:39|x27);/gi, "'")
      .replace(/&amp;/gi, "&")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    plain = plain.replace(/\u0000MATH(\d+)\u0000/g, (match, index) => formulas[Number(index)] ?? "");
    return plain || text;
  }

  function pad(value, size) {
    return String(Math.max(0, Math.floor(Number(value) || 0))).slice(0, size).padStart(size, "0");
  }

  function notePosition(anchor) {
    const pageIndex = Number(anchor?.pageIndex);
    if (!Number.isInteger(pageIndex) || pageIndex < 0) {
      throw new Error("找不到这条回答在 PDF 中的位置。");
    }
    const first = Array.isArray(anchor.rects) && Array.isArray(anchor.rects[0]) ? anchor.rects[0] : null;
    const rectTop = first && Number.isFinite(Number(first[1])) ? Number(first[1]) : 48;
    let top = Math.max(0, rectTop);
    const pageHeight = Number(anchor.pageHeight);
    if (Number.isFinite(pageHeight) && pageHeight > NOTE_SIZE) {
      top = Math.min(top, pageHeight - NOTE_SIZE - 8);
    }
    return {
      pageIndex,
      rects: [[NOTE_MARGIN, top, NOTE_MARGIN + NOTE_SIZE, top + NOTE_SIZE]],
    };
  }

  function annotation({ key, anchor, comment, color = NOTE_COLOR }) {
    if (!key || !String(key).trim()) throw new Error("缺少 PDF 笔记标识。");
    const text = String(comment ?? "").replace(/\r\n/g, "\n").trim();
    if (!text) throw new Error("这条回答还没有可保存的内容。");
    const position = notePosition(anchor);
    let sortIndex = String(anchor.sortIndex || "");
    if (!/^\d{5}\|\d{6}\|\d{5}$/.test(sortIndex)) {
      const pageHeight = Number(anchor.pageHeight);
      const top = Number.isFinite(pageHeight) && pageHeight > 0
        ? Math.max(0, Math.floor(pageHeight - position.rects[0][3]))
        : 0;
      sortIndex = [pad(position.pageIndex, 5), pad(0, 6), pad(top, 5)].join("|");
    }
    return {
      key: String(key).trim(),
      type: "note",
      isExternal: false,
      color,
      comment: text,
      pageLabel: String(anchor.pageLabel || ""),
      sortIndex,
      position,
      tags: [],
    };
  }

  function markerComment(title) {
    return escapeHTML("条目笔记：" + (String(title || "").trim() || "AI 回答"));
  }

  return { escapeHTML, titleFrom, build, plainText, mathToText, notePosition, annotation, markerComment };
})();
