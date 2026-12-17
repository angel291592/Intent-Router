# Intent-Router

**Many turns in, do you still know what the AI thinks you want?**
**聊了几十轮，你还知道 AI 以为你要什么吗？**

English | [简体中文](#简体中文)

## English

**See and correct the AI’s understanding during long conversations, then check results against the same intent.**

Intent-Router is a DeepSeek Harness plugin that keeps one intent visible while you work.

See the outcomes, boundaries, and definition of done the AI has recorded. Correct what it got wrong and add what you’ve figured out. Keep one intent up to date to help AI follow your decisions, reduce guesswork and rework, and check the result against it.

**First draft, marked tentative.** When a task is clear and will produce a deliverable, the plugin guides the AI to record a starting draft in its normal reply: a summary goal, with explicit scope, constraints, and acceptance recorded separately as outcomes, boundaries, and criteria. It does not invent unsupported items or turn a guess into your decision. If an ambiguity could change the direction, the AI asks the key question first; greetings, explanations, and rounds with no change do not create a goal, and existing goals are not overwritten. An AI-created draft is labelled “AI draft” and never replaces your confirmation. Spot checks with two configured model routes in Chinese and English passed for drafting, clarification, corrections, and re-checks; model behavior is not guaranteed on every request.

**An entry you can act on.** When the right-side pane is hidden or unavailable, the input area keeps a readable strip showing the current source when a goal exists, a one-line summary designed to use the available width, separate pending markers, and an action to open the existing pane. The button only opens the pane; it does not save, send a message, or wake the AI. A conversation with a first message but no recorded goal yet says “No intent recorded yet” rather than pretending to summarize.

**Your decisions stay yours.** You can edit, confirm, reject, remove, undo, or start a new goal. An AI draft is not confirmed, locked, or accepted. AI can only read, propose, acknowledge, and check. A correction is not a command to run work, and an AI acknowledgment only records understanding and its stated impact.

**An AI check isn’t your acceptance: the plugin doesn’t run your tests, and important facts still need verification at the source.**

### Installation and status

This is the plugin-only package for `dsh-intent-router` version `1.0.0`. It is not the separate prompt-only Skill and does not install or write the Skill’s files. A DeepSeek Harness plugin affects the whole profile, so use a profile you can restore. For verified installation steps, compatibility, recovery, and the latest publication status, follow the repository’s [plugin guide](https://github.com/angel291592/Intent-Router/blob/main/docs/dsh-plugin.md). No marketplace listing is implied by this package.

---

## 简体中文

**在长对话中看清并修正 AI 对任务的理解，再用同一份意图核对交付。**

Intent-Router 是面向 DeepSeek Harness 的意图管理插件，让同一份意图在工作过程中一直可见。

看见 AI 已记录的子目标、边界和完成标准。哪里理解偏了，直接改那一条；哪里想清楚了，就补进去。持续维护同一份意图，帮 AI 跟上你的决定、少猜少返工，再用它核对交付。

**首份草稿，明确标为暂定。** 任务目标明确、会产出交付物时，插件引导 AI 在正常回复里先记下一份可纠正的草稿：用概括的目标说明要交付什么，把明确的范围、约束和验收分别记成子目标、边界和完成标准；不编造没有依据的条目，也不把猜测当成你的决定。目标还有会改变方向的不明确处，先问关键问题；闲聊、纯解释和没有变化的轮次不建目标，已有目标也不会被覆盖。AI 自动写下的草稿标为「AI 暂定」，不代替你的确认。已在两条配置模型路线的中英文抽测中验证草稿、澄清、纠偏与重新核对；模型仍不保证每次请求都遵守指引。

**随时可用的入口。** 右栏面板隐藏或不可用时，输入区仍保留一条可读文字条，存在目标时显示当前来源，并以单行摘要利用可用宽度，同时单独标出待决定事项，提供打开现有面板的按钮。按钮只负责打开面板，不会保存、发送消息或唤醒 AI。已有首条消息但还没记录目标时显示「尚未记录意图」，不假装正在总结。

**你的决定仍由你做主。** 你可以修改、确认、否决、删除、撤回或开始新目标。AI 写下的草稿不算已确认、已锁定或已接受；AI 只能读取、提案、回应和核对。纠正意图也不是命令 AI 立刻执行，而 AI 的回应只表示它理解并说明了影响。

**AI 核对不等于你的验收：插件不替你跑测试，重要事实仍要查原始资料。**

### 安装与状态

这是 `dsh-intent-router` 版本 `1.0.0` 的插件专用包，不是独立的纯提示词 Skill，也不会安装或写入该 Skill 的文件。DeepSeek Harness 插件会影响整个 profile，请使用可以恢复的 profile。经过核实的安装步骤、兼容情形、恢复办法与最新发布状态，以仓库里的[插件运行与验证说明](https://github.com/angel291592/Intent-Router/blob/main/docs/dsh-plugin.md)为准。本包不代表已在任何插件市场上架。
