const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const addon = path.join(root, "addon");
const manifest = JSON.parse(fs.readFileSync(path.join(addon, "manifest.json"), "utf8"));

test("manifest.json is the single source of the addon version", () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  const changelog = fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const heading = new RegExp("^## " + manifest.version.replace(/\./g, "\\.") + "(?:\\s|$)", "m");
  assert.match(changelog, heading, "CHANGELOG.md 缺少当前版本的条目");
  for (const file of fs.readdirSync(addon).filter(name => name.endsWith(".js"))) {
    const text = fs.readFileSync(path.join(addon, file), "utf8");
    assert.equal(/["'`]\d+\.\d+\.\d+["'`]/.test(text), false, file + " 仍硬编码版本号");
  }
  for (const file of ["bootstrap.js", "health.js", "codex.js"]) {
    assert.match(fs.readFileSync(path.join(addon, file), "utf8"), /aiSidebarVersion/,
      file + " 应从 aiSidebarVersion 读取版本号");
  }
});
