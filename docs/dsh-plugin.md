# Intent-Router for DeepSeek Harness (plugin)

This page is the module guide for the DeepSeek Harness (DSH) plugin in this repository. The
plugin in this repository is `dsh-intent-router` 1.1.0 (MIT, targeting DeepSeek Harness
`^0.3.0-rc.2`). The [npm versions](https://www.npmjs.com/package/dsh-intent-router?activeTab=versions)
and [GitHub releases](https://github.com/angel291592/Intent-Router/releases) list published artifacts.
Match the package version to its `dsh-intent-router@` tag, not the separate Skill's `v` tags.
See [Release status](#release-status).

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
`locale/*.json`, and `icon.svg`; the staged package also contains `package.json`, `LICENSE`, and
its bilingual `README.md` from `docs/npm/README.md`. Everything under `docs/` (including this
page), `test/`, `evals/`, and `docs/plans/`, plus repository fixtures and session content, is not
packed into the bundle.

For a plugin-only npm package, do not publish a tarball packed directly from the working tree:
stage it from the same approved commit with `docs/npm/README.md` placed as the staged root
`README.md`, and take the other files from that commit's `package.json` `files` list plus
`LICENSE`. The repository-root `README.zh-CN.md` is intentionally not added to the plugin-only
package because the staged `README.md` already carries both languages. The 1.0.0 staged tarball
and its contents were checked and installed in isolated profiles; the evidence is in
[Release status](#release-status).

### Automated releases

Pushing an annotated tag named `dsh-intent-router@<stable-version>` (for example
`dsh-intent-router@1.1.0`, without a prerelease suffix) on a commit
already on `main` triggers `.github/workflows/release.yml`. The tag message must contain exactly
one `pack-content-sha256:<64 hex>` line for the payload, computed by `scripts/release.mjs build`;
`docs/releases/<tag>.md` supplies the public release notes. The workflow checks the tag commit,
runs the offline plugin and release-helper tests, packs raw Git blobs into a clean staged root,
verifies the annotated digest, and refuses occupied or backward npm versions. With the package's
npm Trusted Publisher bound to `angel291592/Intent-Router` and workflow filename `release.yml`,
GitHub Actions publishes with OIDC and provenance, verifies the downloaded public tarball against
the locally built digest, and then publishes the GitHub Release with the same asset. No npm token
is stored in the repository. A failed pre-publish check stops before npm receives anything.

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
- Confirming or accepting an item confirms and locks it. Editing confirms it with the lock
  selected by default; the user can clear that checkbox. The AI cannot change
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

### First-draft guidance

There is no new action, field, event, service, background turn, or store for the first draft. The
existing tool contract is unchanged. `GUIDANCE` in `src/tool.js` additionally instructs the model
to use its existing `read` and `propose` actions as follows:

- For a clear request that will produce a deliverable, in the same normal reply, read current
  intent first, then make one `propose` with a summary `goal` before doing side-effecting work or
  giving the final delivery. Read-only fact checks may come first; the user does not fill a form.
  Record explicit variable scope or sub-results as separate `outcome` items, explicit user
  constraints as separate `boundary` items, and derivable acceptance checks as `criterion` items.
  Record only what the request or checked facts support; do not invent items or put these three
  kinds into the goal text. The order-export example separates the export-plan goal, the checked-
  rows outcome, the two boundaries (no phone numbers, no code), and the sample-based criterion.
- If an ambiguity could change the direction, ask the existing single key question first and do
  not guess a goal. Once the same turn's answer is sufficient, draft in that turn. Greetings, pure
  explanations, rounds with no change, background messages, and teammate messages do not trigger
  a draft; missing attachments or small talk do not justify placeholder goals.
- If `read` already shows a goal (user-written, old session, or inherited), skip initial drafting.
  Later task changes follow the existing proposal rules. A first draft must include an explicit
  `goal` item so the contract does not fall back to copying the raw request, and omits `source` so
  the contract records `ai`, unlocked and unconfirmed. After a successful proposal, only re-read
  to verify what actually took effect; do not claim it was recorded from the tool's acknowledgment
  text alone.
- On a version conflict, re-read at most once and retry the proposal only once if there is still
  no goal and the user is still asking the same clear task. If a concurrent writer has already
  established a goal, stop drafting immediately. Other failures, or a retry that still did not
  land, must not wake the model or modify existing data. State truthfully that the goal has not
  been recorded when that affects current work, and leave manual entry available. Work with no
  other blocker may continue; actions awaiting a necessary decision do not.

This is model-facing guidance, not an enforced host behavior. Offline bridge tests execute the
tool's existing behavior and assertions on the guidance text; they do not prove that a real model
follows it. The initial user message still only records the raw request, and the dock shows that
no intent is recorded yet until a goal actually exists.

## Interface behavior

The following describes implemented behavior checked by source inspection and offline tests. The
[status section](#release-status) separates what has and has not been verified in the
running desktop UI.

The client registers:

- a `conversation.input.dock` list entry (`id: dsh-intent-router`, order `30`) that shows the
  always-available intent strip while the pane is not visible, with a guided entry button and the
  existing mode selector;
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
- **Dock layout.** The input strip follows its own container width, not the viewport or the
  automatic-open breakpoint. Its CSS uses a grid with the wide summary region taking three of five
  fractions (`minmax(0, 3fr)` / `minmax(0, 2fr)`, a 60% design ratio) and the remaining space for
  the guided entry button and existing mode selector. The fixed "Intent:"/"意图：" prefix stays
  intact; a source label is rendered only when a goal exists. Only the summary text uses CSS
  single-line truncation at its real pixel width (`min-width: 0`, `overflow: hidden`,
  `white-space: nowrap`, `text-overflow: ellipsis`). Its full text stays in the DOM and `title`,
  and the original request remains available in the pane. Pending-decision markers are separate
  nodes and do not disappear with the ellipsis; their static status reads "Needs review" / "有分歧".
  Narrow containers switch to short button labels ("Refine intent" / "优化意图") and allow the two
  controls to wrap onto a second line at the narrowest widths. Check actual widths in a live
  session rather than inferring layout from the grid declarations alone.
  Wide and narrow labels are both translated.
- **Entry behavior.** The button reuses `openManual`: it opens the existing tab for the same
  session when the right sidebar is available and falls back to the same inline editor otherwise.
  Clicking it never saves, sends a message, wakes the AI, or changes registration/session write
  behavior. When the pane is already visible, the strip is not rendered a second time. Without a
  session it keeps the original disabled guidance; while loading it keeps the loading text; after
  a first message with no goal it shows "No intent recorded yet" / "尚未记录意图" and never claims
  that a summary is in progress.
- **Layout and scrolling.** In the sidebar pane, the title, mode selector, and an at-a-glance
  summary of the goal and "can't change" boundaries stay in a fixed header. The selected
  mode has a short explanation. While loading, the pane makes no claim about a missing goal. The
  inline fallback uses the same fixed header and a bounded scrolling detail area. Long goal and
  boundary texts are clamped in the summary with the full text available in the detail rows.
- **Review first (1.1.0).** Pending differences precede receipts and the requirement list.
  The comparison keeps original, proposed text, source and reason together. Keep the original,
  adopt the suggestion or edit it in place. Saving a changed item clears its pending suggestion.
  The original request can be expanded before the full list without pushing the comparison down.
- **Check summary.** The bar counts current criteria by result, not work completed. It uses
  labels and symbols as well as color. A missing or expired result is unchecked. Open the
  details to focus the first missed criterion, or the first criterion if none missed. No criteria
  means no bar. Open the evidence on each checked row to verify the claim yourself.
- **Empty state and guidance.** An empty goal still offers "Write the goal" / "写下目标" together
  with the localized starting-point guidance: "Once the task is clear, AI can draft a starting
  point. You can also write your own." / "说清任务后，AI 可以先写一份草稿，你也可以自己写。"
  A short example appears before the first request; it is never submitted or saved. A
  low-emphasis value block sits below the goal and editing controls, never blocking them, with the
  finalized title "Don’t just click Continue. See what the AI understood." / "别只点「继续」。先看清
  AI 理解了什么。" and the localized explanation about correcting one recorded item, adding
  clarified items, keeping one intent current, and checking delivery. It does not add a long
  story to the pane.
- **State labels.** The editor shows source labels, original words, goals, sub-outcomes,
  boundaries, criteria, questions, conflict proposals with semantic `<del>`/`<ins>` comparison,
  change history, checks with evidence, receipt status, and resend when applicable. An
  AI-created item is labelled "AI draft" / "AI 暂定"; the other source labels stay unchanged. A
  proposal's "before" label follows the target item's source: only a raw user item is labelled
  "You said"; AI-inferred, confirmed, and verified values use their own labels. While an item has
  a pending difference, row-level Confirm/Reject actions are withdrawn so the proposal card owns
  "Keep my meaning", "Use the new request", and "Edit". Open **More** to remove an item or undo
  an eligible change. Adding a parent cannot be undone while its children remain. Rejecting a
  draft with children shows the affected items first, including any confirmed descendants.
  Removal and starting a new goal also preview what will be lost. Rejecting one draft shows
  its text and offers undo, also available on its current receipt. This does not apply to
  keeping the original in a comparison or to rejecting a whole group.
- **Error recovery.** Version conflicts, permission/session problems, invalid input, duplicate
  requirements, missing items, pending differences, reused operation ids, queued resends,
  cancellation, and send failures map to distinct safe messages. An editing error keeps the
  draft and offers "Back to comparison" (which returns focus to the editor) or Retry when
  sending failed; other errors offer Dismiss and Retry when applicable.
- **Accessibility and theme.** Native buttons, radio inputs, and selects are used; focus is kept
  visible, Escape cancels an editor, saving an existing-row edit returns focus to the row, and
  an undo prompt takes focus on its confirm button. Errors keep the draft and scroll into view.
  Repeated results replace the `aria-live` node so another announcement can occur. Status text
  is written in words, with source markers and icons providing additional visual cues.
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

## Install from npm, verification, and recovery

### Release status

As of **2026-12-18**, on Windows:

- **Published 1.1.0:** npm `latest` is `dsh-intent-router@1.1.0`, and the public,
  non-draft, non-prerelease, latest GitHub Release is `dsh-intent-router@1.1.0` on the annotated
  tag at commit `c043d28fce9f7daf0091a6336733565acc627287`. npm and GitHub serve the same
  13-file, 52,269-byte tarball with SHA-256
  `73776929de04a8ca0418f6cb5678921448516e443ed6ad2ff008a86254f425b7`, matching the annotated
  tag's `pack-content-sha256` `cf0e69b89c699cfa8b5aa96b69b4132efe5b0b918ae24286739f9d1c4203f398`.
  The [release workflow run](https://github.com/angel291592/Intent-Router/actions/runs/50074763964)
  completed every step. npm metadata names `GitHub Actions` as the OIDC publisher and its SLSA
  provenance points to `.github/workflows/release.yml` at the tag. A fresh isolated DSH
  `0.3.0-rc.3` profile installed `dsh-intent-router@1.1.0` from npm, composed the plugin layer,
  matched the installed client bytes, and removed it cleanly.
- **Desktop plugin source:** The Windows Desktop profile was switched from a linked local checkout
  to the published npm package `dsh-intent-router@1.1.0` through DSH plugin management. The
  installed package has the 13 published files, its `client.js` matches the source, DSH lists the
  source as `dsh-intent-router@1.1.0`, and the plugin reloaded live with its `read` action still
  working. The profile now records the npm version as a registry-installed bundle eligible for
  DSH update checks.
- **Plugin directory:** [awesome-dsh-plugin PR #24005](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24005)
  was merged on 2026-12-17 UTC (merge commit `619f08d5cebbf80f15e1157173e94ccea5a62d4c`), and
  the plugin now has a [directory page](https://awesome-dsh-plugin.com/p/angel291592/Intent-Router)
  under `session` (Sessions & Messages). At this check the nightly npm-link probe and the published
  market catalog had not refreshed since the merge, so the page can temporarily show only the
  GitHub install source and "no verified npm package linked" while npm already hosts
  `dsh-intent-router@1.1.0`. The directory name `angel291592/Intent-Router` is the repository
  name; the npm package name is `dsh-intent-router`.
- **1.1.0:** All six runtime files passed syntax checks and the four Node suites passed
  **72/72**. These include source-aware comparisons, stale checks, grouped actions, and
  rejecting two drafts then restoring just the second. The staged 13-file archive installed
  and uninstalled in an isolated DSH `0.3.0-rc.3` web profile. The installed client matched
  the source byte for byte, and the plugin layer appeared on install and disappeared on removal.
- **1.1.0 desktop interaction:** In a new Chinese desktop conversation we opened the dock,
  checked the first-use example, wrote and edited a fictional goal, verified the change preview
  and save receipt, used More → Undo and confirmed that the original returned. Adding a criterion
  displayed one unchecked item; opening details focused that row. These were live control and
  position checks, not a screenshot comparison. The separate web sign-in was not completed.
  The proposal choices and rejection cases were tested offline. Browser theme/width combinations,
  screen-reader output and live model responses were not independently retested for 1.1.0.

**Historical evidence for 1.0.0 and earlier** (including the repository screenshots):

- **1.0.0 offline verification:** `node --check` passes for `index.js`, `client.js`, and the four
  files under `src/`; the four Node suites pass **66/66** (0 fail, 0 skip), up from the 53-test
  baseline. The 13 added tests cover the guidance and existing tool sequences, bilingual copy and
  dictionary parity, dock states/entry/fallback/CSS declarations, panel guidance,
  manifest/repository/package metadata, and the plugin-only README. These tests use in-memory host
  fixtures, stubs, and a lightweight hook tree; they check text, props, handlers, and CSS
  declarations only. `evals/run.py --check-docs` passes all five groups; `--selftest`,
  `--check-frontmatter`, and `git diff --check` pass.
- **Staged package and isolated install:** the 1.0.0 tarball was packed from the approved commit
  only, using its `package.json` `files`, `LICENSE`, and `docs/npm/README.md` as the staged root
  `README.md`. It contains 13 files and no plans, repository docs, tests, evaluation data, chat,
  local state, or credentials. The installed DSH CLI accepted
  `dsh plugin --profile <isolated> add <tarball>` with exit 0 in isolated profiles; the profile
  dependency referenced the tarball, the installed package reported version `1.0.0`, and
  `--dump-config` contained the `dsh-intent-router` layer. The DSH `0.3.0-rc.3` isolated web
  profile loaded the plugin with no browser console errors.
- **Published artifacts:** npm serves `dsh-intent-router@1.0.0` with 13 files, matching integrity
  and shasum, and the repository back-link. A fresh isolated DSH `0.3.0-rc.3` profile installed
  the registry version with `dsh plugin --profile <isolated> add dsh-intent-router@1.0.0`; the
  plugin loaded in the isolated web UI with no console errors and uninstalled cleanly while the
  recorded session file remained. The GitHub Release `dsh-intent-router@1.0.0` is public,
  non-draft and non-prerelease, targets commit `f942671c3d5af78cf061435ce42e0d2b7b02907c`, and
  carries the same tarball (asset SHA-256 `8309844f18405dc0ad1302a29364c495e9699c948ec45f3097db472ddd0b76d8`).
- **Live browser checks:** in the installed isolated web profile, Chromium/Edge checks covered
  Chinese and English, light and dark themes, wide and narrow containers, and long Chinese and
  English summaries. At wide container widths (measured about 737–781 CSS px), the grid columns
  measured exactly 3:2 (60.0% summary share). Long summary text stayed on one line with
  `text-overflow: ellipsis`; the full summary remained in the DOM and hover title. At narrow
  viewports (390, 360, and 320 CSS px), the short label appeared, controls wrapped onto a second
  line, and page/root/dock horizontal overflow measured 0. Tab traversal reached the entry button
  and Enter opened the pane without sending a message. A manual goal written in the pane stayed
  intact, and a live-model check in a second isolated profile opened the
  pane once on the first request, preserved all boundaries when only the scope was edited, showed
  the queued receipt change to acknowledged with impact, expired old checks, and recorded new
  evidence-bearing checks at the new content version. Screen-reader announcements and
  Electron-shell pixel comparisons were not verified.
- **Real-model spot checks:** two configured model routes were tested separately in isolated
  headless profiles with clean workspace and skill isolation. On clear Chinese and English
  order-export requests, both routes called `read → propose → read → check` with no tool errors
  before final delivery. The stored draft had a single summary goal, a positive-scope outcome,
  separate boundary items for excluding phone numbers, not writing code, and not creating files,
  and scope-agnostic criteria; all were `source=ai` and `locked=false`. Greetings triggered no
  intent tool or goal. An ambiguous request triggered a key question and no goal; after a
  clarifying reply, one route drafted in that same turn. A user-written goal remained
  confirmed/locked while AI-proposed items were added. In the long-run correction checked in the
  real pane, the assistant acknowledged the exact change with its impact, kept every boundary and
  criterion, did not rewrite other items, and delivered a revised plan for the new scope. These
  are spot checks, not a guarantee that every model response follows the guidance.
- **Historical 0.1.0 evidence:** earlier DSH `0.3.0-rc.3` profile installation, disable, remove,
  and reinstall checks, real `read`/`propose`/`check`, mode switching, and the
  `remote.commands` binding fix belong to version `0.1.0`; they are not counted as 1.0.0 evidence.
  Version `1.0.0` is published on npm and GitHub Releases; the directory entry added later covers
  the repository.

### Install and inspect

Use a recoverable profile for any trial. To install the 1.1.0 release, use the matching archive
or `dsh plugin --profile <profile> add dsh-intent-router@1.1.0`. To roll
back, disable the plugin and use the same manager to reinstall `dsh-intent-router@1.0.0`.
Version `1.0.0` was installed and removed in isolated
profiles through the installed DSH CLI, both from its tarball with
`dsh plugin --profile <isolated> add <path-to-dsh-intent-router-1.0.0.tgz>` and from npm with
`dsh plugin --profile <isolated> add dsh-intent-router@1.0.0`. Removal with
`dsh plugin --profile <isolated> remove dsh-intent-router` removed the profile dependency and
composed layer, and the uninstalled profile's session directory and recorded session file
remained intact. Do not edit profile files by hand or copy plugin files into DSH.

1. Use a DSH profile you can restore. Confirm DSH satisfies the manifest range
   (`^0.3.0-rc.2`; `0.1.0` was checked on `0.3.0-rc.3`) and record the disable/uninstall path.
2. Load only the artifact prepared and verified for that trial. Confirm the command exits 0, the
   profile dependency and bundle layer name `dsh-intent-router` are present, and the installed
   package version matches the requested release.
3. Open a **new** conversation. Check:
   - without a session the dock keeps its original disabled guidance, during loading it keeps the
     loading copy, and after a first message without a goal it says "No intent recorded yet" /
     "尚未记录意图";
   - the dock shows the fixed intent label and source, a single-line summary at real width with its
     full text still available, a separate pending marker, the wide or short entry label, and the
     existing mode selector; in an approved wide layout check the summary is about 60% and in
     320–390 CSS px narrow layouts check wrapping without horizontal overflow;
   - the entry button opens the right-sidebar pane or the same-session inline editor without
     sending, saving, or waking the AI, and a visible pane is not duplicated by the dock;
   - `/ir-intent` is listed and `intent_alignment` is registered; the title, description, and icon
     match `Intent-Router · 意图` / the English equivalent; existing conversations and ordinary
     chat still work.
4. Run foreground cases with fictional inputs: the first live request
   opens the pane at most once; existing tabs are not replaced; refresh/reopen does not replay the
   auto-open; team board, task title, terminal, and subagent tabs continue to work. Check that a
   clear deliverable gets a verified `AI draft` before side-effecting work or final delivery,
   greetings create no goal, existing goals are not overwritten, and a correction reaches the
   next main-agent step and is acknowledged; undo affects only the selected item and content
   changes invalidate old checks. Use only fictional inputs and keep model calls within the
   approved route, account, count, and cost scope.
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
node --test test/release.test.js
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

## Copy drafts for distribution

These finalized drafts are used for the approved distribution steps; a listing or post depends
on each channel’s rules and review. The order and status-update stories are illustrative
examples, not user testimonials, measured results, or evidence from the original Skill.

- **Short description (Chinese):** 在长对话中看清并修正 AI 对任务的理解，再用同一份意图核对交付。
- **Short description (English):** See and correct the AI’s understanding during long conversations, then check results against the same intent.
- **Public first-screen sentence (Chinese):** 聊了几十轮，你还知道 AI 以为你要什么吗？
- **Public first-screen sentence (English):** Many turns in, do you still know what the AI thinks you want?
- **Public boundary (Chinese):** AI 核对不等于你的验收：插件不替你跑测试，重要事实仍要查原始资料。
- **Public boundary (English):** An AI check isn’t your acceptance: the plugin doesn’t run your tests, and important facts still need verification at the source.
- **Long-form post (Chinese):** 长对话真正让人不安的，不是消息多，而是不知道 AI 现在按哪一版要求在做。Intent-Router 把 AI 已记录的理解放到你面前：准备交付什么、哪些条件不能变、什么还要你决定。你可以对着这些条目想清楚问题，而不是盲点「继续」；决定变了，只改那一条，最后用同一份意图检查交付。写客户周报时，「争取周五」不会因为一句「再压短一点」就该被当成「承诺周五」；做开发方案时，改导出范围也不等于同意把手机号一起导出。
- **Long-form post (English):** Long AI conversations get uncomfortable when you can’t tell which version of your request the AI is working from. Intent-Router shows the understanding the AI has recorded: what it aims to deliver, what shouldn’t change, and what still needs your decision. Use it to think through the work together instead of blindly clicking Continue. When a decision changes, edit just that item, then check the result against the same intent. “Aim for Friday” should not become “promise Friday” when you shorten a client update. Changing which orders to export should not add phone numbers to the file.
- **Visuals:** use only a clean demonstration session. If no real screenshot has been captured, keep the example in text; never present a synthetic screen as a real capture. The plugin does not run that demonstration’s tests, and important facts still need source verification.
