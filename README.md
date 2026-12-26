<div align="center">

<img src="docs/banner.svg" alt="modelDiff" width="920"/>

**让每一次 Simulink 模型改动，都看得清清楚楚。**

[![version](https://img.shields.io/badge/version-v1.0.3-38bdf8)](../../releases)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2018-339933)](https://nodejs.org)
[![deps](https://img.shields.io/badge/npm%20依赖-0-orange)](#快速开始)
[![tests](https://img.shields.io/badge/tests-14%2F14-passing-brightgreen)](#回归测试)
[![MATLAB](https://img.shields.io/badge/MATLAB-R2024b%20实测-ec6728)](#回归测试)

`npm install` 不存在，`pip install` 不需要 —— 下载即用。

</div>

---

## 🎬 它解决什么问题

`.slx` 是个 ZIP 包，`.mdl` 是私有语法 —— 在 Git 里看模型 diff，你只能看到一坨 `Binary files differ`。改了哪个模块？哪个参数从多少变成多少？删了哪条线？统统不知道。

**modelDiff 把模型包拆开、逐实体对比，再用一张交互式报告把答案摆在你面前**：

- 模块、信号线、注释、Stateflow、配置参数，五类实体全覆盖
- 按 SID 识别重命名：改了名字的模块不会被报成"一删一增"
- 数值归一化：`2` 和 `2.0`、`0.1` 和 `0.10000000000001` 不会制造假差异
- 报告按 `.slx` 原始坐标 1:1 还原画布，和你 Simulink 里看到的布局一致

## 📊 报告长什么样

<div align="center">
<img src="docs/report-preview.svg" alt="差分报告示意（基于 examples 双版本真实数据绘制）" width="920"/>
</div>

报告画布配色一句话记住：**绿=新增，红虚线=删除，黄=有变更（双击下钻子层），灰=没动的上下文**。工具栏「仅显示变更」一键隐藏灰色背景，`--hide-unchanged` 则在生成时就剔除。删除态与新增态位置冲突时自动避让，不会叠在一起看不清。

配套产物四件套：**HTML 交互报告**（人看）、**JSON diff**（机器读）、**JUnit XML**（MR 测试视图）、**Markdown 摘要**（MR 评论）。

## 🔀 工作原理

<div align="center">
<img src="docs/workflow.svg" alt="modelDiff 工作流程" width="920"/>
</div>

## 🚀 快速开始

### 两个模型对比

```bash
node modeldiff-cli.js --base model_v1.slx --compare model_v2.slx \
  --ignore-layout \
  --out report.html --json diff.json --junit junit.xml \
  --markdown-summary summary.md \
  --summary --min-confidence 80
```

终端立刻给出答案：

```
[modelDiff] 共对比 1 个模型 ｜ 新增 9 · 删除 5 · 修改 2 · 未变 73
  修改 <root>/Kp  Gain: 2 → 5
  修改 <root>/Controller/CtrlGain  Gain: 3 → 4
```

### Git 模式：让 MR 自动说人话

```bash
node modeldiff-cli.js --git --git-base main --git-head HEAD --ignore-layout
```

自动找出两个 ref 之间变更过的模型文件逐一对比 —— 新增、重命名的 `.slx` 也能正确处理（新增按空基线算）。

### 浏览器版：双击即用

打开 `modelDiff-standalone.html`，拖入两个模型文件就能比；内置演示模型可以先玩再接真数据。也支持 Git 仓库直读对比（Chromium 系浏览器 + loose objects 仓库；执行过 `git gc` 的仓库请用 CLI）。

## 🚦 CI 门禁

退出码设计得很"老实"，JUnit 结果和门禁判定永远一致 —— 阈值内的变更不会把 MR 测试视图染红：

| 退出码 | 含义 |
|:---:|---|
| `0` | 通过（允许范围内的变更也算通过） |
| `1` | 变更数量超阈值，或 `--fail-on-change` 且检测到变更 |
| `2` | 运行错误（文件缺失、解析失败） |
| `3` | 解析可信度低于 `--min-confidence` |

把 `.gitlab-ci.example.yml` 复制为 `.gitlab-ci.yml`，MR 一开，基线对比、测试视图、评论摘要全自动：

```yaml
model_diff:
  stage: test
  image: node:20
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - node modeldiff-cli.js --git --ignore-layout
      --junit artifacts/modeldiff-junit.xml
      --markdown-summary artifacts/summary.md
      --min-confidence 80
  artifacts:
    when: always
    paths: [artifacts/]
    reports:
      junit: artifacts/modeldiff-junit.xml
```

> 💡 CI 里永远带上 `--ignore-layout`：挪了挪模块位置这种纯排版调整，不该把你的 MR 拦下来。它只忽略坐标类属性，字体、颜色的真实变更照样会被揪出来。

## 🧪 回归测试

```bash
node --test test/modeldiff.test.js
```

14 项测试全程零依赖，覆盖参数解析、数值归一化、成对/同模型差分、四种产物、门禁与 JUnit 一致性、删除态避让、`.mdl` 文本解析、`--git` 新增/重命名场景。`examples/` 里放着 MATLAB R2024b 真实建模产出的双版本模型和对应报告，随时可复现验证。

## 📦 目录导览

| 文件 | 一句话 |
|---|---|
| `modeldiff-cli.js` | CLI，CI 的主力 |
| `modelDiff-standalone.html` | 浏览器版，双击即用 |
| `.gitlab-ci.example.yml` | CI 接入模板（MR 基线对比 / 成对对比 / MR 评论三种变体） |
| `sync-runtime.js` | 报告运行时双端同步器，防止 CLI 与 HTML 版渲染分叉 |
| `test/` · `examples/` · `docs/` | 测试、样例、图片资产 |

**开发约定**：CLI 与独立版共享同一套解析/差分/报告核心；改动报告渲染后执行 `node sync-runtime.js` 同步，再跑测试确认两端一致。版本号更新点：CLI `VERSION` 常量、独立版 `<title>` 与报告 `meta`。

## 🗺️ 已知边界

- 浏览器版 Git 直读仅支持 Chromium 系 + loose objects 仓库（`git gc` 后失效）
- 新增对象的差异明细不展开全部属性（注释文本除外）
- 超大仓库的 CI 建议按需 fetch 基线 SHA，别全量 `GIT_DEPTH: "0"`

## 🏷️ 版本史

| 版本 | 亮点 |
|---|---|
| [v1.0.3](../../tree/v1.0.3) | `.mdl` 解析修正、外观过滤拆分、`node --test` 回归套件 |
| [v1.0.2](../../tree/v1.0.2) | CI 门禁/JUnit 对齐、Git 新增模型崩溃修复、删除态避让 |
| [v1.0.1](../../tree/v1.0.1) | 信号线 SID 复用导致的重命名误报修复 |
| [v1.0.0](../../tree/v1.0.0) | 原始工具包 |

---

<div align="center">

**改模型不用猜，跑一次 diff 就知道。**

</div>
