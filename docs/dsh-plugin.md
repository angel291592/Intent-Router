# dsh-myintent for DeepSeek Harness (plugin)

This page is the module guide for the DeepSeek Harness (DSH) plugin in this repository. The
plugin in this repository is `dsh-myintent` 2.0.0 (MIT, targeting DeepSeek Harness
`^0.3.0-rc.2`). The [npm versions](https://www.npmjs.com/package/dsh-myintent?activeTab=versions)
and [GitHub releases](https://github.com/angel291592/dsh-myintent/releases) list published artifacts.
Match the package version to its `dsh-myintent@` tag, not the separate Skill's `v` tags. The
pre-2.0.0 package name `dsh-intent-router` and its `1.x` releases remain historical and are not
overwritten. See [Release status](#release-status).

The original prompt-only Skill in `skills/intent-router/` is a separate product. The plugin does
not require it, install it, or write `.intent/` files. Both can be present in the same repository.

## What the plugin adds

| Piece | Location | Purpose |
|---|---|---|
| Bundle manifest | `package.json`, `cordis.patch.yml` | Declares the DSH bundle, exports, host/client entries, locale and icon files, and a single inserted plugin row named `dsh-myintent`. |
| Host entry | `index.js`, `src/contract.js`, `src/projection.js`, `src/commands.js`, `src/tool.js` | Registers one session projection, one command, and one tool after the projection handle is ready. Pure ESM; no build step and no runtime dependency list. |
| Client entry | `client.js` | A single browser factory loaded through `window.__ModuleLoader__.load`. It hard-injects `slots` and `locale`; sidebar services and `remote.commands` are attached through optional `ctx.inject`, so a missing sidebar or remote namespace leaves the dock usable and reports unavailable rather than throwing. It imports only React. |
| Locale and icon | `locale/zh.json`, `locale/en.json`, `icon.svg` | Bilingual metadata (the display title is `dsh-myintent` in both languages) and a self-contained 36×36 SVG icon. |

The published files whitelist contains only `index.js`, `client.js`, `src`, `cordis.patch.yml`,
`locale/*.json`, and `icon.svg`; the staged package also contains `package.json`, `LICENSE`, and
its bilingual `README.md` from `docs/npm/README.md`. Everything under `docs/` (including this
page), `test/`, `evals/`, and `docs/plans/`, plus repository fixtures and session content, is not
packed into the bundle.

For a plugin-only npm package, do not publish a tarball packed directly from the working tree:
stage it from the same approved commit with `docs/npm/README.md` placed as the staged root
`README.md`, and take the other files from that commit's `package.json` `files` list plus
`LICENSE`. The repository-root `README.zh-CN.md` is intentionally not added to the plugin-only
package because the staged `README.md` already carries both languages. Earlier staged tarballs
were checked and installed in isolated profiles under the old package name; the evidence is in
[Release status](#release-status).

### Automated releases

Pushing an annotated tag named `dsh-myintent@<stable-version>` (for example
`dsh-myintent@2.0.0`, without a prerelease suffix) on a commit
already on `main` triggers `.github/workflows/release.yml`. The tag message must contain exactly
one `pack-content-sha256:<64 hex>` line for the payload, computed by `scripts/release.mjs build`;
`docs/releases/<tag>.md` supplies the public release notes. The workflow checks the tag commit,
runs the offline plugin and release-helper tests, packs raw Git blobs into a clean staged root,
verifies the annotated digest, and refuses occupied or backward npm versions. With the package's
npm Trusted Publisher bound to `angel291592/dsh-myintent` and workflow filename `release.yml`,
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
follows it. The initial user message still only records the raw request. Until a goal actually
exists, the dock and pane show the short waiting copy only while the turn is running and switch
to the neutral after-turn copy once it ends; neither state creates or saves a goal.

## Interface behavior

The following describes implemented behavior checked by source inspection and offline tests. The
[status section](#release-status) separates what has and has not been verified in the
running desktop UI.

The client registers:

- a `conversation.input.dock` list entry (`id: dsh-myintent`, order `30`) that shows the
  always-available intent strip while the pane is not visible, with a guided entry button and the
  existing mode selector;
- a `sidebar.right.pane.tab` entry with key `dsh-myintent` and one sidebar tab type whose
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
  The strip sits on a 14px rounded surface with a tinted icon tile for the prefix, pill-shaped
  source and pending markers, a solid primary entry button, and a transparent mode select that
  tints on hover. Below the strip, an optional note shows the complete waiting or after-turn
  sentence: a warm-tinted `.ir-dock-note` with a clock icon while the AI is running, or the neutral
  `.ir-dock-note-quiet` with an intent icon after the turn. The note wraps at every width
  (`overflow-wrap: anywhere`) and never scrolls sideways. No note is rendered without a session,
  while loading, before any request, or once a goal exists. `.ir-dock-waiting` marks the running
  state on the dock root.
- **Entry behavior.** The button reuses `openManual`: it opens the existing tab for the same
  session when the right sidebar is available and falls back to the same inline editor otherwise.
  Clicking it never saves, sends a message, wakes the AI, or changes registration/session write
  behavior. When the pane is already visible, the strip is not rendered a second time. Without a
  session it keeps the original disabled guidance; while loading it keeps the loading text; after
  a first message with no goal it shows "AI will share its understanding within minutes" /
  "AI 将在数分钟内写出对你的理解" only while the turn is running, together with the full waiting
  sentence in the note below. Once the turn ends without a goal it switches to "No intent
  recorded for this turn" / "这一轮还没有写下意图" and never keeps promising a minutes-long output.
- **Layout and scrolling.** In the sidebar pane, the title bar (icon tile, product title, visible
  subtitle, busy indicator, optional inline close button), the quiet mode area (label, segmented
  track or narrow select, short caption), and the at-a-glance summary stay in a fixed header
  without its own `max-height` or inner scrollbar. `.ir-fixed-summary` is the compact current
  context: a visible "Current understanding" / "当前理解" label, the source badge, a single-line
  ellipsized goal whose full text is in `title`, and a single-line boundary summary
  ("No boundaries yet" / "尚未写边界" when empty). It does not repeat the large goal weight. The
  scrolling body is the only scroll region: 20px padding and 20px gaps, reduced to 14px and 16px
  at container widths of 380px or less. The inline fallback uses the same fixed header and a
  bounded scrolling detail area. While loading, the pane keeps the loading title and adds an
  `aria-hidden` CSS-only spinner; it makes no claim about a missing goal.
- **One focus and conditional guidance.** The goal section `.ir-goal-section` is the only large
  type focus (18px radius, raised surface, 1.3em/650 goal text); other sections use clear 1.15em
  headings, spacing, and hairline separators rather than repeated cards. Source badges are a dot
  plus text in a pill; an AI draft is marked tentative only in its badge and pending marker, not
  by tinting the whole row. Receipts use one `.ir-receipt` container for every phase, including
  the superseded notice; status is carried by words, a dot, and a colored edge. The request
  details, check overview, goal, outcomes, boundaries, criteria, questions, and add actions keep
  their order. The value block appears only when a goal exists and no history entry was made by
  the user; it remains a non-interactive pair of title and paragraph below the editing controls.
  Empty history is not rendered at all.
- **First-draft waiting state (2.0.0).** `waitingForUnderstanding` is true only when the view is
  ready, `goal === undefined`, `view.hasRequest === true`, and the session's existing `running`
  boolean is true. `unrecordedAfterTurn` uses the same conditions with `running !== true`. No new
  state, event, field, timer, polling, or model call is added. While waiting, the pane shows
  `.ir-start.ir-waiting` with a clock icon, the title "No need to fill it in first. AI will write
  its understanding." / "不用先填，AI 会写出对你的理解", and the full `.ir-waiting-note` sentence
  "Within a few minutes of the action starting, the AI will output its understanding of your
  intent and keep updating it. You can add your understanding at any time to guide the AI
  better." / "AI将在行动开始的数分钟内输出对你意图的理解，并持续更新，你随时可以加入你的理解用于更好地引领AI"
  (exact spacing, including the opening `AI将` and ending `AI`). The note is the main
  explanation, is never collapsed or truncated, and uses the primary text color. Only the
  secondary "Add my understanding" / "补充我的理解" button opens the goal editor; the draft
  guide, example, purpose, value block, and history are absent. Once a turn ends without a
  goal—greetings, pure explanations, or a turn that waits for your clarification—the pane
  switches immediately to `.ir-start.ir-after-turn` with the title "No intent recorded for this
  turn" / "这一轮还没有写下意图", the neutral `.ir-after-turn-note` explaining that the AI may
  still be clarifying or the turn may not need a separate note, and the same secondary action.
  The minutes promise never appears in that state. Without a session, while loading, before any
  request, or when a goal exists (AI draft, old session, or editing), neither state's copy is
  shown. The waiting icon may breathe in opacity only; `prefers-reduced-motion` disables
  animations and active transforms.
- **Review first.** Pending differences precede receipts and the requirement list.
  The comparison keeps original, proposed text, source and reason together. Keep the original,
  adopt the suggestion or edit it in place. Saving a changed item clears its pending suggestion.
  The original request can be expanded before the full list without pushing the comparison down.
- **Check summary.** The bar counts current criteria by result, not work completed. It uses
  labels and symbols as well as color. A missing or expired result is unchecked. Open the
  details to focus the first missed criterion, or the first criterion if none missed. No criteria
  means no bar. Open the evidence on each checked row to verify the claim yourself. When no
  criterion has usable evidence, the overview explains that once; individual criterion rows no
  longer repeat a per-row unchecked note.
- **Empty state and guidance.** Before the first request there is no waiting copy: the pane
  offers the primary "Write the goal" / "写下目标" action together with the localized
  starting-point guidance ("Once the task is clear, AI can draft a starting point. You can also
  write your own." / "说清任务后，AI 可以先写一份草稿，你也可以自己写。") and a short example
  that is never submitted or saved. The visible subtitle belongs to the title bar only; the empty
  card does not repeat it. While the AI is running with a first request but no goal yet, or after
  a turn ended without a goal, the waiting or after-turn card omits that guide, example, value
  block, and history, offering only the secondary "Add my understanding" action. Once a goal
  exists, the value block sits below the editing controls, never blocking them, only while the AI
  has drafted the goal and the user has not added their own history. Its text is unchanged: the
  title "Don’t just click Continue. See what the AI understood." / "别只点「继续」。先看清 AI 理解了什么。"
  and the localized explanation about correcting one recorded item, adding clarified items, keeping
  one intent current, and checking delivery.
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
  visible with a 2px brand outline, Escape cancels an editor, saving an existing-row edit returns
  focus to the row, and an undo prompt takes focus on its confirm button. Errors keep the draft
  and scroll into view. Repeated results replace the `aria-live` node so another announcement can
  occur. Waiting and after-turn messages use `role="status"` inside the pane card and on each dock
  note so a screen reader can announce the change without claiming unobserved progress. Status
  text is written in words, with source markers and icons providing additional visual cues. Colors
  reference only the host's whitelisted `--dsw-alias-*` tokens (backgrounds,
  borders, labels, brand, and the state colors) through `var` and `color-mix` with `transparent`;
  no literal hex, rgb, or hsl colors are used. Typography uses four em steps plus the 14px title
  and 12px subtitle/caption; base buttons and summaries are at least 36px high, inline buttons
  30px, and coarse pointers raise clickable controls to 44px. The CSS is scoped to `.ir-*`, uses
  keyframes only for the waiting icon's opacity breathing and the loading spinner, and
  `prefers-reduced-motion` disables animations, transitions, and active transforms.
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

- **Published 2.0.0 (repository renamed to `angel291592/dsh-myintent`):** npm `latest` is
  `dsh-myintent@2.0.0`, and the public, non-draft, non-prerelease, latest GitHub Release is
  `dsh-myintent@2.0.0`. The annotated tag object `ea9998b3ffdf7e1f3eb5b6664b340207fabe437b` peels
  to commit `20b7aec03f94523e57f4ac265cadee2222b0a315`; its message contains exactly one
  `pack-content-sha256:0297c6f09d8c2749bd2f6227a02f4594d19d8e214d680a1a2f533bafe5af93b3` line.
  The [release workflow run](https://github.com/angel291592/dsh-myintent/actions/runs/50299068692)
  attempt 1 completed every step. npm and GitHub serve the same 13-file, 55,210-byte tarball with
  SHA-256 `d2b8f07b199465cbc42107c86a49ebcfbdf0988771d84dd43f52ac917d993c29`, SHA-1
  `14e0053f04488c35b97dfa7ca6e9768fdad2c781`, and integrity
  `sha512-2SVHXFyJMatLa+0lNYY2kKmGwe6iOAIPwPRKry0IUrNEPhHYtypIlc5+2l3OEje+edN99Patz5j5Yg5jr/P3jA==`.
  npm metadata names `GitHub Actions` as the OIDC publisher; its SLSA provenance points to
  repository `angel291592/dsh-myintent`, workflow `.github/workflows/release.yml`, ref
  `refs/tags/dsh-myintent@2.0.0`, and the same commit. The [CI run](https://github.com/angel291592/dsh-myintent/actions/runs/50259997326)
  also succeeded on that full commit.
- **2.0.0 verification:** seven runtime/helper files passed syntax checks; the five Node suites
  passed **83/83** (78 contract/projection/bridge/bundle plus 5 release-helper tests including the
  committed-byte package build); the Python self-test, frontmatter and documentation gates and
  `git diff --check` passed. A fresh isolated DSH `0.3.0-rc.3` profile installed
  `dsh-myintent@2.0.0` from npm, composed the `dsh-myintent` layer, held 13 files with `client.js`
  SHA-256 `2d1ab2e26c2986b5e9bc71835f2bc4796d75809090257587a1f72c47964b609d`, then removed the
  package and layer cleanly. The Windows desktop profile was switched through DSH's plugin
  manager to the published npm `dsh-myintent@2.0.0` (exact dependency, 13 files, matching client
  hash).
- **Live desktop interaction and limits:** In new fictional DSH `0.3.0-rc.3` desktop sessions the
  accessibility tree showed the redesigned pane and dock. During a pure greeting, the waiting title,
  exact Chinese sentence, and secondary "补充我的理解" action appeared while the turn was running
  (observed about 1.1 s), then switched after the turn ended without a goal to "这一轮还没有写下意图"
  and the neutral explanation (about 3.9 s). On a clear fictional order-export request, the waiting
  copy returned (about 0.8 s), and an AI draft then appeared (about 12.3 s) with the current
  understanding summary, check result, goal/outcome/boundary/criterion sections, conditional value
  note and history; hiding the pane showed the goal dock summary and mode selector. Final
  title-icon sizing, removal of the duplicated subtitle, and `role="status"` announcements are
  covered by the offline tests. Repeated screenshot captures reported that the window changed
  during capture, so no pixel capture is claimed; the old screenshots were removed and
  `screenshots.json` is empty.
  Pixel contrast in light/dark themes, narrow-width wrapping, English desktop rendering, coarse
  pointer sizing and screen-reader audio were not verified in a rendered window.
- **Plugin directory update (open at this writing):** [awesome-dsh-plugin PR #24400](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24400)
  replaces `data/plugins/angel291592__Intent-Router.yml` with
  `data/plugins/angel291592__dsh-myintent.yml`, updates its `url` and `name`, and keeps the
  `session` category and bilingual descriptions. The PR is open and mergeable; its upstream
  check was queued when this record was written, and the fork has no permission to merge it.
  Until upstream merges and rebuilds, the old directory page and its npm association can lag.

**Historical evidence for `dsh-intent-router` 1.1.0 and earlier** (old package name; retained as
history, not as a claim about `dsh-myintent` 2.0.0):

- **Historical — published `dsh-intent-router@1.1.0`:** npm `latest` was `dsh-intent-router@1.1.0`
  at the time of that release, and the public,
  non-draft, non-prerelease GitHub Release was `dsh-intent-router@1.1.0` on the annotated
  tag at commit `c043d28fce9f7daf0091a6336733565acc627287`. npm and GitHub serve the same
  13-file, 52,269-byte tarball with SHA-256
  `73776929de04a8ca0418f6cb5678921448516e443ed6ad2ff008a86254f425b7`, matching the annotated
  tag's `pack-content-sha256` `cf0e69b89c699cfa8b5aa96b69b4132efe5b0b918ae24286739f9d1c4203f398`.
  The [release workflow run](https://github.com/angel291592/dsh-myintent/actions/runs/50074763964)
  completed every step. npm metadata names `GitHub Actions` as the OIDC publisher and its SLSA
  provenance points to `.github/workflows/release.yml` at the tag. A fresh isolated DSH
  `0.3.0-rc.3` profile installed `dsh-intent-router@1.1.0` from npm, composed the plugin layer,
  matched the installed client bytes, and removed it cleanly.
- **Historical — desktop plugin source (`dsh-intent-router@1.1.0`):** The Windows Desktop profile was switched from a linked local checkout
  to the published npm package `dsh-intent-router@1.1.0` through DSH plugin management. The
  installed package has the 13 published files, its `client.js` matches the source, DSH lists the
  source as `dsh-intent-router@1.1.0`, and the plugin reloaded live with its `read` action still
  working. The profile now records the npm version as a registry-installed bundle eligible for
  DSH update checks.
- **Historical — plugin directory (1.1.0 era):** [awesome-dsh-plugin PR #24005](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24005)
  was merged on 2026-12-17 UTC (merge commit `619f08d5cebbf80f15e1157173e94ccea5a62d4c`), and
  the plugin had a directory page under the old repository name `angel291592/Intent-Router`
  under `session` (Sessions & Messages). At this check the nightly npm-link probe and the published
  market catalog had not refreshed since the merge, so the page can temporarily show only the
  GitHub install source and "no verified npm package linked" while npm already hosts
  `dsh-intent-router@1.1.0`. The directory name `angel291592/Intent-Router` is the repository
  name; the npm package name is `dsh-intent-router`.
- **Historical — 1.1.0 offline verification:** All six runtime files passed syntax checks and the four Node suites passed
  **72/72**. These include source-aware comparisons, stale checks, grouped actions, and
  rejecting two drafts then restoring just the second. The staged 13-file archive installed
  and uninstalled in an isolated DSH `0.3.0-rc.3` web profile. The installed client matched
  the source byte for byte, and the plugin layer appeared on install and disappeared on removal.
- **Historical — 1.1.0 desktop interaction:** In a new Chinese desktop conversation we opened the dock,
  checked the first-use example, wrote and edited a fictional goal, verified the change preview
  and save receipt, used More → Undo and confirmed that the original returned. Adding a criterion
  displayed one unchecked item; opening details focused that row. These were live control and
  position checks, not a screenshot comparison. The separate web sign-in was not completed.
  The proposal choices and rejection cases were tested offline. Browser theme/width combinations,
  screen-reader output and live model responses were not independently retested for 1.1.0.

**Historical evidence for `dsh-intent-router` 1.0.0 and earlier** (old package name; pre-2.0.0
plugin screenshots were removed from the repository when the 2.0.0 interface replaced them):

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

Use a recoverable profile for any trial. Install the 2.0.0 release with
`dsh plugin --profile <profile> add dsh-myintent@2.0.0`. To upgrade from `dsh-intent-router`
1.x, remove the old package first (`dsh plugin --profile <profile> remove dsh-intent-router`),
then install `dsh-myintent@2.0.0` in the same profile. Intent records already stored in session
logs remain usable because the projection name and record format did not change. Do not install
both packages together.

To roll back to the previous package line, remove `dsh-myintent` and reinstall
`dsh-intent-router@1.1.0` (or `dsh-intent-router@1.0.0` for the older line). The older package
does not include the 2.0.0 waiting copy or the redesigned interface. Historical 1.0.0 install and
remove checks ran in isolated profiles through the installed DSH CLI, both from its tarball and
from npm; removal removed the old profile dependency and composed layer while the uninstalled
profile's session directory and recorded session file remained intact. Old npm versions, tags,
and releases are not overwritten. Do not edit profile files by hand or copy plugin files into
DSH.

1. Use a DSH profile you can restore. Confirm DSH satisfies the manifest range
   (`^0.3.0-rc.2`; earlier lines were checked on `0.3.0-rc.3`) and record the
   disable/uninstall path.
2. Load only the artifact prepared and verified for that trial. Confirm the command exits 0, the
   profile dependency and bundle layer name `dsh-myintent` are present, and the installed
   package version matches the requested release (`2.0.0`).
3. Open a **new** conversation. Check:
   - without a session the dock keeps its disabled guidance and during loading it keeps the
     loading copy; with a first message and no goal it shows "AI will share its understanding
     within minutes" / "AI 将在数分钟内写出对你的理解" together with the full waiting note
     only while the turn is actually running, then switches to "No intent recorded for this
     turn" / "这一轮还没有写下意图" with the neutral quiet note once the turn ends;
   - the dock shows the fixed intent label and source, a single-line summary at real width with its
     full text still available, a separate pending marker, the wide or short entry label, and the
     existing mode selector; in an approved wide layout check the summary is about 60% and in
     320–390 CSS px narrow layouts check wrapping without horizontal overflow;
   - the entry button opens the right-sidebar pane or the same-session inline editor without
     sending, saving, or waking the AI, and a visible pane is not duplicated by the dock;
   - `/ir-intent` is listed and `intent_alignment` is registered; the title, description, and icon
     match the `dsh-myintent` metadata and icon; existing conversations and ordinary chat still
     work.
4. Run foreground cases with fictional inputs: the first live request
   opens the pane at most once; existing tabs are not replaced; refresh/reopen does not replay the
   auto-open; team board, task title, terminal, and subagent tabs continue to work. Check that a
    clear deliverable gets a verified `AI draft` before side-effecting work or final delivery,
    greetings create no goal, existing goals are not overwritten, and a correction reaches the
    next main-agent step and is acknowledged; undo affects only the selected item and content
    changes invalidate old checks. A greeting whose turn ends with no goal must replace the
    minutes promise with the neutral after-turn copy. Use only fictional inputs and keep model
    calls within the approved route, account, count, and cost scope.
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
node --check scripts/release.mjs
node --test test/contract.test.js test/projection.test.js test/bridge.test.js test/bundle.test.js
node --test test/release.test.js
npm pack --dry-run --json --ignore-scripts
```

The tests cover contract protection, source labels, version conflicts, idempotency, concurrent
writes, authorization and cancellation, projection replay and caching, fork behavior, tool
correlation, locale parity, package contents, client registration, send-error mapping, manual
fallback, and auto-open suppression. `test/release.test.js` builds the package from committed
raw Git blobs, so it passes only after the candidate with the new manifest is committed; use an
independent `scripts/release.mjs build --rev <commit> --out <fresh-empty-dir>` for the release
artifact rather than packing the working tree. These tests do not replace a real-profile or
browser check.

Repository Skill checks (they cover the original Skill documentation, not the plugin runtime):

```bash
uv run --with pyyaml --with jsonschema python evals/run.py --selftest
uv run --with pyyaml --with jsonschema python evals/run.py --check-frontmatter skills/intent-router/SKILL.md
uv run --with pyyaml --with jsonschema python evals/run.py --check-docs
```

Do not run paid model evaluations as part of a plugin check.

### Recovery

- Prefer DSH's plugin manager: disable or uninstall `dsh-myintent` and confirm the dock,
  pane, command, and tool registrations are gone.
- To move between package lines, remove the installed package first (`dsh-myintent` when rolling
  back, or `dsh-intent-router` when upgrading), then install the other one in the same profile.
  Old versions remain on npm and in GitHub Releases; rolling back to `dsh-intent-router@1.1.0`
  does not bring back the 2.0.0 interface or waiting copy.
- The plugin writes nothing to the repository, user configuration files outside DSH's normal
  plugin management, or `.intent/`. Do not delete DSH sessions, old Skill files, or user data to
  recover.
- If a candidate release is replaced, keep the prior profile state or bundle location noted
  before install and restore it through the plugin manager. Never overwrite other users'
  session files or clear session logs.
- Existing session logs may contain intent records from the plugin. Disabling the plugin stops
  its projection, command, and UI; it does not rewrite history.

## Compatibility and coexistence

- **DSH version.** Manifest engine is `^0.3.0-rc.2`; earlier 1.x profile install/disable/remove/
  reinstall checks ran on `0.3.0-rc.3`. The 2.0.0 range is unchanged, and its live results are
  recorded under [Release status](#release-status) after they run. If the installed host rejects
  the version or a required service (`sessionProjections`, `commands`, `tools`) is missing, the
  plugin should not be forced; check the host version and dependency declarations instead.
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
- **Long-form post (Chinese):** 长对话真正让人不安的，不是消息多，而是不知道 AI 现在按哪一版要求在做。dsh-myintent 把 AI 已记录的理解放到你面前：准备交付什么、哪些条件不能变、什么还要你决定。你可以对着这些条目想清楚问题，而不是盲点「继续」；决定变了，只改那一条，最后用同一份意图检查交付。写客户周报时，「争取周五」不会因为一句「再压短一点」就该被当成「承诺周五」；做开发方案时，改导出范围也不等于同意把手机号一起导出。
- **Long-form post (English):** Long AI conversations get uncomfortable when you can’t tell which version of your request the AI is working from. dsh-myintent shows the understanding the AI has recorded: what it aims to deliver, what shouldn’t change, and what still needs your decision. Use it to think through the work together instead of blindly clicking Continue. When a decision changes, edit just that item, then check the result against the same intent. “Aim for Friday” should not become “promise Friday” when you shorten a client update. Changing which orders to export should not add phone numbers to the file.
- **Visuals:** use only a clean demonstration session. Pre-2.0.0 plugin screenshots were removed from the repository when the interface changed; do not present them or a synthetic screen as a 2.0.0 capture. New real captures of the 2.0.0 pane and dock are added only after they are actually taken and are recorded under [Release status](#release-status); if no real capture is available yet, keep the example in text. The plugin does not run that demonstration’s tests, and important facts still need source verification.
