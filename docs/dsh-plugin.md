# Intent-Router for DeepSeek Harness (plugin)

This page is the module guide for the DeepSeek Harness (DSH) plugin in this repository. The
plugin is a **local candidate**: package name `dsh-intent-router`, version `0.1.0`, license MIT,
targeting DeepSeek Harness `^0.3.0-rc.2`. It has been installed through the plugin manager on DSH
`0.3.0-rc.3` (see [Status](#status-in-this-candidate)). It is not published on npm or in a plugin
marketplace.

The original prompt-only Skill in `skills/intent-router/` is a separate product. The plugin does
not require it, install it, or write `.intent/` files. Both can be present in the same repository.

## What the plugin adds

| Piece | Location | Purpose |
|---|---|---|
| Bundle manifest | `package.json`, `cordis.patch.yml` | Declares the DSH bundle, exports, host/client entries, locale and icon files, and a single inserted plugin row named `dsh-intent-router`. |
| Host entry | `index.js`, `src/contract.js`, `src/projection.js`, `src/commands.js`, `src/tool.js` | Registers one session projection, one command, and one tool after the projection handle is ready. Pure ESM; no build step and no runtime dependency list. |
| Client entry | `client.js` | A single browser factory loaded through `window.__ModuleLoader__.load`. It hard-injects `slots` and `locale`; sidebar services and `remote.commands` are attached through optional `ctx.inject`, so a missing sidebar or remote namespace leaves the dock usable and reports unavailable rather than throwing. It imports only React. |
| Locale and icon | `locale/zh.json`, `locale/en.json`, `icon.svg` | Bilingual metadata (`Intent-Router · 意图` / `Intent-Router · Intent`) and a self-contained 36×36 SVG icon. |

The published files whitelist contains only `index.js`, `client.js`, `src`, `cordis.patch.yml`,
`locale/*.json`, and `icon.svg`. npm also always includes `package.json` and automatically packs
the root `README.md`, `README.zh-CN.md`, and `LICENSE`. Everything under `docs/` (including this
page), `test/`, `evals/`, and `docs/plans/`, plus repository fixtures and session content, is not
packed into the bundle.

## Intent state

DSH session logs are the only source of truth. The plugin registers the session projection
`intentRouter` with state version `1`; it does not add session events, call
`appendPluginRecord()`, write repository files, or store a second copy of the conversation.

The public wire view exposes:

- `hasRequest`, `requestRef`, `mode`, `rev`, `contentRev`
- current items (`goal`, `outcome`, `boundary`, `criterion`, `question`) with source labels:
  `user` (you said), `confirmed` (confirmed), `verified` (checked, with a reference), and `ai`
  (AI tentative)
- pending `proposals` (comparison shown before applying), the latest `receipt`, `checks`, and
  non-recursive `history`

`rev` identifies every business change; `contentRev` only changes when effective content
changes. A mode change, proposal-only change, acknowledgment, or check leaves `contentRev`
alone. Internal deduplication records and tool-call correlation entries stay out of the wire
view and out of injected message text. The projection re-validates every recorded change with
the same pure contract used by the command and tool.

### User actions and receipts

User-only actions: `mode`, `edit`, `confirm`, `reject`, `accept`, `remove`, `undo`, `restart`,
`resend`. The AI tool exposes only `read`, `propose`, `ack`, and `check`.

- A human change is committed only when the structured message with its own source kind is
  inserted into the agent inbox (`agent/inbox/spliced`). A queued or delivered message advances
  the receipt (`queued` → `entered` → `acknowledged`); a turn that ends without a response marks
  the still-unanswered receipt as `unanswered`. A missing queued message is shown as not
  delivered, and resend is available.
- `resend` keeps the business version and `changeId` but produces a new message id. The host
  refuses to resend while the old message is still queued, already entered processing
  (`entered`), or already acknowledged.
- `mode` changes only the session mode and `rev`, never confirmed requirements, receipts,
  checks, or work. It never wakes an idle session. Default mode is balanced for each new
  session; mode is kept across reloads and messages in that session.
- Confirming, accepting, or editing an item marks it confirmed and locked. The AI cannot change
  a goal, confirmed item, or locked item in place; it gets a pending proposal for the user.
  Rejected or removed item text cannot be silently re-added by the AI; the user can still add it
  explicitly.
- Editing, confirming, rejecting, accepting, removing, undoing, or restarting invalidates old
  checks when content changes. Missing check evidence is recorded as unverified; checks with an
  old content version are refused. A check is not user acceptance.
- `undo` restores only the selected item as a new revision; it cannot rewind revisions and does
  not undo actions already executed. `restart` previews the old target and its affected items,
  archives them to history, clears checks and proposals, and keeps the mode.
- Forked sessions inherit content up to the cut, then clear the parent delivery state and pending
  tool-call correlations. Parent and child then evolve independently.

### AI tool and message contract

`intent_alignment` is registered with a raw JSON Schema for parameters and output, a
presentation-meta marker, and guidance in the tool-goal prompt section. Successful writes return a
short message such as "Submitted understanding" and attach a structured `meta.intentRouter` post
containing the type, version, baseline, and complete business snapshot. The projection accepts an
AI change only after correlating the tool call id with a successful result, re-running the pure
decision logic, and re-checking the baseline, content version, and post. Failed, forged, stale, or
late results do not change state.

Injected context messages use a dedicated source kind and a deterministic message id. The source
carries the structured request/post as metadata; the text carries the change id, versions, a short
diff, and still-active constraints. Mode changes pass only the mode and versions. The main agent
is told to read before continuing and acknowledge corrections with the impact on existing work;
the plugin never claims that teammates or work in progress have stopped. A receipt only records
that the AI acknowledged understanding.

## Interface behavior

The following describes implemented behavior checked by source inspection and offline tests. The
[status section](#status-in-this-candidate) separates what has and has not been verified in the
running desktop UI.

The client registers:

- a `conversation.input.dock` list entry (`id: dsh-intent-router`, order `30`) that shows a
  readable strip when the pane is not visible, with a mode selector and a text button named
  "View intent" / "查看意图";
- a `sidebar.right.pane.tab` entry with key `dsh-intent-router` and one sidebar tab type whose
  kind is `intent-router`.

Both use the same editor content. The panel and strip are disabled without a session id, so no
old session is written when no main session is on screen.

- **Opening.** The first live request (`hasRequest` turning true) in the foreground conversation
  tries once to open the tab if the viewport is at least 1024 CSS px wide, the sidebar is
  collapsed, not fullscreen, and the session has no open tabs. Existing content on refresh or
  reopening, an already expanded/collapsed sidebar observed first, a narrow viewport, an existing
  tab, or another failure consumes the attempt and is not retried by later messages or widening.
  The strip remains. A manual open uses the host tab API when available; if unavailable or
  refused, the same editable content opens in place and can be closed.
- **Layout and scrolling.** In the sidebar pane, the title, mode selector, and an at-a-glance
  summary of the goal and "can't change" boundaries stay in a fixed header; the request,
  proposals, editable items, checks, history, and footer scroll in the remaining height. The
  inline fallback uses the same fixed header and a bounded scrolling detail area. Long goal and
  boundary texts are clamped in the summary with the full text available in the detail rows.
- **State labels.** The editor shows source labels, original words, goals, sub-outcomes,
  boundaries, criteria, questions, conflict proposals with semantic `<del>`/`<ins>` comparison,
  editable history, checks with evidence, receipt status, and resend when applicable. A
  proposal's "before" label follows the target item's source: only a raw user item is labelled
  "You said"; AI-inferred, confirmed, and verified values use their own labels. While an item has
  a pending difference, row-level Confirm/Reject actions are withdrawn so the proposal card owns
  "Keep my meaning", "Use the new request", and "Edit". Undo, delete previews (including affected
  children), and restart previews show what will be lost.
- **Error recovery.** Version conflicts, permission/session problems, invalid input, duplicate
  requirements, missing items, pending differences, reused operation ids, queued resends,
  cancellation, and send failures map to distinct safe messages. An editing error keeps the
  draft and offers "Back to comparison" (which returns focus to the editor) or Retry when
  sending failed; other errors offer Dismiss and Retry when applicable.
- **Accessibility and theme.** Native buttons, radio inputs, and selects are used; focus is kept
  visible, Escape cancels an editor, saving an existing-row edit returns focus to the row, and
  an undo prompt takes focus on its confirm button. Errors keep the draft and scroll into view.
  Repeated results replace the `aria-live` node so another announcement can occur. Status text
  uses the primary label color with state-colored borders, while state is also written in words.
  Only host theme tokens are used for colors, and reduced-motion preferences are honored.
- **Coexistence and cleanup.** The projection ignores unrelated events, team messages, task
  titles, file/terminal tabs, and model/tool events that are not this plugin's own. The client
  does not replace other dock entries or tabs. Component unmount, tab close, session switch,
  plugin disable, and unload remove their own subscriptions and visible-body records; no timers
  or polling are used.

## Data, authority, and privacy

- **Session content stays in DSH.** Intent state, history, evidence references, and impact notes
  live in the session projection derived from the DSH log. The plugin adds no analytics,
  telemetry, external request, or separate content store.
- **Calling authority.** The `/ir-intent` command authorizes the actual calling agent through the
  host agent tree and refuses subagents, forged session payloads, and cross-session writes. The
  tool authorizes the actual executing session's root agent and refuses subagent execution.
  Writes are serialized per session and re-checked after an asynchronous wait; stale baselines
  conflict instead of overwriting. The plugin does not change DSH permissions or approvals.
- **User vs AI.** The AI cannot perform user-only actions, confirm itself, unlock protected
  items, or bypass the host command for ordering, removal, restart, or mode changes. The pane's
  confirmation is not host tool approval and does not answer a separate host question card.
- **Trust boundary.** Text, references, and evidence are model/user-provided data shown as
  escaped plain text; the UI never executes references, opens URLs automatically, or injects HTML.
  A check with evidence is still an AI report, not independent proof; confirm important facts at
  the source.
- **Scope.** Installing the plugin affects every session in that DSH profile, not only one
  project. That is ordinary profile-plugin scope. Disabling or uninstalling it does not delete
  DSH sessions or their logs; historical intent data remains part of session records.

## Local install, verification, and recovery

### Status in this candidate

As of **2026-12-17**, on Windows with the desktop profile:

- **Offline and packaging:** syntax checks, four Node test suites (53 tests), package-content
  checks, link checks, and the repository's existing Skill offline checks pass. These use stubs
  and pure functions; they do not replace a real-model or visual check.
- **Real profile:** DSH reports `0.3.0-rc.3` (the manifest's `^0.3.0-rc.2` range is accepted).
  `plugin_manager install_bundle` from the repository directory returned `application: applied`,
  `enabled: true`, `version: 0.1.0`, `warnings: []`, and `packageResult.exitCode: 0`. The live
  `intent_alignment` tool and the `conversation.input.dock` entry at order 30 and
  `sidebar.right.pane.tab` key were observed active. One pnpm reinstall emitted a peer-dependency
  warning in its output; the plugin declares no peer dependencies and the manager's `warnings`
  list stayed empty.
- **Disable / remove / reinstall:** `set_bundle enabled:false` returned `applied`; the tool and
  both slot occupants disappeared. `set_bundle enabled:true` restored them. `remove_bundle`
  returned `applied` and removed the profile dependency; the tool and occupant were absent.
  Installing the repository again returned `applied` and restored them. After reinstall, the
  existing session still returned the same intent record (mode, items, check), showing that
  plugin removal did not delete session records. The final state is installed and enabled.
- **Real tool and command paths:** in this conversation the real `intent_alignment` tool
  executed `read`, `propose` (three AI-tentative items), and `check` (one evidence-bearing check);
  the results persisted and appeared in the real pane. Changing the mode from the dock initially
  showed a send failure; the cause was that the client read the remote service without binding
  its `remote.commands` namespace. After the fix, a real dock switch from Balanced to Ask-less
  and back to Balanced succeeded: the host mode changed, `rev` went from 2 to 4, `contentRev`
  stayed 2, and no receipt or extra model request was created. The mode notices were injected as
  context messages. These test items and mode changes remain in that conversation; they are not
  a clean-room sample.
- **Real rendered UI:** the desktop window was inspected through the Windows accessibility tree
  (not pixels). It showed the right-sidebar tab title and description, the original user words,
  the AI-tentative items and their confirm/reject/edit/delete/undo actions, the fixed "at a
  glance" region after the layout fix, check evidence, and the collapsed-dock strip with its mode
  selector. Screen capture failed repeatedly with `WINDOW_CHANGED`, so pixel-level light/dark
  appearance, true scrollbar behavior, narrow-window layout, keyboard-only use, and real screen
  reader announcements are **not visually or assistively verified**. The scroll fix, contrast
  change, and pending-proposal action changes are covered by source inspection and offline
  tests only until a visual pass is done.
- **Real-model conversation flow is not verified.** No clean new-session order-export dialogue
  was completed: while the fresh session was open, the shared desktop switched to other active
  sessions; the prompt was not sent, to avoid injecting messages into another active session.
  Therefore the real model's proactive `propose → user edit → ack → check` behavior, the
  p-gpt candidate model, per-mode questioning behavior, actual delivery comparison,
  prompt-length/call-count comparisons, and team-board/terminal coexistence have no live test
  evidence here. The model visible in the desktop selector was `DeepSeek V4.1 Flash 1214`, but
  that reflects the session UI, not a controlled test sample.

### Install and inspect

1. Use a DSH profile you can restore. Confirm DSH satisfies the manifest range
   (`^0.3.0-rc.2`; this candidate was checked on `0.3.0-rc.3`), and record the plugin's
   disable/uninstall path.
2. Install only this repository's absolute directory through DSH's plugin manager
   (`plugin_manager install_bundle`). Do not edit profile files by hand. Confirm the application
   result is `applied`, note any warnings, and verify the resolved host version and bundle name.
3. Open a **new** conversation. Check:
   - the input dock shows the readable Intent-Router strip, or the right-sidebar tab is available;
   - `/ir-intent` is listed and `intent_alignment` is registered;
   - the plugin title/description and icon match `Intent-Router · 意图` / the English equivalent;
   - existing conversations still open and ordinary chat works.
4. Run the foreground scenario from the README in a wide and a narrow viewport: the first live
   request opens the pane at most once; existing tabs are not replaced; refresh/reopen does not
   replay the auto-open; team board/task title/terminal/subagent tabs continue to work; a
   correction reaches the next main-agent step and is acknowledged; undo affects only the item;
   content changes invalidate old checks.
5. Stop or uninstall the plugin; confirm the dock, pane, command, and tool are gone, no new
   prompt hint remains, and existing sessions stay usable with their records intact.

If `application` is not `applied`, follow the returned next step rather than forcing an override
or editing configuration. Do not test the real workflow with a fake UI or stub model.

### Offline checks

Run from the repository root:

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

The tests cover contract protection, source labels, version conflicts, idempotency, concurrent
writes, authorization and cancellation, projection replay and caching, fork behavior, tool
correlation, locale parity, package contents, client registration, send-error mapping, manual
fallback, and auto-open suppression. They do not replace a real-profile or browser check.

Repository Skill checks (they cover the original Skill documentation, not the plugin runtime):

```bash
uv run --with pyyaml --with jsonschema python evals/run.py --selftest
uv run --with pyyaml --with jsonschema python evals/run.py --check-frontmatter skills/intent-router/SKILL.md
uv run --with pyyaml --with jsonschema python evals/run.py --check-docs
```

Do not run paid model evaluations as part of a plugin check.

### Recovery

- Prefer DSH's plugin manager: disable or uninstall `dsh-intent-router` and confirm the dock,
  pane, command, and tool registrations are gone.
- The plugin writes nothing to the repository, user configuration files outside DSH's normal
  plugin management, or `.intent/`. Do not delete DSH sessions, old Skill files, or user data to
  recover.
- If a candidate release is replaced, keep the prior profile state or bundle location noted
  before install and restore it through the plugin manager. Never overwrite other users'
  session files or clear session logs.
- Existing session logs may contain intent records from the plugin. Disabling the plugin stops
  its projection, command, and UI; it does not rewrite history.

## Compatibility and coexistence

- **DSH version.** Manifest engine is `^0.3.0-rc.2`; the actual profile install/disable/remove/
  reinstall check ran on `0.3.0-rc.3`. If the installed host rejects the version or a required
  service (`sessionProjections`, `commands`, `tools`) is missing, the plugin should not be
  forced; check the host version and dependency declarations instead.
- **With the original Skill.** Both can be installed together. The Skill still reads/writes
  `.intent/` under its own instructions; the plugin ignores those files and uses project/session
  services only. The plugin does not install the Skill or register its prompt-only behavior.
- **Other plugins and team features.** Team chat, task boards, titles, files, terminals, and
  unrelated session events are ignored. When the sidebar is open or has tabs, the plugin keeps
  its strip/copy and does not take over those surfaces.
- **Reload and fork.** Reload relies on DSH restoring layout/tabs and repopulating projection
  state from the session log; client-side auto-open starts from a fresh baseline and does not
  treat restored content as a new event. Fork picks up content up to the cut, clears delivery
  state and pending tool-call correlations, and never retroactively edits the parent.

## Copy drafts for future distribution (not published)

These drafts are kept for a future, separately approved release or post. They are not published,
and no user quotes or measured plugin results should be invented for them.

- **Package/GitHub short description (Chinese):** 分清哪些是你的要求，哪些是 AI 的猜测。改一条，再核对开发方案或工作文稿有没有跟着改。
- **Package/GitHub short description (English):** A DeepSeek Harness plugin to spot AI assumptions, correct a requirement, and check the final result against your instructions.
- **Share card:** `Intent-Router` — 争取周五 ≠ 确定周五 / A target is not a promise.
- **Developer post:** 测试全绿，为什么订单还是导错了？勾选了 2 笔，筛选出了 8 笔。你测的是文件能下载，还是下载了对的那几笔？→ link the order-export example, one correction, and the delivered result.
- **Work post:** 如果让 AI 把周报缩成一句话，它顺手把「争取」删了，你会放心发给客户吗？→ link the weekly example and result.
- **Demo script (text first):** show “争取 / aim” versus “确定 / confirmed”; show original words and AI tentative items; then show one user correction and the actual delivered result. Do not stop at “saved.” If no real mismatch exists, use the order-scope change rather than staging an error. Real screen recordings need separate approval, de-identification, and an actual captured result; otherwise keep the text example only.
