# modelDiff

Simulink / Stateflow 模型变更差分工具包：解析 `.slx` / `.mdl` 模型包，输出结构化差异报告与 CI 门禁结果。零 npm 依赖，开箱即用。

> 当前版本：v1.0.3

## 组成

| 文件 | 说明 |
|---|---|
| `modeldiff-cli.js` | 命令行版（Node.js ≥ 18，零依赖），适合 GitLab CI 门禁与批量对比 |
| `modelDiff-standalone.html` | 单文件浏览器版，双击即用；支持文件导入与 Git 仓库直读（Chromium 内核浏览器） |
| `.gitlab-ci.example.yml` | GitLab CI 接入示例（MR 基线对比 / 成对对比 / MR 评论三个变体） |
| `sync-runtime.js` | 将独立版 `reportRuntime()` 同步为 CLI 的内嵌报告运行时，保证两端报告一致 |
| `test/modeldiff.test.js` | 零依赖回归测试（`node --test`） |
| `examples/` | MATLAB R2024b 双版本回归模型 + 差分报告样例（HTML / JSON / JUnit） |

## 功能特性

- 解析 `.slx`（ZIP+XML）与 `.mdl`（文本）模型包，含模块、信号线、注释、Stateflow、配置参数五类实体
- 差分维度：新增 / 删除 / 修改 / 未变，支持按 SID 识别重命名
- 数值属性归一化比较（`2` vs `2.0`、`0.1` vs `0.10000000000001` 不误报）
- `--ignore-layout` 只忽略几何布局属性，外观（字体/颜色）变更仍会被检出
- 交互式 HTML 报告：双视图（Base vs Compare）、层级下钻、分类筛选、删除态自动避让、深浅主题
- 产物输出：HTML 报告 / JSON diff / JUnit XML / Markdown 摘要
- CI 门禁：`--fail-on-change`、`--max-add/-del/-chg`、`--min-confidence`，退出码与 JUnit 结果一致

## 快速开始

### CLI 对比两个模型

```bash
node modeldiff-cli.js --base model_v1.slx --compare model_v2.slx \
  --ignore-layout \
  --out report.html --json diff.json --junit junit.xml \
  --markdown-summary summary.md \
  --summary --min-confidence 80
```

输出示例：

```
[modelDiff] 共对比 1 个模型 ｜ 新增 9 · 删除 5 · 修改 2 · 未变 73
  修改 <root>/Kp  Gain: 2 → 5
  修改 <root>/Controller/CtrlGain  Gain: 3 → 4
```

### Git 模式（自动找出两个 ref 间变更的模型文件）

```bash
node modeldiff-cli.js --git --git-base main --git-head HEAD --ignore-layout
```

新增 / 重命名的 `.slx` 文件会按空基线 / 迁移处理，不会崩溃。

### 浏览器版

双击打开 `modelDiff-standalone.html`：

- 导入本地 `.slx` / `.mdl` / `.xml` / `.zip` 文件做对比
- Git 版本对比：选择本地仓库目录 + 两个 ref（需 Chromium 系浏览器的 File System Access API；仓库执行过 `git gc` 打包后该方式不可用，请改用 CLI）
- 内置演示模型，可先体验再接真实数据

## CI 门禁与退出码

| 退出码 | 含义 |
|---|---|
| 0 | 通过（含允许范围内的变更） |
| 1 | 变更数量超阈值 / `--fail-on-change` 且检测到变更 |
| 2 | 运行错误（文件缺失、解析失败等） |
| 3 | 解析可信度低于 `--min-confidence` |

JUnit 输出与门禁判定一致：允许范围内的变更记为 `<system-out>`（不红），超阈值才记 `<failure>`。

### GitLab CI 接入

将 `.gitlab-ci.example.yml` 复制为 `.gitlab-ci.yml`，推荐 MR 基线对比写法：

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

> 建议 CI 中始终带 `--ignore-layout`：纯排版调整（移动模块位置）不应触发门禁。

## 回归测试

```bash
node --test test/modeldiff.test.js
```

覆盖：CLI 参数与版本、数值归一化、成对/同模型差分、四种产物、门禁与 JUnit 一致性、`--hide-unchanged`、删除态避让、`.mdl` 文本解析、`--git` 新增/重命名场景等。

## 开发约定

- `modeldiff-cli.js` 与 `modelDiff-standalone.html` 共享同一套解析/差分/报告核心；改动报告渲染后执行 `node sync-runtime.js` 同步到 CLI，再跑测试确认两端一致
- 版本号更新点：CLI `VERSION` 常量、独立版 `<title>` 与报告 `meta`
- 建议通过 git tag 管理版本（如 `v1.0.3`）

## 已知限制

- 浏览器版 Git 直读仅支持 Chromium 系浏览器 + loose objects 仓库（`git gc` 后失效）
- 新增对象的差异明细不展开全部属性（注释文本除外）
- 大仓库的 CI 建议按需 fetch 基线 SHA，避免 `GIT_DEPTH: "0"` 全量克隆

## 许可

仅供内部工程使用，未附带开源许可证。
