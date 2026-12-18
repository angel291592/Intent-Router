# dsh-myintent

**Many turns in, do you still know what the AI thinks you want?**
**聊了几十轮，你还知道 AI 以为你要什么吗？**

See the outcomes, boundaries, and definition of done the AI has recorded. Correct what it got wrong and add what you’ve figured out. Keep one intent up to date to help AI follow your decisions, reduce guesswork and rework, and check the result against it.

看见 AI 已记录的子目标、边界和完成标准。哪里理解偏了，直接改那一条；哪里想清楚了，就补进去。持续维护同一份意图，帮 AI 跟上你的决定、少猜少返工，再用它核对交付。

dsh-myintent is a DeepSeek Harness plugin for managing intent after the request: see what the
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

**2.0.0** gives the first draft a clear waiting message: while the AI is answering your first
request and has not written its intent yet, the pane says “No need to fill it in first. AI will
write its understanding.” and explains that the AI will share its understanding within a few
minutes of the action starting and keep updating it. When a turn ends without a goal—a greeting,
an explanation, or a question back to you—the promise disappears and the pane switches to “No
intent recorded for this turn.” The input strip shows the short waiting sentence only while the
turn is running, then the neutral after-turn sentence. The pane has been redesigned around one
large focus—the current understanding—with a compact header summary, quieter mode controls,
receipts whose status is carried by words, a dot, and a colored edge, and a reduced-motion
layout that uses only host theme colors. The value note appears only while the AI has drafted a
goal and you have not yet added your own history; empty history is not shown.

**2.0.0** 在 AI 动笔前给出清楚的等待说明：AI 正在回答首条请求、尚未写下意图时，面板显示「不用先填，AI 会写出对你的理解」，并说明 AI 将在行动开始的数分钟内输出对意图的理解并持续更新。一轮结束仍无目标时（问候、纯解释，或反过来等你澄清），承诺立即消失，改为「这一轮还没有写下意图」。输入区文字条只在运行中显示简短等待句，随后显示中性的回合后说明。面板重做为以「当前理解」为唯一大焦点的版式：标题栏保留紧凑摘要，提问模式更安静，回执用文字、圆点和状态色边共同表示状态，并尊重减少动态效果的系统设置；颜色只来自宿主主题。引导价值说明只在已有 AI 目标且你还没有补充自己的历史时出现；空历史不再显示。

Install `dsh-myintent@2.0.0` in a recoverable profile. Coming from `dsh-intent-router` 1.x?
Remove the old package first, then install the new one:
`dsh plugin --profile <profile> remove dsh-intent-router` and
`dsh plugin --profile <profile> add dsh-myintent@2.0.0`. Records already stored in session logs
remain usable, and the old package stays available for rollback.

请在可恢复的配置中安装 `dsh-myintent@2.0.0`。从 `dsh-intent-router` 1.x 迁移时，先移除旧包
`dsh plugin --profile <配置名> remove dsh-intent-router`，再安装
`dsh plugin --profile <配置名> add dsh-myintent@2.0.0`。会话日志中已有的意图记录继续可用，
旧包保留用于回退。

[npm](https://www.npmjs.com/package/dsh-myintent) · [GitHub Releases](https://github.com/angel291592/dsh-myintent/releases) · [Verification by version / 各版本实测](dsh-plugin.md)

A DSH plugin affects the whole profile, so note how to disable or uninstall it first.
安装插件影响整个 profile，请先记下停用或卸载方法。

- [npm install steps and plugin overview](../README.md#dsh-install) · [中文](../README.zh-CN.md#dsh-install)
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
npx skills add angel291592/dsh-myintent
```

| | |
|---|---|
| **[README](https://github.com/angel291592/dsh-myintent/blob/main/README.md)** | What it is, what "installed" changes in the diff, backends, quick start |
| **[README (中文)](https://github.com/angel291592/dsh-myintent/blob/main/README.zh-CN.md)** | 中文说明 |
| **[SKILL.md 中文导读](zh-CN/skill-guide.md)** | 逐节解释 SKILL.md 为什么这么写、删掉会发生什么 |
| **[SKILL.md](../skills/intent-router/SKILL.md)** | The English single source — the only executable version |
| **[Evals](https://github.com/angel291592/dsh-myintent/tree/main/evals)** | Cases, runner, and the published reports |
| **[CHANGELOG](https://github.com/angel291592/dsh-myintent/blob/main/CHANGELOG.md)** | Release history and verification results |

## Writing

- **[Why agents guess your intent: eighteen decidable cases](articles/why-agents-guess-intent.en.md)** —
  how "it guessed wrong" becomes decidable, why one hallucinated citation fails the whole suite, and the
  contamination check that invalidated an entire run. ([中文](articles/why-agents-guess-intent.zh-CN.md))

## Discuss

Questions and design discussions belong in
[Discussions](https://github.com/angel291592/dsh-myintent/discussions); bugs in
[Issues](https://github.com/angel291592/dsh-myintent/issues). Security reports go through
[private advisories](https://github.com/angel291592/dsh-myintent/security/advisories/new), never a
public issue.
