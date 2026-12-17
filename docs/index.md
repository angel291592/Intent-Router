# Intent-Router

**Keep what you said, what the AI inferred, and what still needs checking side by side.**

Intent-Router is a DeepSeek Harness plugin for managing intent after the request: see a wrong
assumption in the right-side pane, correct one requirement, and check the delivered result
against what you asked for. The original prompt-only Skill remains available under
[`skills/intent-router/`](../skills/intent-router/SKILL.md).

## The mistake to look for

> **You said “aim for Friday.” The AI wrote “confirmed for Friday.”**
>
> **你说「争取周五上线」，AI 却在周报里写成了「周五确定上线」。**

An AI can turn its own guess into a decision you never made. The plugin keeps the original
words, AI assumptions, and checked evidence separate so you can catch it before delivery.

AI 会把自己的猜测当成你没做过的决定。插件把原话、AI 假设和已查到的依据分开，让你有机会在交付前发现。

## Try a status update

| What you said / 你说的 | What gets written / 容易被写成 | How to check / 怎样核对 |
|---|---|---|
| “Aim for Friday; must pass acceptance first; it hasn’t passed yet, don’t promise a date.” /「争取周五上线，必须先通过验收。现在还没通过，别承诺日期。」 | “Confirmed for Friday.” /「周五确定上线。」 | Compare “aim” with “confirmed” and keep the acceptance precondition; one sentence should read “We aim to ship Friday, provided acceptance passes.” / 对照「争取」与「确定」，保留验收前提；压成一句应为「我们争取周五上线，前提是验收通过。」 |

In the pane, the user changes the date item to “Friday is a target, not a promise” and keeps “must pass acceptance first.” The user did not ask the AI to promise a date.

在右栏，用户把日期这一条改为「周五是目标，不是承诺」，并保留「必须先通过验收」；最终一句话仍然带着验收通过的前提。

Full walkthrough: [English](../README.md#example-weekly) · [简体中文](../README.zh-CN.md#example-weekly)

## Try the order-export example

“Export checked rows only, no phone numbers, no code.” With 10 orders, 8 filtered, and 2 checked,
testing only “the file downloads” still passes if all 10 are exported. Change the right-pane
scope to filtered results and the acceptance example becomes the 8 filtered orders, not all 10,
with no phone-number column and no code written.

「给订单页做一份导出方案，只导出勾选行，不含手机号，不写代码。」共 10 笔、筛选后 8 笔、勾选 2 笔时，只测“能下载”会让导出 10 笔也通过。把右栏范围改成筛选结果，验收样例就应从勾选的 2 笔改为筛选出的 8 笔，不是全部 10 笔，且仍无手机号列、不写任何代码。

Full walkthrough: [English](../README.md#example-coding) · [简体中文](../README.zh-CN.md#example-coding)

These are illustrative examples, not real user testimonials or measured experiments. The plugin
does not run your tests for you.

以上是示例场景，不是真实用户案例或实测；插件不替你运行测试。

**See what you said, what the AI inferred, and what still needs checking. Intent-Router can’t
catch every mistake. Verify important facts at the source.**

**AI 有时会把没说过的要求当成你的决定，把没核实的猜测当成事实。把原话、依据和猜测分开，你就有机会在交付前发现这些问题。它不能识别所有错误，重要事实仍要查原始资料。**

## Install

The plugin is a local candidate (`dsh-intent-router` 0.1.0) targeting DeepSeek Harness `^0.3.0-rc.2`.
It was really installed through the plugin manager on DSH `0.3.0-rc.3` (`application: applied`,
`warnings: []`), and is not yet published to npm or a plugin marketplace. Real-model correction,
delivery checks, and screenshot-level visual acceptance are still in progress; the exact
verification status is in [the plugin runtime and verification notes](dsh-plugin.md).

插件是本地候选包（`dsh-intent-router` 0.1.0，面向 DeepSeek Harness `^0.3.0-rc.2`），已经在
DSH `0.3.0-rc.3` 上通过插件管理真实安装（`application: applied`、`warnings: []`），尚未发布到 npm 或插件市场。
真实模型纠偏、交付核对和截图级外观验收仍在补做；具体状态见[插件运行与验证说明](dsh-plugin.md)。

A DSH plugin affects the whole profile, so note how to disable or uninstall it first.
安装插件影响整个 profile，请先记下停用或卸载方法。

- [Local install steps and plugin overview](../README.md#dsh-install) · [中文](../README.zh-CN.md#dsh-install)
- [Plugin runtime, compatibility, recovery, and verification](dsh-plugin.md)

## The original Skill

Everything below this line describes the prompt-only **Skill**, not the plugin: its checks,
evaluation numbers, and `npx skills add` install command are Skill-only evidence.

<a id="what-it-looks-like"></a>
### What the Skill looks like

Three passes, in compiler order: **Parse** the request into a draft spec, **Resolve** every open
question by looking it up or asking, then **Typecheck and emit** — route, ask, or halt.

![Probe](assets/demo-1-probe.png)

![Ask](assets/demo-2-question.png)

![Spec](assets/demo-3-spec.png)

<a id="get-it"></a>
### Get the Skill

```bash
npx skills add angel291592/Intent-Router
```

| | |
|---|---|
| **[README](https://github.com/angel291592/Intent-Router/blob/main/README.md)** | What it is, what "installed" changes in the diff, backends, quick start |
| **[README (中文)](https://github.com/angel291592/Intent-Router/blob/main/README.zh-CN.md)** | 中文说明 |
| **[SKILL.md 中文导读](zh-CN/skill-guide.md)** | 逐节解释 SKILL.md 为什么这么写、删掉会发生什么 |
| **[SKILL.md](../skills/intent-router/SKILL.md)** | The English single source — the only executable version |
| **[Evals](https://github.com/angel291592/Intent-Router/tree/main/evals)** | Cases, runner, and the published reports |
| **[CHANGELOG](https://github.com/angel291592/Intent-Router/blob/main/CHANGELOG.md)** | Release history and verification results |

## Writing

- **[Why agents guess your intent: eighteen decidable cases](articles/why-agents-guess-intent.en.md)** —
  how "it guessed wrong" becomes decidable, why one hallucinated citation fails the whole suite, and the
  contamination check that invalidated an entire run. ([中文](articles/why-agents-guess-intent.zh-CN.md))

## Discuss

Questions and design discussions belong in
[Discussions](https://github.com/angel291592/Intent-Router/discussions); bugs in
[Issues](https://github.com/angel291592/Intent-Router/issues). Security reports go through
[private advisories](https://github.com/angel291592/Intent-Router/security/advisories/new), never a
public issue.
