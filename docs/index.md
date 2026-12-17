# Intent-Router

**Many turns in, do you still know what the AI thinks you want?**
**聊了几十轮，你还知道 AI 以为你要什么吗？**

See the outcomes, boundaries, and definition of done the AI has recorded. Correct what it got wrong and add what you’ve figured out. Keep one intent up to date to help AI follow your decisions, reduce guesswork and rework, and check the result against it.

看见 AI 已记录的子目标、边界和完成标准。哪里理解偏了，直接改那一条；哪里想清楚了，就补进去。持续维护同一份意图，帮 AI 跟上你的决定、少猜少返工，再用它核对交付。

Intent-Router is a DeepSeek Harness plugin for managing intent after the request: see what the
AI has recorded in the pane, correct one requirement, and check the delivered result against the
same intent. What you see is the understanding and proposed edits the AI has recorded, not its
private thinking or step-by-step execution progress. The original prompt-only Skill remains
available under [`skills/intent-router/`](../skills/intent-router/SKILL.md).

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
testing only “the file downloads” still passes if all 10 are exported. Halfway through, you do not
have to scroll through the chat or blindly click Continue: change the scope item in the pane
from “the 2 checked rows” to “the 8 filtered rows,” while “no phone numbers” and “no code” stay
in place. The final check uses the updated scope: export the 8 filtered orders, not the 2 checked
ones or all 10, with no phone-number column and no code written.

「给订单页做一份导出方案，只导出勾选行，不含手机号，不写代码。」共 10 笔、筛选后 8 笔、勾选 2 笔时，只测“能下载”会让导出 10 笔也通过。做到一半，不必翻遍聊天或盲点「继续」：在面板把范围从「勾选的 2 笔」改成「筛选出的 8 笔」，「不含手机号」「不写代码」保持不变。最终按更新后的范围验收：导出筛选出的 8 笔，不是勾选的 2 笔或全部 10 笔，且仍无手机号列、不写任何代码。

Full walkthrough: [English](../README.md#example-coding) · [简体中文](../README.zh-CN.md#example-coding)

These are illustrative examples, not real user testimonials or measured experiments.

以上是示例场景，不是真实用户评价或对照数据。

**An AI check isn’t your acceptance: the plugin doesn’t run your tests, and important facts still need verification at the source.**

**AI 核对不等于你的验收：插件不替你跑测试，重要事实仍要查原始资料。**

## Install

Version 1.0.0 is published on npm as `dsh-intent-router@1.0.0` and as a
[GitHub Release](https://github.com/angel291592/Intent-Router/releases/tag/dsh-intent-router@1.0.0),
targeting DeepSeek Harness `^0.3.0-rc.2`; there is no marketplace listing yet. The earlier 0.1.0
was installed through the plugin manager on DSH `0.3.0-rc.3` (`application: applied`, `warnings: []`).
Version 1.0.0 passed 66 offline tests, an isolated tarball install and a fresh npm-registry install
on DSH `0.3.0-rc.3`, live browser checks of layout and interaction in Chinese and English, wide and
narrow containers, and light and dark themes, and real-model spot checks on two configured routes
for draft creation, clarification, corrections, and re-checks. Live screen-reader announcements
and pixel-level checks in the Electron desktop shell were not performed; see
[the plugin runtime and verification notes](dsh-plugin.md).

1.0.0 已发布到 npm（`dsh-intent-router@1.0.0`）和
[GitHub Release](https://github.com/angel291592/Intent-Router/releases/tag/dsh-intent-router@1.0.0)，
面向 DeepSeek Harness `^0.3.0-rc.2`，目前尚无插件市场条目。此前 0.1.0 已在 DSH `0.3.0-rc.3`
上通过插件管理真实安装（`application: applied`、`warnings: []`）。1.0.0 已通过 66 项离线测试、
在 DSH `0.3.0-rc.3` 上的隔离包试装与全新 npm 注册表安装、真实浏览器中的中英文／宽窄容器／明暗主题布局与交互检查，
以及两条配置模型路线上的真实草稿、澄清、纠偏与重新核对抽测。未进行真实读屏播报或 Electron 桌面壳的逐像素检查。
具体状态见[插件运行与验证说明](dsh-plugin.md)。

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
