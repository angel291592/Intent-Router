# Security Policy

English | [简体中文](SECURITY.zh-CN.md)

## Reporting a vulnerability

Please report security issues **privately**, through GitHub's private vulnerability reporting:

**Security** tab on this repository → **Report a vulnerability**
(direct link: <https://github.com/angel291592/Intent-Router/security/advisories/new>).

Do not open a public issue for a security problem. You will get an acknowledgement, and the report
stays private until a fix is available.

## What is in scope

Intent-Router has two distinct products: a prompt-only **Skill** (`skills/intent-router/`) and a
**DeepSeek Harness plugin** (`package.json`, `index.js`, `client.js`, `src/`, `locale/`, `icon.svg`,
and the runtime guide in `docs/dsh-plugin.md`). Both are in scope, with different boundaries.

### General-purpose Skill (prompt-only)

A markdown file plus reference documents and a JSON Schema. There is no runtime, no server, and
no code that handles untrusted input on its own. The realistic issue classes are:

- A prompt-injection path where the skill's instructions cause an agent to take a harmful action
  (for example, reading or exfiltrating something the user did not intend).
- Instructions that cause an agent to write outside the workspace, or to act on an irreversible
  boundary without asking. The skill's only write is its own spec file under `.intent/` — a saved
  spec quotes the original request and the record values it probed, so in non-code domains it can
  carry customer data; whether `.intent/` is committed or ignored is the project's own decision.

### DeepSeek Harness plugin (JavaScript runtime)

The plugin registers a session projection, a host command, an AI tool, and browser UI entries in
DSH. Installing it affects every session in the DSH profile until it is disabled or uninstalled.
Realistic issue classes include:

- **Authority bypass.** Letting the AI perform user-only actions (`confirm`, `reject`, `accept`,
  `edit`, `remove`, `undo`, `restart`, `mode`, `resend`), write to another session, execute from a
  subagent, forge a command payload, or treat an Intent-Router confirmation as DSH tool approval
  or as permission to act. The plugin must not grant or override DSH permissions.
- **State and replay integrity.** Accepting forged, failed, late, or stale responses; allowing a
  second same-baseline writer to overwrite the first; letting old check results pass after content
  changes; allowing AI text to bypass locked/confirmed items; leaking parent delivery state into
  a fork; or losing serialization for concurrent writes.
- **Content and data exposure.** Letting user/model text escape the UI as HTML or executable
  references; automatically opening evidence; adding network calls, telemetry, or a separate
  content log; borrowing the plugin's wire or tool metadata to expose internal records; or
  deleting DSH session records on disable/uninstall. The session log remains the source of truth,
  and removed or disabled plugin code must not keep writing state.
- **Lifecycle and profile residue.** Leaving command, tool, projection, UI slot, or tab
  registrations, subscriptions, timers, or new prompt hints after the plugin is disabled,
  uninstalled, or reloaded, or making existing conversations unusable.
- **Packaging and supply chain.** Shipping extra files (docs, evals, plans, tests, session data,
  secrets) in the bundle; adding install scripts, a build chain, runtime dependencies, or a second
  React; importing host client packages at runtime; or bypassing the version and service checks.
- **Extension surfaces.** A weakness in the evaluation runner (`evals/run.py`) when pointed at
  untrusted fixtures.

## What is not in scope

- The behaviour of a specific harness or model, including whether a model invents facts or
  ignores an instruction. Report those as regular bugs or upstream. The plugin cannot guarantee
  that model-provided evidence or references are true.
- Vulnerabilities in DeepSeek Harness itself or in a browser; report them to that project.
- The fixtures under `evals/fixtures/` (both of them): deliberately small probe targets, not
  shipped applications.
- Whether a user commits, ignores, or shares `.intent/` files from the Skill; that is a project
  and data-handling decision.

## Supported versions

Only the latest released version is supported. Fixes land on `main`; there are no maintained
release branches yet. The DSH plugin in this tree is `dsh-intent-router` 1.0.0, targeting
DeepSeek Harness `^0.3.0-rc.2`; the earlier 0.1.0 was checked on `0.3.0-rc.3`, and 1.0.0 passed
offline, isolated-profile, live-browser, and real-model spot checks on `0.3.0-rc.3`. It is
published on npm as `dsh-intent-router@1.0.0` and in the GitHub Release tagged
`dsh-intent-router@1.0.0`. Treat unversioned local copies as development builds.
