# 安全政策

[English](SECURITY.md) | 简体中文

## 报告漏洞

请**私下**报告安全问题，使用 GitHub 的私密漏洞报告：

本仓库的 **Security** 标签页 → **Report a vulnerability**
（直达链接：<https://github.com/angel291592/Intent-Router/security/advisories/new>）。

安全问题请不要开公开 issue。你会收到确认，报告在修复就绪前保持私密。

## 什么在范围内

Intent-Router 有两种不同形态的产品：纯提示词 **Skill**（`skills/intent-router/`）和
**DeepSeek Harness 插件**（`package.json`、`index.js`、`client.js`、`src/`、`locale/`、`icon.svg`
以及 `docs/dsh-plugin.md` 中的运行时说明）。两者都在范围内，但边界不同。

### 通用 Skill（纯提示词）

一个 markdown 文件，加上参考文档和一份 JSON Schema。没有运行时、没有服务端、没有自行处理
不可信输入的代码。现实中的问题类别有：

- 提示注入路径：skill 的指令导致 agent 采取有害动作（例如读取或外泄用户并未打算暴露的内容）。
- 指令导致 agent 写出工作区之外，或在不可逆边界上未经询问就行动。skill 唯一的写操作是把它的
  spec 存到 `.intent/` 下——已保存的 spec 会引用请求原文与探测到的记录值，非代码领域可能因此
  带上客户信息；`.intent/` 是提交进版本控制还是加入忽略，由项目自己决定。

### DeepSeek Harness 插件（JavaScript 运行时）

插件会在 DSH 中注册一个会话投影、一条宿主命令、一个 AI 工具和浏览器界面入口。安装后，它会影响
该 DSH profile 下的每个会话，直到被停用或卸载。现实中的问题类别包括：

- **权限绕过。** 让 AI 执行用户专属操作（`confirm`、`reject`、`accept`、`edit`、`remove`、
  `undo`、`restart`、`mode`、`resend`），向其他会话写入，由子代理执行，伪造命令载荷，或把
  Intent-Router 里的确认当成 DSH 工具审批或行动许可。插件不得授予或覆盖 DSH 的权限。
- **状态与重放完整性。** 接受伪造、失败、迟到或过期的响应；让同一基线的第二个写入覆盖第一个；
  内容变化后沿用旧核对结果；让 AI 文本绕过锁定/已确认项；把父会话投递状态带进分叉；并发写入
  失去串行保护。
- **内容与数据暴露。** 让用户/模型文本逃逸成 HTML 或可执行引用；自动打开依据；新增网络调用、
  遥测或独立内容日志；借插件的公开视图或工具元数据暴露内部记录；或在停用/卸载时删除 DSH
  会话记录。会话日志仍是唯一真相源，停用后的插件不得继续写入状态。
- **生命周期与 profile 残留。** 停用、卸载或重载后仍残留命令、工具、投影、界面槽位或标签注册、
  订阅、定时器、新提示文案，或导致原会话无法使用。
- **打包与供应链。** 分发包里额外带入文档、评测、计划、测试、会话数据或密钥；加入安装脚本、
  构建链、运行时依赖或第二份 React；运行时导入宿主客户端包；绕过版本与服务检查。
- **评测 runner 的弱点。** `evals/run.py` 在被指向不可信 fixture 时的问题。

## 什么不在范围内

- 特定 harness 或模型的行为，包括模型是否编造事实或忽略指令。这类问题请按普通 bug 报告或报给
  上游。插件不能保证模型给出的依据或引用为真。
- DeepSeek Harness 本身或浏览器的漏洞；请报给对应项目。
- `evals/fixtures/` 下的两个 fixture：它们是刻意做小的探测靶子，不是发布的应用程序。
- 用户是否提交、忽略或分享 Skill 产生的 `.intent/` 文件；这是项目与数据处理层面的决定。

## 支持的版本

只支持最新发布的版本。修复落在 `main`；目前没有维护中的发布分支。本仓库的 DSH 插件是
`dsh-intent-router` 1.0.0，面向 DeepSeek Harness `^0.3.0-rc.2`；此前 0.1.0 已在
`0.3.0-rc.3` 上检查，1.0.0 已通过离线测试、隔离 profile 试装、真实浏览器和真实模型抽测，并已发布到
npm（`dsh-intent-router@1.0.0`）和标签为 `dsh-intent-router@1.0.0` 的 GitHub Release；
未标版本的本地副本请视为开发构建。
