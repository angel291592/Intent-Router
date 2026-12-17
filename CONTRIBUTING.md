# Contributing

English | [简体中文](CONTRIBUTING.zh-CN.md)

Issues and pull requests are welcome. Fork, branch, open a PR — direct pushes are not available.

## Issues

Say what you asked the agent, which harness and model, what it emitted, and what you expected.
Paste the `IntentSpec` if there was one. A run that asked a question it could have looked up is a
bug and worth reporting as one — include the file the answer was sitting in. For the DeepSeek
Harness plugin, also say which DSH version you used, whether the install was local, and whether
the problem was in the host (command/tool/projection) or the browser UI.

## Rules that PRs are checked against

**Zero dependencies applies to the Skill.** Nothing inside `skills/intent-router/` may require
installing anything: no `package.json`, no lockfile, no runtime. Evaluation tooling lives in
`evals/` and may use temporary dependencies through `uv run --with`.

**The DSH plugin uses native host runtimes.** The root `package.json` is the plugin bundle, not a
Skill package. Keep the bundle free of a build chain, install scripts, runtime dependencies, a
second React, and runtime imports of host client packages. Host code is ESM (`index.js` and
`src/`), the browser entry is the single `client.js` factory, and the `files` whitelist must not
include docs, evals, plans, tests, session data, or private material. Do not edit DSH itself,
another plugin, tasks boards, or user configuration in a plugin change. See
[`docs/dsh-plugin.md`](docs/dsh-plugin.md) for the state and host contracts.

**Maintainer releases.** Release tags are annotated `dsh-intent-router@<version>` tags on commits
already pushed to `main`. Verify the exact payload with `scripts/release.mjs build`, put its
`pack-content-sha256:<hex>` line in the tag message, and add public notes at
`docs/releases/<tag>.md`. Pushing the tag runs `.github/workflows/release.yml`: it tests and packs
the tagged commit from raw Git blobs, publishes through npm Trusted Publishing (OIDC) with
provenance, checks the public npm tarball against the built bytes, then publishes the GitHub
Release with the same archive. Never use a token, force a tag, or overwrite a version already on
npm. See [`docs/dsh-plugin.md`](docs/dsh-plugin.md#automated-releases).

**Plugin behavior changes need offline tests and honest status.** Run the syntax checks, the four
Node test suites, and the package dry-run described in
[`docs/dsh-plugin.md`](docs/dsh-plugin.md). Do not install the plugin into a real DSH profile,
call a real model, install/uninstall into a user's profile, or publish a release without separate
authorization; if those steps were not run, record them as unverified rather than substituting a
stub. Keep the user-only/AI-only authority split, the authorization of human-only operations, receipt
and check version anchors, fork behavior, and locale parity intact; at least one test should fail
when a contract is broken.

**No harness-specific tool names in Skill prose.** `SKILL.md` and every file in `references/`
except `harness-compat.md` describe capabilities ("whatever file-reading, search, or shell
capability your environment provides"), never tools. A name like `Read`, `Grep` or `/skill:` in
those files breaks the other twenty-five harnesses.

**Changing `SKILL.md` means re-running the evals.** Attach the report. A change to the skill's
behaviour without evidence of its effect cannot be reviewed, and the numbers in the README have to
stay traceable to a report in `evals/reports/`. A change that affects the delivered work product
should also run the delivery comparison (`--delivery`). The root plugin tests do not cover Skill
evaluation; the existing CI jobs do not run the plugin tests, so report the local plugin results
explicitly and do not present them as Skill evidence.

**Never loosen a case to make it pass.** If an evaluation case fails, the skill changes. Record
what changed in the report's iteration section.

**Bilingual docs move together.** `README.md` / `README.zh-CN.md`, `SECURITY.md` /
`SECURITY.zh-CN.md`, and `CONTRIBUTING.md` / `CONTRIBUTING.zh-CN.md` are content-equal, section
for section. A commit that changes one without the other will be asked to include it. `SKILL.md`,
`references/` and `schema/` are English only — a translated copy of the instructions would be
mistaken for the executable one and drift. Locale strings in `locale/zh.json` and
`locale/en.json` and the client dictionaries must stay in parity too.

**Honest status.** Compatibility claims use three states: `verified` (run, with a report),
`spec-compatible` (documented, not exercised), `needs-adapter` (no documented mechanism). Do not
promote a row without a report behind it — and a harness whose report is withdrawn drops back to
`spec-compatible`; it may not keep the `verified` label. The plugin remains a local candidate
until the checks and release are separately approved; record the real-profile, real-model, and
rendered-UI status precisely in `docs/dsh-plugin.md` rather than promoting an unchecked row.
`spec-compatible` or "documented" is not `verified`.

## Commits

One thing per commit. English, imperative, prefixed `feat:` / `fix:` / `docs:` / `chore:` /
`test:`.

## Running things locally

Plugin checks (offline, no model calls):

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

Skill checks:

```bash
uv run --with pyyaml --with jsonschema python evals/run.py --selftest
uv run --with pyyaml --with jsonschema python evals/run.py --check-frontmatter skills/intent-router/SKILL.md
uv run --with pyyaml --with jsonschema python evals/run.py --check-docs
uv run --with pyyaml --with jsonschema python evals/run.py --harness opencode --cases <id> --repeat 2
```

The first three Skill commands and the plugin checks are offline and cost nothing. The fourth
starts a real model session — see [`evals/README.md`](evals/README.md) for what a full suite costs
before running one.
