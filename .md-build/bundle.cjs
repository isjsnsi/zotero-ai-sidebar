const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
process.chdir(__dirname);

const languages = [
  "python", "javascript", "typescript", "json", "bash", "powershell", "sql",
  "c", "cpp", "csharp", "java", "go", "rust", "r", "matlab", "yaml", "css",
  "xml", "latex", "diff", "markdown", "kotlin", "ruby", "php", "lua",
];
const out = "../addon/vendor";
const result = esbuild.buildSync({
  absWorkingDir: __dirname, stdin: { resolveDir: __dirname, contents: [
    'import MarkdownIt from "markdown-it";',
    'import katex from "katex";',
    'import hljs from "highlight.js/lib/core";',
    ...languages.map(lang => 'hljs.registerLanguage("' + lang + '", require("highlight.js/lib/languages/' + lang + '"));'),
    'export { MarkdownIt, katex, hljs };',
  ].join("\n") },
  bundle: true, minify: true, platform: "browser", format: "iife",
  globalName: "ZoteroMarkdown", outfile: out + "/markdown.js", metafile: true,
});
const packages = new Set(Object.keys(result.metafile.inputs)
  .filter(file => file.startsWith("node_modules/")).map(file => file.split("/")[1]));
const notices = [...packages].sort().map(name => {
  const dir = path.join("node_modules", name);
  const license = fs.readdirSync(dir).find(file => file.startsWith("LICENSE"));
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, "package.json")));
  return name + " " + version + "\n" + fs.readFileSync(path.join(dir, license), "utf8");
});
fs.writeFileSync(out + "/LICENSES.txt", notices.join("\n\n"));

