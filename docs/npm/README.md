# dsh-myintent

**Many turns in, do you still know what the AI thinks you want?**
**聊了几十轮，你还知道 AI 以为你要什么吗？**

English | [简体中文](#简体中文)

## English

**See and correct the AI’s understanding during long conversations, then check results against the same intent.**

dsh-myintent is a DeepSeek Harness plugin that keeps one intent visible while you work.

See the outcomes, boundaries, and definition of done the AI has recorded. Correct what it got wrong and add what you’ve figured out. Keep one intent up to date to help AI follow your decisions, reduce guesswork and rework, and check the result against it.

**First draft, marked tentative.** When a task is clear and will produce a deliverable, the plugin guides the AI to record a starting draft in its normal reply: a summary goal, with explicit scope, constraints, and acceptance recorded separately as outcomes, boundaries, and criteria. It does not invent unsupported items or turn a guess into your decision. If an ambiguity could change the direction, the AI asks the key question first; greetings, explanations, and rounds with no change do not create a goal, and existing goals are not overwritten. An AI-created draft is labelled “AI draft” and never replaces your confirmation. Spot checks with two configured model routes in Chinese and English passed for drafting, clarification, corrections, and re-checks; model behavior is not guaranteed on every request.

**A clear first draft while the AI works.** When the AI is answering your first request and has not written its understanding yet, the pane says “No need to fill it in first. AI will write its understanding.” The main note reads: “Within a few minutes of the action starting, the AI will output its understanding of your intent and keep updating it. You can add your understanding at any time to guide the AI better.” Once a turn ends without a recorded intent — a greeting, an explanation, or a question back to you — that promise disappears and the pane switches to “No intent recorded for this turn.” You can still add your own understanding or ask the AI for a draft; you are never required to fill in a form first. The input strip carries the short version while the AI is running and the same neutral after-turn sentence when the turn ends without a goal.

**A calmer, clearer pane.** The current understanding is the single large focus in the pane. A compact at-a-glance summary stays in the header with the source and boundaries; the mode controls are smaller and quieter. Pending changes still come first, the check summary still jumps to the first missed criterion, and receipts show their status with words, a dot, and a border. The introductory value note appears only while the AI has drafted a goal and you have not yet edited anything yourself; empty history is not shown. The interface uses only the host theme colors and respects reduced-motion preferences.

**An entry you can act on.** When the right-side pane is hidden or unavailable, the input area keeps a readable strip showing the current source when a goal exists, a one-line summary designed to use the available width, separate pending markers, and an action to open the existing pane. The button only opens the pane; it does not save, send a message, or wake the AI. While the first reply is running with no goal yet, the strip says “AI will share its understanding within minutes”; after the turn ends without one it says “No intent recorded for this turn”.

**Your decisions stay yours.** You can edit, confirm, reject, remove, undo, or start a new goal. An AI draft is not confirmed, locked, or accepted. AI can only read, propose, acknowledge, and check. A correction is not a command to run work, and an AI acknowledgment only records understanding and its stated impact.

**An AI check isn’t your acceptance: the plugin doesn’t run your tests, and important facts still need verification at the source.**

### Installation and status

Install `dsh-myintent@2.0.0` in a recoverable DeepSeek Harness profile. This package is independent of the prompt-only Skill. See the [plugin guide](https://github.com/angel291592/dsh-myintent/blob/main/docs/dsh-plugin.md) for compatibility, migration, and recovery.

**Coming from `dsh-intent-router` 1.x?** Remove the old package first, then install the new one in the same profile:

1. Remove the old package: `dsh plugin --profile <profile> remove dsh-intent-router`
2. Install the new package: `dsh plugin --profile <profile> add dsh-myintent@2.0.0`

Intent records already stored in DSH session logs remain usable: the projection name and the stored record format did not change. `dsh-intent-router` 1.x remains available for rollback and is not overwritten. Remove the old package before installing the new one so the same intent surfaces are not registered twice.

---

## 简体中文

**在长对话中看清并修正 AI 对任务的理解，再用同一份意图核对交付。**

dsh-myintent 是面向 DeepSeek Harness 的意图管理插件，让同一份意图在工作过程中一直可见。

看见 AI 已记录的子目标、边界和完成标准。哪里理解偏了，直接改那一条；哪里想清楚了，就补进去。持续维护同一份意图，帮 AI 跟上你的决定、少猜少返工，再用它核对交付。

**首份草稿，明确标为暂定。** 任务目标明确、会产出交付物时，插件引导 AI 在正常回复里先记下一份可纠正的草稿：用概括的目标说明要交付什么，把明确的范围、约束和验收分别记成子目标、边界和完成标准；不编造没有依据的条目，也不把猜测当成你的决定。目标还有会改变方向的不明确处，先问关键问题；闲聊、纯解释和没有变化的轮次不建目标，已有目标也不会被覆盖。AI 自动写下的草稿标为「AI 暂定」，不代替你的确认。已在两条配置模型路线的中英文抽测中验证草稿、澄清、纠偏与重新核对；模型仍不保证每次请求都遵守指引。

**AI 动笔前，先给出清楚的等待说明。** AI 正在回答首条请求、还没写下理解时，面板会显示「不用先填，AI 会写出对你的理解」，并说明：AI将在行动开始的数分钟内输出对你意图的理解，并持续更新，你随时可以加入你的理解用于更好地引领AI。一轮结束后仍没有记录意图（例如问候、纯解释，或反过来等你澄清），这条承诺立即消失，面板改为「这一轮还没有写下意图」，说明 AI 可能还在澄清，或这一轮不需要单独记录，你可以补充自己的理解或让它先写草稿；不会用填表压力或虚假的进度催促你。输入区文字条在运行中显示简短版，回合结束后显示同一句中性说明。

**更克制、更清楚的面板。** 当前理解是面板里唯一的大字号焦点；标题栏保留来源与边界的紧凑摘要，提问模式收为次要设置。待决变化仍排在最前，核对概览仍能跳到第一条不符的要求，回执以文字、圆点和边框共同表示状态。引导价值说明只在已有 AI 目标且你还没有亲手修改历史时出现；没有历史记录时不再显示空历史。界面只使用宿主主题颜色，并尊重减少动态效果的系统设置。

**随时可用的入口。** 右栏面板隐藏或不可用时，输入区仍保留一条可读文字条，存在目标时显示当前来源，并以单行摘要利用可用宽度，同时单独标出待决定事项，提供打开现有面板的按钮。按钮只负责打开面板，不会保存、发送消息或唤醒 AI。首轮回复还在进行且尚无目标时，文字条显示「AI 将在数分钟内写出对你的理解」；回合结束仍无目标时，改为「这一轮还没有写下意图」。

**你的决定仍由你做主。** 你可以修改、确认、否决、删除、撤回或开始新目标。AI 写下的草稿不算已确认、已锁定或已接受；AI 只能读取、提案、回应和核对。纠正意图也不是命令 AI 立刻执行，而 AI 的回应只表示它理解并说明了影响。

**AI 核对不等于你的验收：插件不替你跑测试，重要事实仍要查原始资料。**

### 安装与状态

请在可以恢复的 DeepSeek Harness 配置中安装 `dsh-myintent@2.0.0`。此插件独立于纯提示词 Skill。兼容范围、迁移和恢复办法见[插件说明](https://github.com/angel291592/dsh-myintent/blob/main/docs/dsh-plugin.md)。

**从 `dsh-intent-router` 1.x 迁移？** 请在同一配置里先移除旧包，再安装新包：

1. 移除旧包：`dsh plugin --profile <配置名> remove dsh-intent-router`
2. 安装新包：`dsh plugin --profile <配置名> add dsh-myintent@2.0.0`

DSH 会话日志里已有的意图记录继续可用：投影名称和已保存记录的格式没有变。`dsh-intent-router` 1.x 仍保留用于回退，不会被覆盖。安装新包前请先移除旧包，避免同一组意图界面被重复注册。
