const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadMarkdown() {
  const ctx = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../addon/vendor/markdown.js"), "utf8"), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../addon/markdown.js"), "utf8"), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../addon/notes.js"), "utf8"), ctx);
  return ctx;
}

test("note HTML renders headings, lists, tables and links while escaping raw markup", () => {
  const { renderMarkdownNote } = loadMarkdown();
  const html = renderMarkdownNote("# 标题\n\n**加粗** 与 <img src=x onerror=alert(1)>\n\n- 一\n- 二\n\n| A | B |\n|---|:---:|\n| 1 | 2 |\n\n[安全链接](https://example.com/a?b=1&c=2)");
  assert.match(html, /<h1>标题<\/h1>/);
  assert.match(html, /<strong>加粗<\/strong>/);
  assert.equal(html.includes("<img"), false);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<ul><li>一<\/li><li>二<\/li><\/ul>/);
  assert.match(html, /<th style="text-align:center">B<\/th>/);
  assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2">安全链接<\/a>/);
});

test("note HTML stores formulas in Zotero's native math markup and never emits active script content", () => {
  const { renderMarkdownNote } = loadMarkdown();
  const html = renderMarkdownNote("行内 $x^2$ 与 \\(y\\)\n\n$$\n\\frac{a}{b} <b>\n$$\n\n\\[z\\]\n\n```math\na^2+b^2\n```\n\n```\n<script>alert(1)</script>\n```\n\n<div onclick=x>raw</div>");
  assert.match(html, /<span class="math">\$x\^2\$<\/span>/);
  assert.match(html, /<span class="math">\$y\$<\/span>/);
  assert.match(html, /<pre class="math">\$\$\\frac\{a\}\{b\} &lt;b&gt;\$\$<\/pre>/);
  assert.match(html, /<pre class="math">\$\$z\$\$<\/pre>/);
  assert.match(html, /<pre class="math">\$\$a\^2\+b\^2\$\$<\/pre>/);
  assert.match(html, /<pre><code>&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("<div onclick"), false);
  assert.match(html, /&lt;div onclick=x&gt;raw&lt;\/div&gt;/);
});

test("note builder adds a title, keeps existing headings and falls back to escaped text", () => {
  const ctx = loadMarkdown();
  const notes = ctx.SidebarNotes;
  const render = ctx.renderMarkdownNote;
  const plain = notes.build("## 方法\n\n内容", render);
  assert.equal(plain.title, "方法");
  assert.match(plain.html, /^<div data-schema-version="9"><h2>方法<\/h2><p>内容<\/p><\/div>$/);
  const titled = notes.build("[论文笔记](https://x.test/a) 的第一行\n\n正文 <b>不是标签</b>", render);
  assert.equal(titled.title, "论文笔记 的第一行");
  assert.match(titled.html, /^<div data-schema-version="9"><h1>论文笔记 的第一行<\/h1>/);
  assert.match(titled.html, /&lt;b&gt;不是标签&lt;\/b&gt;/);
  const fallback = notes.build("没有标题\n第二行", () => { throw new Error("boom"); });
  assert.equal(fallback.html, '<div data-schema-version="9"><h1>没有标题</h1><p>没有标题<br>第二行</p></div>');
  assert.throws(() => notes.build("   ", render), /还没有可保存/);
  assert.equal(notes.titleFrom("   "), "AI 回答");
});

test("PDF note plain text keeps readable structure without markdown markup", () => {
  const ctx = loadMarkdown();
  const notes = ctx.SidebarNotes;
  const text = notes.plainText(
    "# 方法\n\n- 一\n- 二\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n**加粗** 与 <tag> 以及 a & b\n\n```\nline1\nline2\n```",
    ctx.renderMarkdownNote
  );
  assert.match(text, /^方法\n/);
  assert.match(text, /- 一\n- 二/);
  assert.match(text, /A\tB\n+1\t2/);
  assert.ok(text.includes("加粗 与 &lt;tag&gt; 以及 a &amp; b") === false, "plain text should decode rendered entities");
  assert.ok(text.includes("加粗 与 <tag> 以及 a & b"));
  assert.match(text, /line1\nline2/);
  assert.equal(text.includes("**"), false);
  assert.throws(() => notes.plainText("  ", ctx.renderMarkdownNote), /还没有可保存/);
  assert.equal(notes.plainText("纯文本\n第二行", () => { throw new Error("boom"); }), "纯文本\n第二行");
});

test("PDF note plain text converts LaTeX formulas into readable linear math", () => {
  const ctx = loadMarkdown();
  const notes = ctx.SidebarNotes;
  const text = notes.plainText([
    "行内 $x^2 + \\frac{a}{b}$ 与 $\\alpha_i$。",
    "",
    "$$L_{pixel}^{irm}=\\frac{1}{HW}\\big\\|L_{ir}(I_{fr})\\big\\|_1 \\tag{6}$$",
    "",
    "\\[",
    "\\begin{aligned}",
    "L_{sim}^{irm} &= 1 - SSIM(I_{ir} \\circ I_f, I_{ir} \\circ I_{ir}) \\\\",
    "L_{back} &= 2 - (SSIM(I_f, I_{ir}) + SSIM(I_f, I_{vi}))",
    "\\end{aligned}",
    "\\]",
    "",
    "$$\\sum_{i=1}^{n} \\alpha_i \\le \\int_0^1 f(t)\\,dt$$",
    "",
    "```",
    "a+b",
    "```",
  ].join("\n"), ctx.renderMarkdownNote);
  assert.ok(text.includes("行内 x^2 + a/b 与 α_i。"));
  assert.ok(text.includes("L_pixel^irm = 1/HW ∥ L_ir(I_fr)∥_1 (6)"));
  assert.ok(text.includes("L_sim^irm = 1 - SSIM(I_ir∘I_f, I_ir∘I_ir)\nL_back = 2 - (SSIM(I_f, I_ir) + SSIM(I_f, I_vi))"));
  assert.ok(text.includes("∑_(i = 1)^n α_i ≤ ∫_0^1 f(t) dt"));
  for (const raw of ["$$", "\\[", "\\]", "\\frac", "\\begin", "\\end", "\\tag", "\\sum", "\\int"]) {
    assert.equal(text.includes(raw), false, "plain note text should not keep raw LaTeX: " + raw);
  }
  assert.ok(text.includes("\na+b"), "code blocks stay untouched");
  assert.equal(notes.mathToText("\\hat{y} + \\sqrt{x_1}"), "y\u0302 + √(x_1)");
  assert.equal(notes.mathToText("\\frac{", true), "\\frac{", "unparseable formulas fall back to their source");
});

test("PDF note placement puts the note icon in the page margin beside the selection", () => {
  const { SidebarNotes: notes } = loadMarkdown();
  const selected = notes.notePosition({ pageIndex: 4, rects: [[320, 180, 560, 195]], pageHeight: 842 });
  assert.deepEqual(JSON.parse(JSON.stringify(selected)), { pageIndex: 4, rects: [[14, 180, 36, 202]] });
  const fallback = notes.notePosition({ pageIndex: 2, rects: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(fallback)), { pageIndex: 2, rects: [[14, 48, 36, 70]] });
  const clamped = notes.notePosition({ pageIndex: 0, rects: [[100, 830, 200, 840]], pageHeight: 842 });
  assert.deepEqual(JSON.parse(JSON.stringify(clamped)), { pageIndex: 0, rects: [[14, 812, 36, 834]] });
  assert.throws(() => notes.notePosition({}), /找不到这条回答在 PDF 中的位置/);
});

test("PDF note annotation carries a note payload with a valid sort index", () => {
  const { SidebarNotes: notes } = loadMarkdown();
  const fromSelection = notes.annotation({
    key: "ABCD2345",
    anchor: {
      pageIndex: 4,
      pageLabel: "7791",
      sortIndex: "00004|004019|00401",
      rects: [[320, 180, 560, 195]],
      pageHeight: 842,
    },
    comment: "回答正文",
  });
  assert.equal(fromSelection.key, "ABCD2345");
  assert.equal(fromSelection.type, "note");
  assert.equal(fromSelection.color, "#ffd400");
  assert.equal(fromSelection.comment, "回答正文");
  assert.equal(fromSelection.pageLabel, "7791");
  assert.equal(fromSelection.sortIndex, "00004|004019|00401");
  assert.deepEqual(JSON.parse(JSON.stringify(fromSelection.position)), {
    pageIndex: 4,
    rects: [[14, 180, 36, 202]],
  });
  const fromPage = notes.annotation({
    key: "EFGH6789",
    anchor: { pageIndex: 2, pageLabel: "7789", rects: [], pageHeight: 842 },
    comment: "第一行\r\n\r\n第二行",
  });
  assert.equal(fromPage.sortIndex, "00002|000000|00772");
  assert.equal(fromPage.comment, "第一行\n\n第二行");
  assert.throws(() => notes.annotation({ key: "", anchor: { pageIndex: 0 }, comment: "x" }), /缺少 PDF 笔记标识/);
  assert.throws(() => notes.annotation({ key: "K", anchor: { pageIndex: 0 }, comment: "  " }), /还没有可保存/);
});

test("PDF marker comment carries the linked note title as escaped text", () => {
  const { SidebarNotes: notes } = loadMarkdown();
  assert.equal(notes.markerComment("示例论文网络结构"), "条目笔记：示例论文网络结构");
  assert.equal(notes.markerComment("A <b> & B"), "条目笔记：A &lt;b&gt; &amp; B");
  assert.equal(notes.markerComment("   "), "条目笔记：AI 回答");
});
