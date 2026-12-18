## dsh-myintent 2.0.0 · 先看清 AI 的理解，再决定下一步

### English

**A new public name.** This release is published as **dsh-myintent** 2.0.0. The plugin was previously published as `dsh-intent-router` 1.x. The new package, repository, and in-app display name all use `dsh-myintent`; the old versions, tags, and releases remain available as history and are not overwritten.

**Migration (same profile, two steps).** Remove the old package first, then install the new one:

```sh
dsh plugin --profile <profile> remove dsh-intent-router
dsh plugin --profile <profile> add dsh-myintent@2.0.0
```

Intent records already saved in your conversations remain usable. Your commands and the assistant's ability to read, propose, acknowledge, and check understanding are unchanged. The old package does not include the 2.0.0 interface or copy below; to roll back, remove `dsh-myintent` and reinstall `dsh-intent-router@1.1.0` in the same profile.

**A clear first-draft waiting message.** When the AI is answering your first request and has not yet written its understanding, the pane now says “No need to fill it in first. AI will write its understanding.” It explains that, within a few minutes of the action starting, the AI will output its understanding of your intent and keep updating it, and that you can add your understanding at any time. The input strip carries the short version, “AI will share its understanding within minutes,” with the full sentence in a note below it. Once a turn ends without a recorded intent—a greeting, an explanation, or a turn waiting for your answer—the promise disappears and both surfaces switch to the neutral “No intent recorded for this turn.” You are never asked to fill in a form first, and the interface never keeps promising a draft that the turn will not produce.

**A calmer pane with one focus.** The current understanding is now the single large focus. A compact header summary keeps the label “Current understanding,” the source, the goal on one line, and the boundaries on one line, with full text available on hover and in the body. Mode controls are smaller and quieter. Source labels are compact dot-and-text pills, so an AI draft is marked tentative without tinting the whole row. Receipts—including the notice that an earlier correction no longer applies—share one container and show their status with words, a dot, and a colored edge. When no criterion has usable evidence, the overview explains it once instead of repeating a note under every row.

**Guidance only when it helps.** The value note now appears only while the AI has drafted a goal and you have not yet added your own changes. Empty history is no longer displayed. Loading shows a quiet spinner instead of claiming anything about a missing goal. The pane uses only the host theme colors, honors reduced-motion settings, and gives touch controls more room on coarse pointers.

**Install.** DeepSeek Harness `^0.3.0-rc.2`

```sh
dsh plugin --profile <profile> add dsh-myintent@2.0.0
```

An AI check still records the AI's report; it is not your acceptance. The plugin does not run your tests, and important facts still need verification at the source.

[Plugin guide](https://github.com/angel291592/dsh-myintent/blob/main/docs/dsh-plugin.md) · [npm](https://www.npmjs.com/package/dsh-myintent/v/2.0.0) · [All releases](https://github.com/angel291592/dsh-myintent/releases)

---

### 简体中文

**新的公开发布名称。** 本版本以 **dsh-myintent** 2.0.0 发布。插件此前以 `dsh-intent-router` 1.x 发布；新的 npm 包、代码仓库和界面显示名统一使用 `dsh-myintent`。旧版本的包、标签和 Release 作为历史保留，不会被覆盖。

**迁移（同一配置，两步）。** 请先移除旧包，再安装新包：

```sh
dsh plugin --profile <profile> remove dsh-intent-router
dsh plugin --profile <profile> add dsh-myintent@2.0.0
```

会话里已经保存的意图记录继续可用；命令和 AI 读取、提案、回应、核对理解的能力都没有变化。旧包不包含 2.0.0 的界面与文案；如需回退，请先移除 `dsh-myintent`，再在同一配置中重新安装 `dsh-intent-router@1.1.0`。

**AI 动笔前，先说清楚在等什么。** AI 正在回答你的首条请求、还没写下理解时，面板会显示「不用先填，AI 会写出对你的理解」，并说明：AI将在行动开始的数分钟内输出对你意图的理解，并持续更新，你随时可以加入你的理解用于更好地引领AI。输入区文字条先显示简短版「AI 将在数分钟内写出对你的理解」，并在下方展开完整说明。一轮结束仍没有记录意图时——无论是问候、纯解释，还是反过来等你补充信息——这条承诺立即消失，面板和文字条都改为中性的「这一轮还没有写下意图」。你不需要先填表格，界面也不会一直承诺这一轮不会写出的草稿。

**更克制、只有一个焦点的面板。** 当前理解成为面板里唯一的大字号焦点。标题栏的紧凑摘要保留「当前理解」标签、来源、单行目标和单行边界；完整文字可在悬停提示和正文中查看。提问模式收为更安静的小设置。来源标签改为圆点加短文字的药丸样式，AI 暂定只在徽标和待决标记中提示，不再整行染色。回执（包括「之前的更正记录不再适用」的提示）使用统一容器，以文字、圆点和状态色边共同表示状态。没有任何验收项有可用依据时，概览只解释一次，不再在每条下面重复。

**只在真正有帮助时显示引导。** 引导价值说明现在只在 AI 已写出目标、且你还没有亲手修改历史时出现；没有历史记录时不再显示空历史。加载时只显示一个安静的旋转指示，不猜测缺失的目标。面板只使用宿主主题颜色，尊重减少动态效果的系统设置，并在粗指针设备上把可点控件提高到更适合触摸的尺寸。

**安装。** DeepSeek Harness `^0.3.0-rc.2`

```sh
dsh plugin --profile <profile> add dsh-myintent@2.0.0
```

AI 核对仍然只是 AI 的报告，不等于你的验收；插件不替你跑测试，重要事实仍要查原始资料。

[插件说明](https://github.com/angel291592/dsh-myintent/blob/main/docs/dsh-plugin.md) · [npm](https://www.npmjs.com/package/dsh-myintent/v/2.0.0) · [全部版本](https://github.com/angel291592/dsh-myintent/releases)
