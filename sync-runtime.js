#!/usr/bin/env node
/** 将 modelDiff-standalone.html 中的 reportRuntime() 同步到 modeldiff-cli.js 的 REPORT_RUNTIME，保证两端报告渲染一致。 */
"use strict";
const fs = require("fs");
const path = require("path");
const dir = __dirname;
const html = fs.readFileSync(path.join(dir, "modelDiff-standalone.html"), "utf8");
const start = html.indexOf("function reportRuntime(){");
if (start < 0) throw new Error("未找到 reportRuntime()");
let depth = 0, end = -1;
for (let i = html.indexOf("{", start); i < html.length; i++) {
  if (html[i] === "{") depth++;
  else if (html[i] === "}") { depth--; if (depth === 0) { end = i + 1; break; } }
}
if (end < 0) throw new Error("reportRuntime() 括号不匹配");
const fn = html.slice(start, end);
if (/<\/script>/i.test(fn)) throw new Error("reportRuntime() 含 </script>，请转义后再同步");
const cliPath = path.join(dir, "modeldiff-cli.js");
const cli = fs.readFileSync(cliPath, "utf8");
if (!/^const REPORT_RUNTIME = ".*";$/m.test(cli)) throw new Error("未找到 REPORT_RUNTIME 定义");
fs.writeFileSync(cliPath, cli.replace(/^const REPORT_RUNTIME = ".*";$/m, "const REPORT_RUNTIME = " + JSON.stringify(fn) + ";"));
console.log("[sync-runtime] 已同步 reportRuntime() -> modeldiff-cli.js (" + fn.length + " chars)");
