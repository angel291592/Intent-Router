# 参与贡献

[English](CONTRIBUTING.md) | 简体中文

欢迎提 issue 和 pull request。请 fork、开分支、提 PR——没有直推权限。

## 提 issue

请写清楚：你对 agent 说了什么、用的哪个 harness 与模型、它产出了什么、你期望什么。如果有
`IntentSpec` 请一并贴上。**一次"问了本可以自己查到的问题"的运行就是 bug**，值得作为 bug 提——
请附上那个答案本来躺在哪个文件里。如果问题涉及 DeepSeek Harness 插件，也请写明所用 DSH 版本、
是否本地安装，以及问题在宿主（命令/工具/投影）还是浏览器界面。

## PR 会按这些规则审查

**零依赖只适用于 Skill。** `skills/intent-router/` 内不得有任何需要安装的东西：没有
`package.json`、没有 lockfile、没有运行时。评测工具在 `evals/` 下，可以通过 `uv run --with`
使用临时依赖。

**DSH 插件使用宿主原生运行时。** 根目录的 `package.json` 是插件包，不是 Skill 包。插件包不得
引入构建链、安装脚本、运行时依赖、第二份 React，也不得在运行时导入宿主客户端包。Host 代码是
ESM（`index.js` 与 `src/`），浏览器入口是单个 `client.js` 工厂，`files` 白名单不得包含文档、
评测、计划、测试、会话数据或私有材料。插件改动不要修改 DSH 本体、其他插件、任务看板或用户配置。
状态与宿主契约见 [`docs/dsh-plugin.md`](docs/dsh-plugin.md)。

**维护者发版。** 发布标签是固定在已推入 `main` 的提交上的注解标签 `dsh-intent-router@<版本>`。
先用 `scripts/release.mjs build` 核对准确内容，把得到的 `pack-content-sha256:<摘要>` 写进标签
说明，并在 `docs/releases/<标签>.md` 放公开发布说明。推送标签会运行
`.github/workflows/release.yml`：测试并从 Git 原始内容打出该提交的包，通过 npm Trusted
Publishing（OIDC）带来源证明发布，核对公开 npm 包与本次构建完全一致，再用同一压缩包发布
GitHub 正式版。不要使用令牌、强推标签或覆盖 npm 上已有版本。详见
[`docs/dsh-plugin.md`](docs/dsh-plugin.md#automated-releases)。

**插件行为改动需要离线测试和诚实的状态标注。** 请运行 [`docs/dsh-plugin.md`](docs/dsh-plugin.md)
中的语法检查、四个 Node 测试套件与打包 dry-run。未经另行授权，不要把插件安装进真实 DSH
profile、不要调用真实模型、不要做真实安装/卸载，也不要发布版本；没跑过的步骤请记为未验，不要用
替身冒充。用户专属／AI 专属权限划分、仅人类可做的操作登记、回执与核对的内容版本锚点、分叉语义
和双语一致性必须保持；契约被破坏时至少应有一条测试变红。

**Skill 文案里不得出现 harness 专有工具名。** `SKILL.md` 与 `references/` 下除
`harness-compat.md` 之外的所有文件，一律用能力描述（"你的环境提供的任何文件读取、搜索或 shell
能力"），绝不写工具名。在这些文件里写 `Read`、`Grep`、`/skill:` 这类名字，会破坏其余二十五个
harness 的兼容性。

**改了 `SKILL.md` 就必须重跑评测。** 请附上报告。改动 skill 行为却不给出效果证据，是无法审查的；
而且 README 里的数字必须始终可追溯到 `evals/reports/` 下的某份报告。影响交付产物的改动，还应跑
交付对照（`--delivery`）。根目录插件测试不覆盖 Skill 评测；现有 CI 也不运行插件测试，所以请明确
报告本地插件结果，不要把它当成 Skill 证据。

**绝不为了让用例通过而放宽它。** 评测用例失败时，要改的是 skill。把改了什么写进报告的迭代记录节。

**双语文档必须同步改。** `README.md` / `README.zh-CN.md`、`SECURITY.md` /
`SECURITY.zh-CN.md` 与 `CONTRIBUTING.md` / `CONTRIBUTING.zh-CN.md` 内容对等、章节一一对应。只改
一边的 commit 会被要求补上另一边。`SKILL.md`、`references/`、`schema/` 只有英文——指令的翻译版
会被误当成可执行版本，然后各自漂移。`locale/zh.json` 与 `locale/en.json` 及客户端字典也必须保持
键位对等。

**状态标注要诚实。** 兼容性声明使用三态：`verified`（实际跑过，有报告记录）、`spec-compatible`
（官方文档声明支持，但未实测）、`needs-adapter`（未查到任何机制）。没有报告作支撑，不得把某一行
升级；撤下报告的 harness 应回落为 `spec-compatible`，不得保留 `verified` 标签。在真实 profile、
真实模型和渲染界面验收真正跑过之前，插件仍是本地候选包；写进文档或"spec-compatible"不等于
`verified`。

## 提交信息

一个 commit 只做一件事。英文祈使句，前缀 `feat:` / `fix:` / `docs:` / `chore:` / `test:`。

## 本地怎么跑

插件检查（离线，不调用模型）：

```bash
node --check index.js
node --check client.js
node --check src/contract.js
node --check src/projection.js
node --check src/commands.js
node --check src/tool.js
node --test test/contract.test.js test/projection.test.js test/bridge.test.js test/bundle.test.js
npm pack --dry-run --json --ignore-scripts
```

Skill 检查：

```bash
uv run --with pyyaml --with jsonschema python evals/run.py --selftest
uv run --with pyyaml --with jsonschema python evals/run.py --check-frontmatter skills/intent-router/SKILL.md
uv run --with pyyaml --with jsonschema python evals/run.py --check-docs
uv run --with pyyaml --with jsonschema python evals/run.py --harness opencode --cases <id> --repeat 2
```

前三条 Skill 命令和插件检查都是离线的，零成本。第四条会起真实模型会话——跑全量之前请先看
[`evals/README.zh-CN.md`](evals/README.zh-CN.md) 里的成本说明。
