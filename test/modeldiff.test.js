"use strict";
// 零依赖回归测试：node --test test/modeldiff.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const CLI = path.join(ROOT, "modeldiff-cli.js");
const HTML = path.join(ROOT, "modelDiff-standalone.html");
const EX = path.join(ROOT, "examples");
const V1 = path.join(EX, "modelDiff_v1.slx");
const V2 = path.join(EX, "modelDiff_v2.slx");

function runCli(args, cwd) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: cwd || ROOT, encoding: "utf8", timeout: 60000
  });
}
function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), "modeldiff-test-")); }
function loadCore() {
  let src = fs.readFileSync(CLI, "utf8");
  src = src.replace(/\ntry\s*\{\s*process\.exitCode\s*=\s*main\(\);\s*\}\s*catch[\s\S]*$/, "\n");
  const sandbox = { require, console, process, Buffer, setTimeout, clearTimeout, __dirname: ROOT, __filename: CLI };
  vm.createContext(sandbox);
  vm.runInContext(src + "\n;globalThis.__api={VERSION,propsChanged,makeModel,parseModelBuffer,computeDiff,evaluateGate,buildJUnit,buildMarkdownSummary,buildHtmlReport};", sandbox);
  return sandbox.__api;
}
function extractFn(src, marker) {
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `未找到函数 ${marker}`);
  let depth = 0, end = -1;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  assert.ok(end > start, `函数括号未闭合 ${marker}`);
  return src.slice(start, end);
}
const CORE = loadCore();

// 用最小 DOM 桩在 Node 中直接执行导出报告的内联运行时，验证真实渲染结果
function renderReport(html) {
  const els = new Map();
  const mkEl = () => ({
    textContent: "", innerHTML: "", style: {}, dataset: {}, checked: false, value: "",
    classList: { toggle() {}, add() {}, remove() {} },
    querySelectorAll: () => [], querySelector: () => null,
    addEventListener() {}, scrollIntoView() {}, focus() {},
    getBoundingClientRect: () => ({ width: 900, height: 540, left: 0, top: 0 })
  });
  const document = { getElementById(id) { if (!els.has(id)) els.set(id, mkEl()); return els.get(id); } };
  const payload = html.match(/<script type="application\/json" id="mddiff-data">([\s\S]*?)<\/script>/);
  assert.ok(payload, "报告缺少内嵌数据");
  document.getElementById("mddiff-data").textContent = payload[1];
  const window = { addEventListener() {}, innerWidth: 1200, innerHeight: 800 };
  const CSS = { escape: s => String(s) };
  const cli = fs.readFileSync(CLI, "utf8");
  const runtime = JSON.parse(cli.match(/^const REPORT_RUNTIME = (".*");$/m)[1]);
  new Function("document", "window", "CSS", runtime + "\nreportRuntime();")(document, window, CSS);
  return { els, svg: document.getElementById("svgCanvas").innerHTML };
}

test("版本号与帮助信息", () => {
  const v = runCli(["--version"]);
  assert.equal(v.status, 0);
  assert.equal(v.stdout.trim(), "modelDiff CLI v" + CORE.VERSION);
  const h = runCli(["--help"]);
  assert.equal(h.status, 0);
  for (const k of ["--base", "--git", "--junit", "--markdown-summary", "--version", "--ignore-layout"])
    assert.ok(h.stdout.includes(k), `帮助缺少 ${k}`);
});

test("参数缺失返回退出码 2", () => {
  const r = runCli([]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /请指定 --base 与 --compare/);
});

test("propsChanged 数值归一化与语义比较", () => {
  const cases = [
    ["2", "2.0", false], [" 3 ", "3", false], ["0.1", "0.10000000000001", false],
    ["1e-3", "0.001", false], ["+5", "5", false],
    ["2", "5", true], ["Gain", "Gain2", true], ["", "0", true], ["abc", "abc", false]
  ];
  for (const [a, b, expect] of cases)
    assert.equal(CORE.propsChanged(a, b), expect, `${a} vs ${b}`);
});

test("成对模型解析可信度与差分统计", () => {
  const base = CORE.parseModelBuffer(fs.readFileSync(V1), "v1.slx");
  const cmp = CORE.parseModelBuffer(fs.readFileSync(V2), "v2.slx");
  assert.equal(base.diag.confidence, 100);
  assert.equal(cmp.diag.confidence, 100);
  assert.match(base.diag.release, /R20\d\d[a-b]/);
  const diff = CORE.computeDiff(base, cmp, { ignoreLayout: true });
  assert.equal(JSON.stringify(diff.stats), JSON.stringify({ add: 9, del: 5, chg: 2, same: 73 }));
  assert.equal(diff.renames.length, 0, "信号线 SID 复用不应误报重命名");
  assert.equal(diff.warnings.length, 0);
  const kp = diff.items.find(i => i.path === "<root>/Kp");
  assert.equal(kp.status, "chg");
  assert.equal(JSON.stringify(kp.propDiffs.map(p => [p.k, p.old, p.new])), JSON.stringify([["Gain", "2", "5"]]));
  const ann = diff.items.find(i => i.category === "annotation");
  assert.equal(ann.name, "v2: tuned gains + output clamp", "注释文本应被解析");
});

test("--ignore-layout 忽略坐标与 SID，但保留外观/参数变更", () => {
  const mk = (pos, font, gain) => {
    const m = CORE.makeModel("m.slx");
    const e = { id: "<root>/K|1", parent: "<root>", path: "<root>/K", name: "K", type: "Gain",
      category: "block", sid: "1", props: { Position: pos, SID: "1", FontSize: font, Gain: gain } };
    m.entities.set(e.id, e);
    return m;
  };
  const a = mk("[10 10 70 40]", "10", "2");
  const b = mk("[50 60 110 90]", "14", "2.0");
  const d = CORE.computeDiff(a, b, { ignoreLayout: true });
  assert.equal(d.stats.chg, 1, "仅 FontSize 变化应被识别");
  assert.equal(d.stats.same, 0);
  assert.equal(d.items[0].propDiffs.length, 1);
  assert.equal(d.items[0].propDiffs[0].k, "FontSize");
  const d2 = CORE.computeDiff(a, b, { ignoreLayout: false });
  assert.equal(d2.stats.chg, 1);
  assert.equal(d2.items[0].propDiffs.length, 2, "不忽略布局时 Position 与 FontSize 都应计入");
});

test("同模型对比零变更，不忽略布局仍零变更", () => {
  const a = CORE.parseModelBuffer(fs.readFileSync(V1), "a.slx");
  const b = CORE.parseModelBuffer(fs.readFileSync(V1), "b.slx");
  const diff = CORE.computeDiff(a, b, { ignoreLayout: false });
  assert.equal(diff.stats.add + diff.stats.del + diff.stats.chg, 0);
  assert.equal(diff.stats.same, a.entities.size);
});

test("输出全套产物：HTML / JSON / JUnit / Markdown 摘要", () => {
  const d = tmpdir();
  const r = runCli(["--base", V1, "--compare", V2, "--ignore-layout", "--summary",
    "--out", path.join(d, "r.html"), "--json", path.join(d, "d.json"),
    "--junit", path.join(d, "j.xml"), "--markdown-summary", path.join(d, "s.md"),
    "--min-confidence", "80", "--max-add", "20"]);
  assert.equal(r.status, 0, r.stderr);
  const html = fs.readFileSync(path.join(d, "r.html"), "utf8");
  const json = JSON.parse(fs.readFileSync(path.join(d, "d.json"), "utf8"));
  const junit = fs.readFileSync(path.join(d, "j.xml"), "utf8");
  const md = fs.readFileSync(path.join(d, "s.md"), "utf8");
  assert.ok(html.includes("modelDiff v" + CORE.VERSION));
  assert.ok(html.includes("v2: tuned gains + output clamp"));
  assert.ok(html.includes("对发生冲突的删除态做最小避让"));
  assert.ok(html.includes('id="mddiff-data"'));
  assert.equal(json.length, 1);
  assert.deepEqual(json[0].stats, { add: 9, del: 5, chg: 2, same: 73 });
  assert.match(junit, /failures="0"/);
  assert.match(junit, /<system-out>/);
  assert.ok(!junit.includes("<failure"));
  assert.match(md, /门禁：通过/);
  assert.match(md, /\| 修改 \| `<root>\/Kp` \| Gain: 2 → 5 \|/);
  assert.match(md, /v2: tuned gains \+ output clamp/);
  fs.rmSync(d, { recursive: true, force: true });
});

test("门禁阈值与 JUnit 一致性", () => {
  const d = tmpdir();
  const j = path.join(d, "j.xml");
  const r = runCli(["--base", V1, "--compare", V2, "--ignore-layout", "--max-add", "3", "--junit", j]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /变更数量超过阈值/);
  assert.match(fs.readFileSync(j, "utf8"), /failures="1"/);
  fs.rmSync(d, { recursive: true, force: true });
});

test("门禁：fail-on-change 与可信度阈值", () => {
  const d = tmpdir();
  const same = runCli(["--base", V1, "--compare", V1, "--fail-on-change", "--ignore-layout",
    "--junit", path.join(d, "same.xml")]);
  assert.equal(same.status, 0);
  assert.match(fs.readFileSync(path.join(d, "same.xml"), "utf8"), /failures="0"/);
  const low = runCli(["--base", V1, "--compare", V2, "--min-confidence", "101"]);
  assert.equal(low.status, 3);
  assert.match(low.stderr, /解析可信度低于/);
  fs.rmSync(d, { recursive: true, force: true });
});

test("--hide-unchanged 默认隐藏未变对象且可切换", () => {
  const d = tmpdir();
  runCli(["--base", V1, "--compare", V2, "--ignore-layout", "--out", path.join(d, "all.html")]);
  runCli(["--base", V1, "--compare", V2, "--ignore-layout", "--hide-unchanged", "--out", path.join(d, "chg.html")]);
  const all = renderReport(fs.readFileSync(path.join(d, "all.html"), "utf8"));
  const chg = renderReport(fs.readFileSync(path.join(d, "chg.html"), "utf8"));
  assert.equal(all.els.get("chkDiffOnly").checked, false);
  assert.equal(chg.els.get("chkDiffOnly").checked, true);
  const nodes = s => (s.match(/data-id="/g) || []).length;
  assert.ok(nodes(chg.svg) > 0, "仍应渲染变更对象");
  assert.ok(nodes(chg.svg) < nodes(all.svg), `隐藏后节点应减少：${nodes(chg.svg)} vs ${nodes(all.svg)}`);
  fs.rmSync(d, { recursive: true, force: true });
});

test("报告渲染：删除态与新增态冲突时最小避让，无模块矩形重叠", () => {
  const rt = fs.readFileSync(HTML, "utf8");
  const data = JSON.parse(fs.readFileSync(path.join(EX, "report-fixed.html"), "utf8")
    .match(/<script type="application\/json" id="mddiff-data">([\s\S]*?)<\/script>/)[1]);
  const parsePos = new Function(extractFn(rt, "function parsePos(props){") + ";return parsePos;")();
  const isContainer = e => !!e && /SubSystem|Chart/i.test(e.type);
  const layout = new Function("parsePos", "isContainer", extractFn(rt, "function layout(entries){") + ";return layout;")(parsePos, isContainer);
  const nodes = layout(data.sections[0].entities.filter(e => e.parent === "<root>")).nodes.filter(n => n.e.category !== "line");
  let overlaps = 0;
  for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
    const a = nodes[i], b = nodes[j];
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (ox > 0 && oy > 0) { overlaps++; assert.fail(`矩形重叠 ${a.e.name} <-> ${b.e.name} ${ox.toFixed(0)}x${oy.toFixed(0)}`); }
  }
  assert.equal(overlaps, 0);
});

test("独立版 HTML 内联脚本语法有效且报告运行时与 CLI 同步", () => {
  const rt = fs.readFileSync(HTML, "utf8");
  assert.ok(rt.includes("modelDiff v" + CORE.VERSION));
  const scripts = [...rt.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m => m[1]).filter(s => s.trim());
  assert.ok(scripts.length > 0);
  for (const s of scripts) assert.doesNotThrow(() => new Function(s), "内联脚本存在语法错误");
  const cli = fs.readFileSync(CLI, "utf8");
  const runtime = extractFn(rt, "function reportRuntime(){");
  const m = cli.match(/^const REPORT_RUNTIME = (".*");$/m);
  assert.ok(m, "CLI 缺少 REPORT_RUNTIME");
  assert.equal(JSON.parse(m[1]), runtime, "CLI 的 REPORT_RUNTIME 应与独立版一致");
  assert.equal(extractFn(fs.readFileSync(CLI, "utf8"), "function parseMdlText(text,model){"),
    extractFn(rt, "function parseMdlText(text,model){"), "两端 .mdl 解析器应保持一致");
});

test(".mdl 文本模型差分", () => {
  const d = tmpdir();
  const m1 = ["Model {", "  Name \"m\"", "}",
    "Block {", "  BlockType \"Gain\"", "  Name \"K\"", "  SID \"1\"", "  Gain \"2\"", "}", ""].join("\n");
  const m2 = m1.replace('Gain "2"', 'Gain "7"') + "Annotation {\n  Text \"changed gain\"\n  SID \"9\"\n}\n";
  const f1 = path.join(d, "a.mdl"), f2 = path.join(d, "b.mdl");
  fs.writeFileSync(f1, m1); fs.writeFileSync(f2, m2);
  const r = runCli(["--base", f1, "--compare", f2, "--json", path.join(d, "d.json")]);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(fs.readFileSync(path.join(d, "d.json"), "utf8"))[0];
  assert.equal(j.diag.mode, "mdl");
  assert.equal(j.stats.chg, 1);
  assert.equal(j.stats.add, 1);
  assert.ok(j.items.some(i => i.propDiffs.some(p => p.k === "Gain" && p.old === "2" && p.new === "7")));
  fs.rmSync(d, { recursive: true, force: true });
});

test("--git 模式：新增 / 重命名 / 无变更模型", () => {
  const d = tmpdir();
  const run = (args) => spawnSync("git", args, { cwd: d, encoding: "utf8" });
  assert.equal(run(["init", "-q", "-b", "main"]).status, 0);
  run(["config", "user.name", "test"]);
  run(["config", "user.email", "t@t.com"]);
  fs.copyFileSync(V1, path.join(d, "a.slx"));
  run(["add", "."]); run(["commit", "-qm", "base"]); run(["tag", "base"]);
  // 场景 1：新增模型
  fs.copyFileSync(V2, path.join(d, "b.slx"));
  run(["add", "."]); run(["commit", "-qm", "add b"]);
  let r = runCli(["--git", "--git-base", "base", "--git-head", "HEAD", "--ignore-layout",
    "--json", path.join(d, "add.json"), "--junit", path.join(d, "add.xml")], d);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stderr.includes("fatal:"));
  const add = JSON.parse(fs.readFileSync(path.join(d, "add.json"), "utf8"));
  assert.equal(add.length, 1);
  assert.equal(add[0].file, "b.slx");
  assert.equal(add[0].stats.add, 84, "空模型基线时 v2 的全部 84 个实体计为新增");
  assert.match(fs.readFileSync(path.join(d, "add.xml"), "utf8"), /failures="0"/);
  // 场景 2：无模型变更
  r = runCli(["--git", "--git-base", "HEAD", "--git-head", "HEAD", "--markdown-summary", path.join(d, "none.md")], d);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(path.join(d, "none.md"), "utf8"), /无模型变更/);
  // 场景 3：模型文件重命名
  run(["mv", "a.slx", "renamed.slx"]); run(["add", "-A"]); run(["commit", "-qm", "rename"]);
  r = runCli(["--git", "--git-base", "HEAD~1", "--git-head", "HEAD", "--ignore-layout"], d);
  assert.equal(r.status, 0, r.stderr);
  // 场景 4：多个模型同时变更，报告支持多模型切换
  fs.copyFileSync(V2, path.join(d, "c.slx"));
  fs.copyFileSync(V2, path.join(d, "renamed.slx"));
  run(["add", "-A"]); run(["commit", "-qm", "multi"]);
  r = runCli(["--git", "--git-base", "HEAD~1", "--git-head", "HEAD", "--ignore-layout",
    "--out", path.join(d, "multi.html"), "--json", path.join(d, "multi.json")], d);
  assert.equal(r.status, 0, r.stderr);
  const multi = JSON.parse(fs.readFileSync(path.join(d, "multi.json"), "utf8"));
  assert.equal(multi.length, 2);
  const modified = multi.find(x => x.file === "renamed.slx");
  const added = multi.find(x => x.file === "c.slx");
  assert.equal(modified.stats.chg, 2, "修改模型应检出 2 项参数变更");
  assert.equal(modified.stats.del, 5);
  assert.equal(added.stats.add, 84, "新增模型应全部计为新增");
  const report = renderReport(fs.readFileSync(path.join(d, "multi.html"), "utf8"));
  assert.ok(report.els.get("selModel").innerHTML.includes("c.slx"));
  assert.ok(report.svg.includes('data-id="'));
  fs.rmSync(d, { recursive: true, force: true });
});
