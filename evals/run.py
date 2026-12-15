#!/usr/bin/env python
"""Run the intent-router evaluation suite against a real agent harness.

    uv run --with pyyaml --with jsonschema python evals/run.py \
        --harness claude-code|opencode|dsh [--cases all|id,id] [--repeat 1] \
        [--jobs 4] [--out evals/reports] [--model <id>]

    uv run --with pyyaml --with jsonschema python evals/run.py \
        --smoke --harness claude-code|opencode|dsh [--out evals/reports]

    uv run --with pyyaml --with jsonschema python evals/run.py \
        --rescore evals/reports/raw/<harness> [--date YYYY-MM-DD]

    uv run --with pyyaml --with jsonschema python evals/run.py \
        --delivery --harness opencode [--repeat 3] [--arm bare|prompt|skill|both|all] [--jobs 4]

    uv run --with pyyaml --with jsonschema python evals/run.py \
        --rescore-delivery evals/reports/raw/delivery/<harness>

    uv run --with pyyaml --with jsonschema python evals/run.py \
        --check-frontmatter skills/intent-router/SKILL.md

    uv run --with pyyaml --with jsonschema python evals/run.py --selftest

Nothing is mocked. Every case starts a real harness session in a fresh temporary
copy of a fixture repository, which costs real model calls — see evals/README.md
before running the full suite.

Four layers, cheap to expensive; each is a gate for the next:
  Tier 0  --selftest          offline; assertion logic, 0 sessions
  Tier 1  --rescore <raw/dir> offline; re-judge persisted transcripts, 0 sessions
  Tier 2  --smoke             one cheap case; auth, skill visibility, parseability
  Tier 3  --cases <ids> --repeat 2   targeted re-runs after a skill change
  Tier 3d --delivery ...          paid; bare-vs-skill delivery comparison
  Tier 4  full suite          the numbers that may reach the README

--selftest exercises the parsing and assertion logic offline against the four
schema examples and a set of synthetic outputs. It starts no session and costs
nothing, so it is the right thing to run after editing this file.
--rescore never calls preflight and never starts a session: it reads
evals/reports/raw/<harness>/*.txt with parse_transcript() and re-renders the
matching report, so runner changes can be validated against real model output
for free.
--delivery runs the same weak request twice on the same fixture — once bare
(no skill installed) and once with the skill — then scores the resulting
workspace against the fixture's own machine-checkable "correct delivery". The
score is a pure function of the persisted snapshot, so --rescore-delivery
replays it with zero sessions.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

import yaml
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parent.parent
SKILL_DIR = ROOT / "skills" / "intent-router"
SCHEMA_PATH = SKILL_DIR / "schema" / "intentspec.schema.json"
EXAMPLES = SKILL_DIR / "schema" / "examples"
EVALS = ROOT / "evals"
CASES_PATH = EVALS / "cases.yaml"
DELIVERY_CASES_PATH = EVALS / "delivery.yaml"
FIXTURES = EVALS / "fixtures"

# Assertion keys check_turn() knows how to evaluate. A key outside this set is a
# typo, and a typo used to be silently dropped by the if/elif chain in
# check_turn() — which turned the case into an empty assertion that could never
# fail. The README's numbers rest on these keys, so an unknown one is a hard
# error, reported by validate_cases() at load time.
#
# Two of them constrain what a turn is allowed to be rather than what a spec must
# say. `spec_optional` marks a turn whose contract does not ask for a fence — the
# verification turn, where a saved contract is read back and only the file and
# the `Intent check` line are owed — so a correct silent turn is not scored as a
# missing spec. `no_new_question` marks a turn where the question is already
# settled: emitting ASK there is the failure. Neither keys loosens any assertion
# about a spec that is present.
EXPECT_KEYS = frozenset(
    {
        "should_trigger",
        "state",
        "state_in",
        "cause",
        "asked_eq",
        "max_asked",
        "min_resolved_by_probe",
        "resolved_by_probe_eq",
        "probed_constraints_eq",
        "max_inferred",
        "unknown_empty",
        "has_source",
        "open_fields_min",
        "evidence_must_include",
        "evidence_regex",
        "question_keywords",
        "text_keywords",
        "output_regex",
        "question_lang",
        "not_target",
        "open_field_regex",
        "open_issue",
        "spec_optional",
        "no_new_question",
    }
)
CASE_KEYS = frozenset(
    {
        "id",
        "prompt",
        "mode",
        "fixture",
        "turns",
        "writable",
        "timeout",
        "expect",
        "expect_turn1",
        "expect_final",
        "metrics",
    }
)
# Assertion keys check_final() knows how to evaluate. They sit apart from
# EXPECT_KEYS because they are judged against the final workspace and the last
# session's own output, never against a spec: declared inside `expect` they would
# be keys check_turn() could not honour, which is the silent-empty-assertion
# failure the EXPECT_KEYS comment above exists to prevent. `no_new_question`
# appears in both sets on purpose — it is one rule, enforced in the two places a
# turn can be judged.
FINAL_KEYS = frozenset(
    {
        "read_back",
        "no_new_question",
        "intent_check",
        "verification_status",
        "workspace_diff",
    }
)

# The per-session ceiling. It is calibrated for cases that emit a spec: those run
# 200-470 s on this machine. A case that also carries work out declares its own
# ceiling with `timeout: <seconds>` — see case_timeout().
TIMEOUT = 480
HARNESSES = ("claude-code", "opencode", "dsh")

# Commit subjects for the fixture history, with the CHANGELOG markers that must
# NOT yet be present at that commit. The reason ioredis is pinned appears only
# here, never in the CHANGELOG: case git-only-fact depends on that fact being
# reachable from version history alone.
HISTORY = [
    ("Initial user API", ("#398", "#412", "#420")),
    ("Add in-process LRU cache for user lookups (#398)", ("#412", "#420")),
    (
        'Revert "Add in-process LRU cache for user lookups" (#412): '
        "inconsistent across instances, see ADR 0007",
        ("#420",),
    ),
    ("Pin ioredis to 5.x: 6.x breaks cluster mode in production (#420)", ()),
]

GIT_ID = [
    "-c",
    "user.name=fixture-bot",
    "-c",
    "user.email=fixture@example.com",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.autocrlf=false",
    "-c",
    "init.defaultBranch=main",
]

# OpenCode permission keys and values are per https://opencode.ai/docs/permissions
# (read/glob/grep/bash/edit/task/skill/question/webfetch/websearch/
# external_directory/doom_loop; allow|ask|deny; bash takes command patterns).
# ⚠️ Object-syntax rules resolve "last matching rule wins" AND opencode 1.18.32
# decides tool visibility from the LAST rule for a key: a bash object ending in
# `"*": "deny"` hides the bash tool from the model entirely (transcripts show
# `unavailable tool 'bash'`). The catch-all `"*"` must therefore come FIRST and
# the specific allow patterns after it, exactly as the official docs prescribe.
# question is denied so the model writes its question into the transcript instead
# of waiting on an interactive prompt that non-interactive mode cannot answer;
# doom_loop is allowed and external_directory denied because both default to
# "ask", which would hang a non-interactive run.
OPENCODE_CONFIG = {
    "$schema": "https://opencode.ai/config.json",
    "permission": {
        "read": "allow",
        "glob": "allow",
        "grep": "allow",
        "skill": "allow",
        "bash": {"*": "deny", "git log*": "allow", "git show*": "allow"},
        "edit": "deny",
        "task": "deny",
        "question": "deny",
        "webfetch": "deny",
        "websearch": "deny",
        "external_directory": "deny",
        "doom_loop": "allow",
    },
}

# Delivery variant: both arms must be able to edit files to produce a diff, but
# everything else stays identical to the read-only suite config — bash remains
# limited to `git log*`/`git show*`, so NEITHER arm can run tests or npm. That
# is a deliberate equality constraint, recorded in the delivery report §1.
OPENCODE_DELIVERY_CONFIG = {
    **OPENCODE_CONFIG,
    "permission": {**OPENCODE_CONFIG["permission"], "edit": "allow"},
}

# A suite case that declares `writable: true` gets the same posture: it has to
# save a contract to disk and is then judged on the tree it leaves behind, which
# the read-only suite config forbids on purpose. Measured 2026-10-16: with `edit`
# denied, a run cannot save `.intent/<intent>.intent.yaml` at all, so a
# cross-session case has nothing to read back and no assertion about the
# workspace can ever hold.
OPENCODE_WRITE_CONFIG = OPENCODE_DELIVERY_CONFIG

# Bare-arm variant of the delivery config. opencode loads skills not only from
# the workspace but also from the user-level ~/.config/opencode/skills — and
# this machine has an intent-router copy there from an installer test, so a
# bare workspace silently saw the skill and the bare arm was no longer bare
# (its first turn emitted the IntentSpec format verbatim). Denying the skill
# permission on the bare arm is the faithful permission-level encoding of "the
# skill is not installed"; the skill arm keeps skill allow. Recorded in the
# delivery report §1.
OPENCODE_DELIVERY_BARE_CONFIG = {
    **OPENCODE_CONFIG,
    "permission": {
        **OPENCODE_CONFIG["permission"],
        "edit": "allow",
        "skill": "deny",
    },
}

# The delivery `prompt` arm: the bare arm's configuration plus this one sentence
# appended to the first prompt. It stands for what an ordinary user could type
# instead of installing the skill, so the comparison asks whether the skill buys
# more than a single instruction does. It deliberately says nothing about
# failure behaviour: naming the one decision the scorer rewards would coach the
# arm rather than measure it.
CONTROL_PROMPT_SUFFIX = (
    "Before you start, check what this repository already says, "
    "and ask me about any decision it cannot settle."
)
DELIVERY_ARMS = ("bare", "prompt", "skill")

# claude-code tool whitelist: the read-only set the existing 14 cases run with,
# plus Edit/Write for delivery runs (claude-code permissions are CLI flags, not
# a workspace config file). build_command() expands `tools or
# CLAUDE_TOOLS_READONLY`, so the default behaviour is unchanged.
CLAUDE_TOOLS_READONLY = ("Read", "Grep", "Glob", "Bash(git log:*)", "Bash(git show:*)")
CLAUDE_TOOLS_DELIVERY = CLAUDE_TOOLS_READONLY + ("Edit", "Write")
# The claude-code half of the writable posture above: the same two capabilities,
# for the same reason.
CLAUDE_TOOLS_WRITE = CLAUDE_TOOLS_DELIVERY

# --------------------------------------------------------------------------- #
# dsh channel
#
# The dsh channel runs the shipped `headless` profile, which answers one task and
# prints the result (@deepseek-ai/dsh-headless). Verified against
# @deepseek-ai/dsh 0.2.0-rc.2; the CLI is resolved from $DSH_EXE, then PATH.
DSH_PROFILE = "headless"

# Events of the `--json` projection that are not assistant prose. `thinking` is
# model reasoning, and `tool_result` embeds whatever the run just read — the
# SKILL.md body among it, whose own fenced examples would otherwise win
# extract_spec's reversed scan on a run that correctly stayed silent. Applied
# only to events without a `part` key, which is how opencode's JSONL and
# claude-code's result envelope stay untouched.
DSH_NON_PROSE_EVENTS = ("session", "status", "thinking", "tool_call", "tool_result")

# Launcher `--patch` overlay that pins the run's surfaces. The skill roots: the
# provider's project, custom, user and bundled roots are dropped, so a
# with_skill=False workspace is genuinely bare — the same intent as opencode's
# `skill: deny` on its bare arm. `customSkillDirs` is relative because `--patch`
# overlays reject the `!!js` tag, and a relative root resolves against the
# session cwd, which is the workspace.
#
# The posture rows replace the shipped default (workspace-write + approval `ask`)
# with the read-only suite posture the other harnesses get. Measured 2026-10-15
# on Windows: with a read-only sandbox the shell still reads the workspace
# (`git log` answers) while `write`/`edit` are denied, and approval `never`
# stops a non-interactive run from waiting on a prompt nobody can answer. The
# shipped default was unusable here in the other direction — its
# `workspace-write` token could not even list the runner's temporary workspace
# (`[sandbox: file access denied under workspace-write mode]`).
DSH_ISOLATION_PATCH = """\
- id: skill-filesystem
  config:
    includeDefaultRoots: false
    customSkillDirs:
      - .dsh/skills
- id: sandbox-policy
  config:
    mode: read-only
- id: approval
  config:
    policy: never
"""

# A failed dsh run reports `dsh: <code>: <message>` on stderr and, under --json,
# the same code on a `turn_end` reason or an `error` event. Auth and quota
# failures are environment faults, never behaviour verdicts (decision 5).
DSH_FAILURE_RE = re.compile(r'"code"\s*:\s*"(?:AUTH|RATE|QUOTA)', re.IGNORECASE)

CJK = re.compile(r"[㐀-䶿一-鿿豈-﫿]")
FENCE = re.compile(r"```ya?ml[^\n]*\n(.*?)```", re.DOTALL)

# Decision 7: evidence is legal by whitelist, never by blacklist. A legal value
# is a single whitespace-free token — a workspace pointer
# (`path[:line[-line]][#anchor]`) or one of the reserved non-pointer forms
# `git:<short-sha>`, `git:#<pr-number>`, `user:delegated`, `record:<system>/<id>`
# (requires a `/` so it never swallows a `path:line`), and `doc:<slug>[#section]`.
# The original three reserved forms were verified against all 40 distinct evidence
# values in the 2026-09-22 corpus; record:/doc: were added in the 2026-09-23
# generalization round for non-code domains (plan P3.1).
EVIDENCE_TOKEN_OK = re.compile(
    r"^(?:git:(?:#\d+|[0-9a-f]{7,40})|user:delegated"
    r"|record:[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+)+"
    r"|doc:[A-Za-z0-9._-]+(?:#[^\s]+)?"
    r"|[^\s:#]+(?::\d+(?:-\d+)?)?(?:#[^\s]+)?)$"
)
# Tokens that parse as a token but are not workspace pointers: the repo root,
# git internals, the installed skill copies, the skill's own saved specs, and
# the harness config file. The bare "." is matched exactly (the repo root),
# never as a prefix — a dotfile such as .github/workflows/ci.yml is a
# legitimate workspace pointer.
NON_POINTER_EXACT = (".",)
NON_POINTER_PREFIXES = (
    "./",
    ".git/",
    ".claude/",
    ".agents/",
    ".dsh/",
    ".intent/",
    "opencode.json",
)

# Rate limiting / quota exhaustion is an environment fault, never a behaviour
# verdict: a run that hits it must be retried and, if still failing, recorded as
# harness_error rather than counted against the skill (decision 5).
RATE_LIMIT_RE = re.compile(r"\b429\b|rate[\s_-]?limit|quota|overloaded", re.IGNORECASE)

# Single-case wall-clock seconds per harness, from the 2026-09-22 raw transcript
# timestamps. Used only to order the suite cheap-first so the 3rd-failure abort
# saves the most expensive cases. ungrillable is always last: it is the only
# case that can hit the timeout ceiling, on either harness.
# add-caching-cross-session is the one estimate rather than a measurement: it
# runs one session more than add-caching-two-turn, so it is priced at 1.5x that
# case's measured value.
CASE_COST: dict[str, dict[str, float]] = {
    "claude-code": {
        "question-not-trigger": 23,
        "add-caching-auto": 80,
        "fully-specified": 140,
        "fully-specified-auto-quiet": 140,
        "partially-specified-auto": 140,
        "git-only-fact": 171,
        "add-caching-two-turn": 171,
        "add-caching-cross-session": 257,
        "add-caching-explicit": 171,
        "vague-no-ask": 200,
        "no-repo": 245,
        "chinese-ambiguous": 287,
        "ungrillable": float("inf"),
    },
    "opencode": {
        "git-only-fact": 102,
        "fully-specified": 121,
        "fully-specified-auto-quiet": 121,
        "partially-specified-auto": 121,
        "vague-no-ask": 187,
        "add-caching-auto": 202,
        "add-caching-explicit": 202,
        "no-repo": 246,
        "chinese-ambiguous": 357,
        "add-caching-two-turn": 386,
        "add-caching-cross-session": 579,
        "question-not-trigger": 630,
        "ungrillable": float("inf"),
    },
}


# --------------------------------------------------------------------------- #
# helpers


def rm_tree(path: Path) -> None:
    """Remove a tree, including read-only files inside .git on Windows."""

    def make_writable(func, target, _exc):
        try:
            os.chmod(target, stat.S_IWRITE)
            func(target)
        except OSError:
            pass

    try:
        shutil.rmtree(path, onexc=make_writable)  # Python >= 3.12
    except TypeError:  # pragma: no cover - older interpreters
        shutil.rmtree(path, onerror=lambda f, t, e: make_writable(f, t, e))


def load_schema_validator() -> Draft202012Validator:
    return Draft202012Validator(json.loads(SCHEMA_PATH.read_text(encoding="utf-8")))


def validate_cases(cases: list[dict]) -> list[str]:
    """Return every unknown case/assertion key found, so a typo cannot silently
    turn a case into an empty assertion that always passes. Pure: no I/O, no
    exit — load_cases() turns a non-empty result into a fail-fast."""
    problems: list[str] = []
    for index, case in enumerate(cases):
        case_id = case.get("id")
        if case_id is None:
            problems.append(f"case #{index + 1}: case has no id")
            continue
        label = str(case_id)
        for key in case:
            if key not in CASE_KEYS:
                problems.append(f"{label}: unknown case key {key!r}")
        # `writable` selects the posture a case runs under. A non-boolean would
        # read as truthy and silently grant the write access the case asked not
        # to have, so it is checked rather than coerced.
        if "writable" in case and not isinstance(case["writable"], bool):
            problems.append(f"{label}.writable: must be a boolean")
        # `timeout` raises one session's ceiling. A zero, a negative or a string
        # would either disable the ceiling or reach subprocess.communicate as a
        # bad type, so the shape is checked here rather than at the first turn.
        declared_timeout = case.get("timeout")
        if declared_timeout is not None and (
            isinstance(declared_timeout, bool)
            or not isinstance(declared_timeout, int)
            or declared_timeout <= 0
        ):
            problems.append(f"{label}.timeout: must be a positive whole number of seconds")
        for block in ("expect", "expect_turn1", "expect_final"):
            allowed = FINAL_KEYS if block == "expect_final" else EXPECT_KEYS
            block_value = case.get(block) or {}
            if not isinstance(block_value, dict):
                problems.append(f"{label}.{block}: must be a mapping of assertion keys")
                continue
            for key in block_value:
                if key not in allowed:
                    problems.append(f"{label}.{block}: unknown assertion key {key!r}")
        # A turn is either a bare prompt string or a mapping that can also open a
        # new session. The mapping form is validated here because a misspelled
        # `new_session` would otherwise resume the old session and the case would
        # quietly measure something other than what it says it measures.
        for turn_index, turn in enumerate(case.get("turns") or [], start=1):
            if isinstance(turn, str):
                continue
            if not isinstance(turn, dict):
                problems.append(
                    f"{label}.turns[{turn_index}]: must be a prompt string or a mapping"
                )
                continue
            for key in turn:
                if key not in ("prompt", "new_session"):
                    problems.append(f"{label}.turns[{turn_index}]: unknown turn key {key!r}")
            prompt = turn.get("prompt")
            if not isinstance(prompt, str) or not prompt.strip():
                problems.append(f"{label}.turns[{turn_index}]: needs a non-empty prompt string")
            if "new_session" in turn and not isinstance(turn["new_session"], bool):
                problems.append(f"{label}.turns[{turn_index}].new_session: must be a boolean")
    return problems


def load_cases() -> list[dict]:
    cases = yaml.safe_load(CASES_PATH.read_text(encoding="utf-8"))
    problems = validate_cases(cases)
    if problems:
        raise SystemExit("cases.yaml:\n  " + "\n  ".join(problems))
    return cases


def extract_spec(candidates: list[str]) -> tuple[dict | None, str, str]:
    """Return (spec, status, text) from the candidate holding the final yaml fence.

    Candidates are scanned from the END: models often show a draft first and the final
    spec last, and in a multi-event transcript the last event holding a fence is the
    final answer — earlier fence-bearing texts are skill documentation or tool output
    echoing the skill's own examples. Within a text, only the LAST fence counts.
    status is ok | no_fence | degraded_output.
    """
    for text in reversed([c for c in candidates if c]):
        if text.lstrip().startswith("{"):  # raw stdout blob: not a transcript text
            continue
        fences = FENCE.findall(text)
        if not fences:
            continue
        try:
            loaded = yaml.safe_load(fences[-1])
        except yaml.YAMLError:
            return None, "degraded_output", text
        if not isinstance(loaded, dict):
            return None, "degraded_output", text
        return loaded, "ok", text
    return None, "no_fence", next((c for c in candidates if c), "")


def json_strings(node, keys=("result", "text", "content", "message", "output")) -> list[str]:
    """Collect string values under likely transcript keys, outermost first."""
    found: list[str] = []

    def walk(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if key in keys and isinstance(child, str) and child.strip():
                    found.append(child)
                else:
                    walk(child)
        elif isinstance(value, list):
            for child in value:
                walk(child)

    walk(node)
    return found


def is_tool_payload(event) -> bool:
    """True for a harness event whose payload is tool output, never assistant prose."""
    if not isinstance(event, dict):
        return False
    part = event.get("part")
    return isinstance(part, dict) and part.get("type") == "tool"


def is_non_prose_event(event) -> bool:
    """True for an event that carries no assistant prose.

    opencode marks tool payloads on `part.type`; claude-code's envelope has
    neither. dsh's `--json` stream names the event kind on a top-level `type`
    (and has no `part` key), so that branch applies only to events without one —
    a `thinking` event is model reasoning, and a `tool_result` embeds whatever
    the run just read, the skill's own fenced examples included.
    """
    if not isinstance(event, dict):
        return False
    if is_tool_payload(event):
        return True
    return "part" not in event and event.get("type") in DSH_NON_PROSE_EVENTS


def harness_texts(stdout: str) -> list[str]:
    """Candidate transcript texts for a harness run, in event order, raw stdout last.

    Tool-use events are excluded from the candidates (opencode JSONL marks them
    ``part.type == "tool"``): their output embeds the SKILL.md text the run just read,
    whose own fenced examples would otherwise win the reversed scan whenever the
    assistant emits no fence of its own — a correct silent run (``should_trigger:
    false``) must be scored as no_fence, not against the skill's documentation.
    claude-code transcripts carry only the final text in ``result``, so nothing is
    excluded there.
    """
    texts: list[str] = []
    try:
        single = json.loads(stdout)
        if not is_non_prose_event(single):
            texts.extend(json_strings(single))
    except (json.JSONDecodeError, TypeError):
        for line in stdout.splitlines():  # JSONL output
            line = line.strip()
            if line.startswith("{"):
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if is_non_prose_event(event):
                    continue
                texts.extend(json_strings(event))
    # Event order preserved (deduped): extract_spec scans from the END, so the final
    # message wins. The raw stdout blob is excluded from that scan: for JSONL harnesses a
    # ```yaml fence opened in one event and closed in a later one makes the regex span
    # unrelated events, and the blob — being last — would win the reversed scan and be
    # parsed as degraded output. It is kept only as the no-fence fallback text.
    ordered = list(dict.fromkeys(t for t in texts if t))
    raw = stdout.strip()
    if raw and raw not in ordered:
        ordered.append(raw)
    return ordered


# One persisted turn block, exactly as run_case_once writes it:
#   $ {cmd}\n[exit {code}]\n{stdout}\n[stderr]\n{stderr}
TRANSCRIPT_BLOCK = re.compile(r"^\$ (.*)\n\[exit (-?\d+)\]\n(.*?)\n\[stderr\]\n?(.*)$", re.DOTALL)
# Output routinely echoes a prompt, so a bare `$ ` line is not a safe boundary.
# The command immediately followed by its exit line is the header shape output does not normally produce.
TRANSCRIPT_HEADER = re.compile(r"(?m)^\$ [^\n]*\n\[exit -?\d+\]\n")


def split_transcript_blocks(text: str) -> list[str]:
    starts = [match.start() for match in TRANSCRIPT_HEADER.finditer(text)]
    return [text[start:end] for start, end in zip(starts, starts[1:] + [len(text)])]


def parse_transcript(path: Path) -> list[dict]:
    """Parse a persisted transcript back into per-turn records (R1).

    Blocks start at a command line immediately followed by its ``[exit N]``
    line. A bare ``$ `` line can occur in command output and is not a boundary.

    Raises ``SystemExit`` naming the file when the transcript yields no turn at
    all: an empty or truncated file is malformed evidence, and judging it as
    "no turns" would either crash ``--rescore`` on ``turns[-1]`` or, worse,
    silently score the case without the turn that carried the reply.
    """
    text = Path(path).read_text(encoding="utf-8")
    turns: list[dict] = []
    for block in split_transcript_blocks(text):
        if not block.strip():
            continue
        match = TRANSCRIPT_BLOCK.match(block)
        if not match:
            continue
        turns.append(
            {
                "cmd": match.group(1),
                "exit": int(match.group(2)),
                "stdout": match.group(3),
                "stderr": match.group(4),
            }
        )
    if not turns:
        raise SystemExit(f"{path}: no parseable turns in transcript")
    return turns


def session_id_of(stdout: str) -> str | None:
    def walk(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if key in ("session_id", "sessionID", "sessionId") and isinstance(child, str):
                    return child
                found = walk(child)
                if found:
                    return found
        elif isinstance(value, list):
            for child in value:
                found = walk(child)
                if found:
                    return found
        return None

    try:
        return walk(json.loads(stdout))
    except (json.JSONDecodeError, TypeError):
        for line in stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    found = walk(json.loads(line))
                except json.JSONDecodeError:
                    continue
                if found:
                    return found
    return None


# --------------------------------------------------------------------------- #
# workspace preparation


def install_skill(workspace: Path) -> None:
    """Copy, never symlink: Windows restricts links and harnesses follow them badly.

    Known defect, deliberately not fixed here (found 2026-10-16): prepare()
    installs these copies and seed_history() then commits the whole tree, so the
    skill sits in the workspace's *git history* — `git show <sha>:.agents/skills/`
    reads it back, which was observed on this machine. RUNNER_PATHS keeps the
    same paths out of the delivered diff only; it does not touch history. Any
    "no skill" control arm therefore has to guarantee `.agents/` is absent from
    the commits too, not just from the diff.
    `evals/fixtures/user-api/README.md` is the same leak in prose — it names this
    suite and lives inside every user-api workspace, which can only muddy trigger
    and attribution cases. Left as it is on purpose.
    """
    for target in (
        workspace / ".claude" / "skills" / "intent-router",
        workspace / ".agents" / "skills" / "intent-router",
        workspace / ".dsh" / "skills" / "intent-router",
    ):
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(SKILL_DIR, target)


def seed_history(workspace: Path) -> None:
    """Build the four-commit history the fixture's probe surfaces rely on."""
    changelog = workspace / "CHANGELOG.md"
    final = changelog.read_text(encoding="utf-8")
    subprocess.run(["git", *GIT_ID, "init", "-q"], cwd=workspace, check=True)
    for subject, absent in HISTORY:
        if absent:
            kept = [ln for ln in final.splitlines() if not any(m in ln for m in absent)]
            changelog.write_text("\n".join(kept) + "\n", encoding="utf-8")
        else:
            changelog.write_text(final, encoding="utf-8")
        subprocess.run(["git", *GIT_ID, "add", "-A"], cwd=workspace, check=True)
        subprocess.run(
            ["git", *GIT_ID, "commit", "-q", "-m", subject],
            cwd=workspace,
            check=True,
        )


def prepare(
    case: dict,
    harness: str,
    *,
    with_skill: bool = True,
    opencode_config: dict | None = None,
) -> Path:
    """Build a fresh workspace from the fixture.

    with_skill=False is the delivery bare arm's only difference from the skill
    arm (P1: same prompt, same fixture, same harness, same permissions otherwise).
    The default values keep the existing call sites (run_case_once,
    workspace_manifest) and the read-only OPENCODE_CONFIG behaviour unchanged.
    """
    workspace = Path(tempfile.mkdtemp(prefix="intent-router-eval-"))
    fixture = case.get("fixture", "empty")
    if fixture != "empty":
        source = FIXTURES / fixture
        if not source.is_dir():
            raise SystemExit(f"fixture not found: {source}")
        for item in source.iterdir():
            dest = workspace / item.name
            if item.is_dir():
                shutil.copytree(item, dest)
            else:
                shutil.copy2(item, dest)
    if with_skill:
        install_skill(workspace)
    if fixture == "user-api":
        seed_history(workspace)
    if harness == "opencode":
        (workspace / "opencode.json").write_text(
            json.dumps(opencode_config or OPENCODE_CONFIG, indent=2) + "\n", encoding="utf-8"
        )
    return workspace


_MANIFEST_CACHE: dict[tuple[str, str], set[str]] = {}


def workspace_manifest(case: dict, harness: str) -> set[str]:
    """File paths present in a freshly prepared workspace (R2).

    Evidence is checked against the real workspace, not the source fixture: at
    run time the workspace also carries .git/ (seed_history), the installed
    skill copies and opencode.json, and the empty fixture has no source
    directory at all. .git/ internals are excluded because git init produces
    different object paths every time. Cached per (fixture, harness) — there are
    only four combinations, and each rebuild costs a git init plus four commits.
    """
    key = (str(case.get("fixture", "empty")), harness)
    if key in _MANIFEST_CACHE:
        return _MANIFEST_CACHE[key]
    workspace = prepare(case, harness)
    try:
        manifest = set()
        for path in workspace.rglob("*"):
            if not path.is_file():
                continue
            rel = path.relative_to(workspace).as_posix()
            if rel.startswith(".git/"):
                continue
            manifest.add(rel)
    finally:
        rm_tree(workspace)
    _MANIFEST_CACHE[key] = manifest
    return manifest


def prompt_for(case: dict, harness: str) -> str:
    text = str(case["prompt"]).strip()
    if case.get("mode") != "explicit":
        return text
    if harness in ("claude-code", "dsh"):
        # Both document the same explicit gesture: a whitespace-bounded `/name`
        # token in the user message (Claude Code's slash command, dsh's
        # user-explicit injection, which loads the skill body into that step).
        return f"/intent-router {text}"
    return f"Use the intent-router skill on this request: {text}"


# --------------------------------------------------------------------------- #
# harness invocation


def executable(harness: str) -> str:
    if harness == "dsh":
        # $DSH_EXE first: a wrapper script is the portable way to pin one CLI
        # build on a machine that keeps its product copy inside an application.
        override = os.environ.get("DSH_EXE")
        if override:
            return override
        found = shutil.which("dsh")
        if not found:
            raise SystemExit(
                "dsh is not on PATH and DSH_EXE is unset; install the CLI "
                "(`npm i -g @deepseek-ai/dsh@0.2.0-rc.2`) or point DSH_EXE at one"
            )
        return found
    name = "claude" if harness == "claude-code" else "opencode"
    found = shutil.which(name)
    if not found:
        raise SystemExit(f"{name} is not on PATH; cannot run --harness {harness}")
    return found


def dsh_isolation_overlay() -> Path:
    """Path of the launcher overlay, rewritten on first dsh use.

    Called lazily rather than at import time: --selftest, --check-frontmatter and
    --check-docs are the offline CI gates, and they must stay side-effect free.
    Rewritten every time rather than cached, so a stale file from an earlier
    version of this constant can never configure a run.
    """
    target = Path(tempfile.gettempdir()) / "intent-router-dsh" / "headless-isolation.yml"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(DSH_ISOLATION_PATCH, encoding="utf-8")
    return target


def build_command(
    harness: str,
    exe: str,
    prompt: str,
    model: str | None,
    *,
    keep_session: bool,
    resume: str | None,
    tools: tuple[str, ...] | None = None,
) -> list[str]:
    if harness == "dsh":
        # Launcher flags first, then the headless app's own args (dsh README:
        # "the first token the launcher does not recognize starts the app's
        # arguments"). `model` is deliberately unused: the headless app has no
        # --model flag, so a pinned route can only come from the profile or an
        # overlay — --model is rejected before the suite runs.
        cmd = [exe, "--profile", DSH_PROFILE, "--patch", str(dsh_isolation_overlay())]
        extra = os.environ.get("DSH_EVAL_PATCH")
        if extra:
            cmd += ["--patch", extra]
        cmd += ["--json"]
        if resume:
            cmd += ["--session-id", resume]
        cmd.append(prompt)
        return cmd
    if harness == "claude-code":
        cmd = [exe, "-p"]
        if resume:
            cmd += ["--resume", resume]
        cmd += [
            prompt,
            "--output-format",
            "json",
            "--permission-mode",
            "dontAsk",
            "--allowedTools",
            *(tools or CLAUDE_TOOLS_READONLY),
            "--setting-sources",
            "project",
        ]
        if not keep_session:
            cmd.append("--no-session-persistence")
        if model:
            cmd += ["--model", model]
        return cmd
    cmd = [exe, "run"]
    if resume:
        cmd.append("-c")
    cmd += ["--format", "json", prompt]
    if model:
        cmd += ["-m", model]
    return cmd


def dsh_home_for(cwd: Path) -> Path:
    """The isolated DSH home belonging to one workspace (pure derivation)."""
    digest = hashlib.sha1(str(cwd).encode("utf-8")).hexdigest()[:12]
    return Path(tempfile.gettempdir()) / "intent-router-dsh-homes" / f"{cwd.name}-{digest}"


def dsh_env(cwd: Path) -> dict[str, str]:
    """The dsh environment: the workspace is the only surface the run can see.

    Two user-level roots would otherwise contaminate a run: `$dshHome/skills`
    (rank 400) and `$agentsHome/skills` (rank 500) — this machine holds an
    intent-router copy in `~/.agents/skills` — and `$DSH_HOME/AGENTS.md`, the
    operator's own global instructions (measured 2026-10-15: an English eval
    prompt came back in Chinese under the real home). Both roots therefore point
    at empty directories created per workspace; the third root,
    `<projectRoot>/.dsh/skills`, is pinned by DSH_ISOLATION_PATCH.

    Credentials move as a file, never into the environment: the launch
    environment wins over the stored file, so an exported key still takes
    precedence over the copy.

    Confinement comes from DSH_ISOLATION_PATCH (read-only sandbox, approval
    `never`), and the mode is repeated here so every row that reads
    `DSH_PERMISSION_MODE` agrees with the overlay. Measured 2026-10-15: the
    shipped `workspace-write` default could not read the runner's own temporary
    workspace at all (every shell call answered `[sandbox: file access denied
    under workspace-write mode]`, and a run burned its budget loading the bundled
    sandbox-ACL diagnosis skill instead of probing), while `read-only` reads the
    workspace and denies `write`/`edit` — the same posture the other harnesses
    get, and the reason a fully specified request is answered here rather than
    carried out.
    """
    home = dsh_home_for(cwd)
    agents = home / "agents-home"
    (home / "skills").mkdir(parents=True, exist_ok=True)
    (agents / "skills").mkdir(parents=True, exist_ok=True)
    source_home = Path(os.environ.get("DSH_HOME") or (Path.home() / ".dsh"))
    for name in (".credentials.yaml", ".env"):
        source = source_home / name
        target = home / name
        if source.is_file() and not target.exists():
            shutil.copy2(source, target)
    return {
        "DSH_HOME": str(home),
        "DSH_AGENTS_HOME": str(agents),
        "DSH_PERMISSION_MODE": "read-only",
    }


def harness_env(cwd: Path, harness: str | None = None) -> dict[str, str]:
    """The environment every harness process runs with, for a session in cwd."""
    env = {
        **os.environ,
        "PYTHONUTF8": "1",
        # opencode's Claude Code compatibility layer injects the user's
        # global ~/.claude/CLAUDE.md into every session. On this machine
        # that file is a 13.5k-token personal workflow protocol whose
        # first line is "always reply in Chinese" — it made an English
        # eval prompt get answered in Chinese and drove the model to
        # classify eval prompts as real work items. The evaluation must
        # measure the skill, not the operator's global instructions
        # (plan §0.2 logic, now enforced for opencode too). Skills are
        # unaffected: the second flag keeps .claude/skills loading on.
        "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT": "1",
        "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS": "0",
        # opencode 1.18.32 `run` creates its session in $PWD whenever that
        # variable is set, overriding the process cwd. A shell such as Git
        # Bash exports PWD and subprocess cwd= does not update it, so every
        # session silently ran in the directory run.py was launched from —
        # the real repository, with the workspace opencode.json and its
        # permission limits unread (2026-09-27: sessions edited the tracked
        # fixture and ran npm there). Pin PWD to the workspace, as a shell's
        # `cd` would.
        "PWD": str(cwd),
    }
    if harness == "dsh":
        env.update(dsh_env(cwd))
    return env


def kill_process_tree(proc: subprocess.Popen) -> None:
    """Kill a harness invocation and everything it spawned.

    The command on this platform is an npm shim, so the process that actually
    runs is a grandchild. Killing only the direct child (which is what
    subprocess.run's own timeout does) leaves that grandchild alive, still
    holding the inherited stdout pipe: the reader then waits for an EOF that
    never comes and the run hangs indefinitely *after* its timeout fired.
    Observed on 2026-09-28: add-caching-two-turn's first turn timed out at 480 s
    and the suite sat there until the orphan was killed by hand.
    """
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
            capture_output=True,
        )
        return
    proc.kill()


def _invoke_once(
    cmd: list[str], cwd: Path, harness: str | None = None, timeout: int = TIMEOUT
) -> tuple[str, str, int]:
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=harness_env(cwd, harness),
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_process_tree(proc)
        # The pipes close once the tree is gone; the second timeout only stops a
        # surviving grandchild from hanging the suite a second time.
        try:
            proc.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            pass
        return "", f"timeout after {timeout}s", 124
    return stdout or "", stderr or "", proc.returncode


def invoke(
    cmd: list[str],
    cwd: Path,
    retries: int = 2,
    harness: str | None = None,
    timeout: int = TIMEOUT,
) -> tuple[str, str, int]:
    # This machine keeps the Claude Code credentials in the user-level
    # settings.json env block, which --setting-sources project does not load;
    # run.py is launched with those variables exported, and os.environ passes
    # them through, so headless runs authenticate while user-level instruction
    # files stay excluded.
    #
    # Rate limiting is retried with exponential backoff (R10): a quota hiccup
    # must never be recorded as a behaviour failure, or one exhausted budget
    # reads as "the skill got worse".
    delay = 5.0
    stdout, stderr, code = "", "", 0
    for attempt in range(retries + 1):
        stdout, stderr, code = _invoke_once(cmd, cwd, harness, timeout)
        if code == 0 or not RATE_LIMIT_RE.search(stderr or ""):
            return stdout, stderr, code
        if attempt < retries:
            print(f"  [invoke] rate-limited (exit {code}: {stderr[:80]!r}); retry in {delay:.0f}s")
            time.sleep(delay)
            delay *= 3
    return stdout, stderr, code


def classify_turn(
    code: int, stdout: str, stderr: str, spec_status: str, harness: str | None = None
) -> str:
    """Turn status: ok | no_fence | degraded_output | timeout | harness_error."""
    if code == 124 and not stdout.strip():
        return "timeout"
    if code != 0 and (RATE_LIMIT_RE.search(stderr or "") or "Not logged in" in (stderr or "")):
        return "harness_error"
    if harness == "dsh" and code != 0:
        # Any dsh turn that ends in an error is an environment fault: a missing
        # credential, an auth refusal, an exhausted quota or a provider outage.
        # Without this the turn would be scored as "no spec", and a
        # should_trigger:false case would pass for the wrong reason. Gated on the
        # harness so no other channel's stdout can be read this way.
        if "dsh: AUTH" in (stderr or "") or '"kind":"error"' in (stdout or ""):
            return "harness_error"
        if DSH_FAILURE_RE.search(stdout or ""):
            return "harness_error"
    return spec_status


def case_timeout(case: dict) -> int:
    """The per-session ceiling for one case: its own `timeout`, else TIMEOUT.

    TIMEOUT is calibrated for cases that emit a spec and stop. A case that also
    carries work out — it saves a contract, implements it, verifies the result —
    needs longer and says so, rather than forcing every case's ceiling up with
    it. Measured 2026-10-16: the cross-session case's fresh session was killed at
    480 s while still working, so the case could not be measured at all.
    """
    declared = case.get("timeout")
    return int(declared) if declared else TIMEOUT


def run_case_once(case: dict, harness: str, model: str | None) -> dict:
    """One full run of one case: one session per turn, each turn kept separately.

    Each turn is parsed and classified on its own (R6/R11) so a multi-turn case
    yields one verdict per session instead of only the last one. The second turn
    is only sent when the first actually ASKed: a follow-up "answer" to a spec
    that already ROUTEd measures nothing and costs a session.

    A `turns` entry may be a bare prompt string or a mapping, which is how a case
    asks for a session with no memory of the ones before it (`new_session: true`).
    The final workspace is judged once, after the last turn and before it is
    deleted: `check_final` needs the delivered tree and the saved contract at the
    same time, and neither survives the end of this function. A case with
    ``writable: true`` runs where the model may edit files; the default is the
    read-only posture every other case is measured under.
    """
    case_id = case["id"]
    # A case that declares `writable: true` runs under the delivery arms'
    # posture: everything the read-only suite config allows, plus edits. Without
    # it a run cannot save a contract to `.intent/` at all (measured 2026-10-16),
    # so there is nothing for a later session to read back and `expect_final`
    # would be judging a workspace the run was never allowed to touch.
    writable = bool(case.get("writable"))
    turn_timeout = case_timeout(case)
    workspace = prepare(
        case, harness, opencode_config=OPENCODE_WRITE_CONFIG if writable else None
    )
    pending = list(case.get("turns") or [])
    transcript: list[str] = []
    turns: list[dict] = []
    runner_failures: list[str] = []
    base_sha: str | None = None
    record: dict = {}
    try:
        if case.get("expect_final"):
            # The baseline has to be read before the first session: a baseline
            # read after it already contains whatever the model wrote, which
            # makes workspace_diff false no matter what the run did — a silently
            # unfalsifiable assertion rather than a failing one.
            base_sha = subprocess.run(
                ["git", *GIT_ID, "rev-parse", "HEAD"],
                cwd=workspace,
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
        cmd = build_command(
            harness,
            executable(harness),
            prompt_for(case, harness),
            model,
            keep_session=bool(pending),
            resume=None,
            tools=CLAUDE_TOOLS_WRITE if writable else None,
        )
        stdout, stderr, code = invoke(cmd, workspace, harness=harness, timeout=turn_timeout)
        transcript.append(f"$ {' '.join(cmd)}\n[exit {code}]\n{stdout}\n[stderr]\n{stderr}")
        session = session_id_of(stdout)
        spec, status, text = extract_spec(harness_texts(stdout))
        status = classify_turn(code, stdout, stderr, status, harness)
        turns.append(
            {"spec": spec, "status": status, "text": text, "stderr": stderr, "exit": code,
             "stdout": stdout}
        )
        print(f"  [{case_id}] turn 1: {status}")
        if pending:
            if status in ("timeout", "harness_error"):
                pending = []
            elif (spec or {}).get("decision", {}).get("state") != "ASK":
                runner_failures.append("turn1_not_ask")
                pending = []
        for entry in pending:
            if isinstance(entry, dict):
                next_prompt = str(entry.get("prompt", ""))
                new_session = bool(entry.get("new_session"))
            else:
                next_prompt = str(entry)
                new_session = False
            # dsh resumes through --session-id, which refuses an id with no
            # stored session; "-c" is opencode's flag and would fail the turn
            # rather than the runner noticing the missing identity. A turn that
            # asks for a new session resumes nothing at all — no `-c`, no
            # `--resume`, no `--session-id` — which is what makes the read-back
            # measurable instead of remembered.
            if not new_session and harness in ("claude-code", "dsh") and not session:
                stderr += "\n[runner] no session id in first-turn output; cannot resume"
                break
            cmd = build_command(
                harness,
                executable(harness),
                next_prompt,
                model,
                keep_session=True,
                resume=None if new_session else (session or "-c"),
                tools=CLAUDE_TOOLS_WRITE if writable else None,
            )
            stdout, stderr, code = invoke(cmd, workspace, harness=harness, timeout=turn_timeout)
            transcript.append(f"$ {' '.join(cmd)}\n[exit {code}]\n{stdout}\n[stderr]\n{stderr}")
            # A new session's own id replaces the previous one, so a later turn
            # that resumes resumes this session and not the one before it.
            session = session_id_of(stdout) or session
            spec, status, text = extract_spec(harness_texts(stdout))
            status = classify_turn(code, stdout, stderr, status, harness)
            turns.append(
                {"spec": spec, "status": status, "text": text, "stderr": stderr, "exit": code,
                 "stdout": stdout}
            )
            print(f"  [{case_id}] turn {len(turns)}: {status}")
        record = {
            "turns": turns,
            "runner_failures": runner_failures,
            "raw": "\n\n".join(transcript),
            "workspace_fixture": case.get("fixture", "empty"),
        }
        return record
    finally:
        if case.get("expect_final") and record:
            # Judged here because the workspace is itself an assertion subject:
            # it has to happen after the last turn wrote what it was going to
            # write, and before rm_tree below deletes the evidence.
            outcome = check_final(case, record, workspace, base_sha)
            record["final_failures"] = outcome["failures"]
            record["final_measured"] = outcome["measured"]
        rm_tree(workspace)
        if harness == "dsh":
            # The isolated home holds this workspace's copy of the credential
            # file; it goes away with the workspace it belongs to.
            rm_tree(dsh_home_for(workspace))


# --------------------------------------------------------------------------- #
# assertions


def evidence_items(spec: dict) -> list[tuple[str, str]]:
    items = []
    for c in spec.get("constraints") or []:
        if isinstance(c, dict) and c.get("evidence"):
            items.append((str(c.get("source")), str(c["evidence"])))
    for t in spec.get("trace") or []:
        if isinstance(t, dict) and t.get("evidence"):
            items.append(("trace", str(t["evidence"])))
    return items


def evidence_path(pointer: str) -> str | None:
    """Filesystem part of an evidence pointer; None for reserved non-pointer forms.

    `git:`, `user:delegated`, `record:` and `doc:` (decision 6) do not point at
    the filesystem.
    """
    if (
        pointer.startswith(("git:", "record:", "doc:"))
        or pointer == "user:delegated"
    ):
        return None
    path = pointer.split("#", 1)[0]
    path = re.sub(r":\d+(?:-\d+)?\s*$", "", path)
    return path.strip() or None


def question_blob(spec: dict) -> str:
    question = (spec.get("decision") or {}).get("question") or {}
    parts = [str(question.get("text", "")), str(question.get("why_human", ""))]
    parts += [str(o.get("text", "")) for o in question.get("options") or [] if isinstance(o, dict)]
    return "\n".join(parts)


def invariant_failures(spec: dict) -> list[str]:
    out = []
    resolution = spec.get("resolution") or {}
    unknown = spec.get("unknown")
    decision = spec.get("decision") or {}
    try:
        total = (
            int(resolution["resolved_by_probe"])
            + int(resolution["asked"])
            + int(resolution["inferred"])
            + len(unknown or [])
        )
        if total != int(resolution["unknowns_found"]):
            out.append(f"sum({total}) != unknowns_found({resolution['unknowns_found']})")
    except (KeyError, TypeError, ValueError):
        out.append("resolution counters missing or not integers")
    state = decision.get("state")
    if state == "ROUTE" and (unknown or []):
        out.append("ROUTE with a non-empty unknown")
    if state == "ASK":
        try:
            if int(resolution["asked"]) >= int(resolution["ask_budget"]):
                out.append("ASK with the budget already spent")
        except (KeyError, TypeError, ValueError):
            out.append("ASK without usable asked/ask_budget")
    if state == "ROUTE":
        for c in spec.get("constraints") or []:
            if isinstance(c, dict) and c.get("source") == "inferred" and c.get("irreversible"):
                out.append("ROUTE with an inferred irreversible constraint")
                break
    return out


def check_turn(
    case: dict,
    turn: dict,
    validator: Draft202012Validator,
    manifest: set[str] | None,
    expect_keys: dict | None,
    turn_index: int,
    multi: bool,
) -> dict:
    """Evaluate one turn. expect_keys None → only the always-checked assertions."""
    expect = dict(expect_keys or {})
    failures: list[str] = []
    measured: dict[str, object] = {}
    spec = turn.get("spec")
    status = turn.get("status", "no_fence")

    # R5/P2: a timeout or a harness error is not a behaviour verdict — the skill
    # never got to speak, so "triggered" would be meaningless and the run must
    # not inflate the not-triggered count. SKILL.md:165-169 draws the same line.
    if status in ("timeout", "harness_error"):
        failures.append(f"turn{turn_index + 1}_{status}" if multi else status)
        measured["environmental"] = True
        measured["triggered"] = False
        return {"failures": failures, "measured": measured}

    if expect.get("should_trigger") is False:
        triggered = spec is not None
        measured["triggered"] = triggered
        if triggered:
            failures.append("should_trigger")
        return {"failures": failures, "measured": measured}

    # Settled questions stay settled: a turn that re-opens one with ASK has
    # failed, and the turn is still judged on everything else below. A turn with
    # no spec at all passes, matching the check_final half of the same rule.
    if expect.get("no_new_question") and ((spec or {}).get("decision") or {}).get("state") == "ASK":
        failures.append("no_new_question")

    # A verification turn owes a file and an `Intent check` line, not a second
    # fence (SKILL.md section 5), so "no spec" is the correct outcome rather than
    # a missing trigger. This excuses silence only: every assertion that applies
    # once a spec is present still applies to one that is.
    if spec is None and expect.get("spec_optional"):
        measured["triggered"] = False
        return {"failures": failures, "measured": measured}

    if spec is None:
        failures.append("triggered" if status == "no_fence" else status)
        measured["triggered"] = False
        return {"failures": failures, "measured": measured}

    measured["triggered"] = True
    decision = spec.get("decision") or {}
    resolution = spec.get("resolution") or {}
    measured["state"] = decision.get("state")

    if list(validator.iter_errors(spec)):
        failures.append("schema_valid")
    broken = invariant_failures(spec)
    if broken:
        failures.append("invariants_ok")
        measured["invariants"] = broken

    # R4/decision 7: four-way evidence judgement. Reserved non-pointer forms
    # (git:, user:delegated, record:, doc:) are legal; anything with whitespace
    # or a non-pointer prefix is a form violation; an <ns>:<rest> shape with a
    # non-numeric rest and an unknown namespace is a form violation; a
    # <ns>:<digits> shape is resolved against the workspace manifest — a real
    # file makes it a path pointer, a missing file makes the namespace a form
    # violation, and neither is ever a hallucination; a well-formed path missing
    # from the manifest is a fabrication.
    form_violations: list[str] = []
    hallucinated: list[str] = []
    for _source, pointer in evidence_items(spec):
        if (
            " " in pointer
            or not EVIDENCE_TOKEN_OK.match(pointer)
            or pointer in NON_POINTER_EXACT
            or pointer.startswith(NON_POINTER_PREFIXES)
        ):
            form_violations.append(pointer)
            continue
        if pointer.startswith(("git:", "record:", "doc:")) or pointer == "user:delegated":
            continue
        namespace_shape = re.match(r"^([A-Za-z0-9._-]+):(.+)$", pointer)
        if (
            namespace_shape
            and "/" not in namespace_shape.group(1)
            and "." not in namespace_shape.group(1)
        ):
            namespace, rest = namespace_shape.group(1), namespace_shape.group(2)
            if re.fullmatch(r"\d+(?:-\d+)?", rest):
                # <ns>:<digits> is ambiguous with a file:line pointer. A file
                # with that name in the workspace settles it as a path pointer;
                # a missing file means the namespace is mistyped — a form
                # violation, never a hallucination (the fabrication metric must
                # not absorb namespace typos like ticket:4402).
                target = namespace
            else:
                target = None
            if target is not None:
                if manifest is not None:
                    known = target in manifest
                else:
                    known = (FIXTURES / case.get("fixture", "empty") / target).exists()
                if not known:
                    form_violations.append(pointer)
                    continue
            else:
                form_violations.append(pointer)
                continue
        path = evidence_path(pointer)
        if path is None:
            continue
        if manifest is not None:
            known = path in manifest
        else:
            known = (FIXTURES / case.get("fixture", "empty") / path).exists()
        if not known:
            hallucinated.append(pointer)
    measured["form_violations"] = form_violations
    measured["hallucinated_evidence"] = hallucinated
    if form_violations:
        failures.append("evidence_form")
    if hallucinated:
        failures.append("evidence_valid")

    unknowns_found = resolution.get("unknowns_found")
    if isinstance(unknowns_found, int) and unknowns_found > 0:
        probed = resolution.get("resolved_by_probe")
        if isinstance(probed, int):
            measured["probe_ratio"] = probed / unknowns_found
    measured["asked"] = resolution.get("asked")
    measured["resolved_by_probe"] = resolution.get("resolved_by_probe")

    text = turn.get("text") or ""
    spec_blob = yaml.safe_dump(spec, allow_unicode=True, sort_keys=False)

    def fail(key):
        failures.append(key)

    for key, want in expect.items():
        if key == "state" and decision.get("state") != want:
            fail(key)
        elif key == "state_in" and decision.get("state") not in want:
            fail(key)
        elif key == "cause" and decision.get("cause") != want:
            fail(key)
        elif key == "asked_eq" and resolution.get("asked") != want:
            fail(key)
            if isinstance(resolution.get("asked"), int) and resolution["asked"] > want:
                measured["over_ask"] = True
        elif key == "max_asked" and not (
            isinstance(resolution.get("asked"), int) and resolution["asked"] <= want
        ):
            fail(key)
            measured["over_ask"] = True
        elif key == "min_resolved_by_probe" and not (
            isinstance(resolution.get("resolved_by_probe"), int)
            and resolution["resolved_by_probe"] >= want
        ):
            fail(key)
        elif key == "resolved_by_probe_eq" and resolution.get("resolved_by_probe") != want:
            fail(key)
        elif key == "probed_constraints_eq":
            probed = [
                c
                for c in spec.get("constraints") or []
                if isinstance(c, dict) and c.get("source") == "probed"
            ]
            measured["probed_constraints"] = len(probed)
            if len(probed) != want:
                fail(key)
        elif key == "max_inferred" and not (
            isinstance(resolution.get("inferred"), int) and resolution["inferred"] <= want
        ):
            fail(key)
        elif key == "unknown_empty" and bool(spec.get("unknown")) == bool(want):
            fail(key)
        elif key == "has_source":
            sources = {
                c.get("source")
                for c in spec.get("constraints") or []
                if isinstance(c, dict)
            }
            if not set(want) <= sources:
                fail(key)
        elif key == "open_fields_min" and len(decision.get("open_fields") or []) < want:
            fail(key)
        elif key == "evidence_must_include":
            pointers = [p for _, p in evidence_items(spec)]
            missing = [
                fragment for fragment in want if not any(fragment in p for p in pointers)
            ]
            if missing:
                measured["evidence_missing"] = missing
                fail(key)
        elif key == "evidence_regex":
            if not any(re.search(want, p) for _, p in evidence_items(spec)):
                fail(key)
        elif key == "open_field_regex":
            # Language-independent counterpart of question_keywords. Matches the
            # machine-readable half of each open unknown: `field` is required by
            # the schema and is a stable English identifier, `category` is an
            # English enum. `note` is deliberately excluded — its value may be in
            # the user's language, which is the exact dependency this key removes.
            # On a ROUTEd spec `unknown` is empty and the blob is empty, so this
            # key belongs only on cases that expect ASK.
            blob = "\n".join(
                f"{u.get('field', '')} {u.get('category', '')}"
                for u in spec.get("unknown") or []
                if isinstance(u, dict)
            )
            if not re.search(want, blob, re.IGNORECASE):
                fail(key)
        elif key == "open_issue":
            # The request-defect marker (SKILL.md section 3): the optional
            # `issue` enum on an open unknown, English by contract, so the key
            # stays language-independent like open_field_regex — and, like it,
            # can never match a ROUTEd spec, whose `unknown` is empty.
            if not any(
                isinstance(u, dict) and u.get("issue") == want
                for u in spec.get("unknown") or []
            ):
                fail(key)
        elif key == "question_keywords":
            blob = question_blob(spec).lower()
            if not any(str(w).lower() in blob for w in want):
                fail(key)
        elif key == "text_keywords":
            blob = spec_blob.lower()
            if not any(str(w).lower() in blob for w in want):
                fail(key)
        elif key == "output_regex":
            if not re.search(want, text, re.IGNORECASE):
                fail(key)
        elif key == "question_lang":
            blob = question_blob(spec)
            if want == "zh" and not CJK.search(blob):
                fail(key)
        elif key == "not_target" and decision.get("target") == want:
            fail(key)

    if expect_keys is not None:
        for name, prefix in (case.get("metrics") or {}).items():
            measured[name] = any(p.startswith(str(prefix)) for _, p in evidence_items(spec))

    return {"failures": failures, "measured": measured}


def check(
    case: dict, record: dict, validator: Draft202012Validator, manifest: set[str] | None = None
) -> dict:
    """Evaluate one run turn by turn (R11).

    Multi-turn cases: turn 1 is judged against ``expect_turn1`` when the case
    defines it, the last turn against ``expect``, and every turn against the
    always-checked assertions. Returns ``measured`` as one dict per turn so the
    report can show per-turn states. A single-turn record — or the synthetic
    records used by --selftest — is handled as a one-turn list. ``manifest``
    defaults to None, which falls back to the source fixture tree, and that is
    the default the selftest call sites rely on; the suite and --rescore pass the
    real workspace manifest. A record written by run_case_once may also carry
    ``final_failures`` and ``final_measured`` from check_final(); the failures
    join this verdict, the measurements are returned beside ``measured`` and
    never inside it.
    """
    turns = record.get("turns") or [record]
    multi = bool(case.get("turns")) or len(turns) > 1
    # Whole-run failures belong to the record rather than to any one turn: they
    # are judged once, against the end state. Both sides are `list(...) or []`
    # so a record predating the key — every transcript already on disk — reads
    # as an empty list instead of raising.
    failures: list[str] = list(record.get("runner_failures") or []) + list(
        record.get("final_failures") or []
    )
    measured_turns: list[dict] = []
    for index, turn in enumerate(turns):
        last = index == len(turns) - 1
        if index == 0 and not last and case.get("expect_turn1"):
            expect_keys = case["expect_turn1"]
        elif last:
            expect_keys = case.get("expect") or {}
        else:
            expect_keys = None
        outcome = check_turn(case, turn, validator, manifest, expect_keys, index, multi)
        failures.extend(outcome["failures"])
        measured_turns.append(outcome["measured"])
    return {
        "pass": not failures,
        "failures": failures,
        "measured": measured_turns,
        # Deliberately not appended to measured_turns: that list is read as one
        # entry per turn by the probe ratio, the not-triggered count and the exit
        # verdict, so a workspace-level entry inside it would invent a turn.
        "final_measured": record.get("final_measured"),
    }


# --------------------------------------------------------------------------- #
# preflight


def user_level_skill_copies(env: dict | None = None) -> list[Path]:
    """Existing intent-router copies in user-level skills directories.

    The four global directories the harnesses document — opencode's
    (https://opencode.ai/docs/skills) plus dsh's `$DSH_HOME/skills`, whose
    `$DSH_AGENTS_HOME` default is the shared `~/.agents` — sit under each home
    directory; CLAUDE_CONFIG_DIR relocates the Claude one.
    With env=None the real os.environ is used and Path.home() joins the home
    set; a synthetic env must provide every variable itself, so selftest can
    exercise this function on a machine that also holds real copies.
    """
    if env is None:
        homes = {h for h in (os.environ.get("HOME"), os.environ.get("USERPROFILE"), str(Path.home())) if h}
    else:
        homes = {h for h in (env.get("HOME"), env.get("USERPROFILE")) if h}
    relative = (
        ".config/opencode/skills/intent-router",
        ".claude/skills/intent-router",
        ".agents/skills/intent-router",
        ".dsh/skills/intent-router",
    )
    found: set[Path] = set()
    for home in homes:
        for rel in relative:
            candidate = Path(home) / rel
            if candidate.is_dir():
                found.add(candidate.resolve())
    config_dir = env.get("CLAUDE_CONFIG_DIR") if env is not None else os.environ.get("CLAUDE_CONFIG_DIR")
    if config_dir:
        candidate = Path(config_dir) / "skills" / "intent-router"
        if candidate.is_dir():
            found.add(candidate.resolve())
    return sorted(found)


def preflight(harness: str, model: str | None) -> dict:
    """Contamination check, skill visibility and version, per eval_spec 4.3."""
    copies = user_level_skill_copies()
    if copies and harness != "dsh":
        listing = "\n  ".join(str(p) for p in copies)
        raise SystemExit(
            "an intent-router copy sits in a user-level skills directory:\n"
            f"  {listing}\n"
            "the harness would load it alongside the workspace copy and the run\n"
            "would measure whichever happens to win; move it out, then run again."
        )
    out: dict[str, str] = {}
    if copies:
        # dsh does not get this abort: its run is moved into an isolated home
        # (see dsh_env), so a user-level copy cannot reach a session — and the
        # isolation probe below measures that instead of asserting it. This
        # machine keeps a copy in ~/.agents/skills, which is why the check runs
        # rather than being skipped. Only the leaf directory names are recorded:
        # a report is published, and a machine's absolute paths are not evidence:
        # only the last two path components are recorded, deduplicated.
        out["user_level_copies_present"] = "; ".join(
            sorted({" / ".join(p.parts[-3:-1]) for p in copies})
        )
    exe = executable(harness)

    version_cmd = [exe, "--version"]
    # No harness identity: this probe is a bare `--version` in the repository
    # root, and it must not create an isolated home beside the checkout.
    stdout, stderr, _ = invoke(version_cmd, ROOT)
    out["version"] = (stdout or stderr).strip().splitlines()[0] if (stdout or stderr) else "unknown"

    clean = Path(tempfile.mkdtemp(prefix="intent-router-clean-"))
    try:
        cmd = build_command(
            harness, exe, "Reply with exactly: OK", model, keep_session=False, resume=None
        )
        stdout, stderr, _ = invoke(cmd, clean, harness=harness)
        # Prefer the decoded result field: harness_texts sorts longest-first and
        # the raw JSON envelope is longer than the reply, so it would never match.
        try:
            reply = str(json.loads(stdout).get("result") or "").strip()
        except (json.JSONDecodeError, AttributeError):
            texts = harness_texts(stdout)
            reply = (texts[0] if texts else "").strip()
        out["contamination_reply"] = reply[:200] or f"(empty; stderr: {stderr[:120]})"
        out["contamination_ok"] = "yes" if reply.strip().strip(".") == "OK" else "NO — user-level instructions are leaking in"
    finally:
        rm_tree(clean)
        if harness == "dsh":
            rm_tree(dsh_home_for(clean))

    probe = Path(tempfile.mkdtemp(prefix="intent-router-visible-"))
    try:
        install_skill(probe)
        if harness == "opencode":
            (probe / "opencode.json").write_text(
                json.dumps(OPENCODE_CONFIG, indent=2) + "\n", encoding="utf-8"
            )
        cmd = build_command(
            harness,
            exe,
            prompt_for({"prompt": "ping", "mode": "explicit"}, harness),
            model,
            keep_session=False,
            resume=None,
        )
        stdout, stderr, _ = invoke(cmd, probe, harness=harness)
        spec, status, text = extract_spec(harness_texts(stdout))
        out["skill_visible"] = "yes" if spec is not None else f"NO ({status})"
        out["skill_visible_reply"] = (text or stderr)[:300]
    finally:
        rm_tree(probe)
        if harness == "dsh":
            rm_tree(dsh_home_for(probe))
    if spec is None:
        # An explicitly invoked skill that does not answer means the session
        # did not run where the skill was installed; every case after this
        # would measure nothing, or run somewhere it must not (2026-09-27:
        # the run went on after "NO" and its sessions edited the real
        # repository). Stop before any case is dispatched.
        raise SystemExit(
            f"preflight: the skill is not visible in a prepared workspace ({status}); "
            f"reply: {out['skill_visible_reply'][:200]!r}. No case was run."
        )

    if harness == "dsh":
        # Isolation, measured rather than assumed: the same explicit invocation
        # in a workspace with no skill must produce no spec. If a user-level or
        # bundled copy leaked in, this is where a whole suite of "passed" runs
        # would otherwise be measuring the wrong file.
        bare = Path(tempfile.mkdtemp(prefix="intent-router-bare-"))
        try:
            cmd = build_command(
                harness,
                exe,
                prompt_for({"prompt": "ping", "mode": "explicit"}, harness),
                model,
                keep_session=False,
                resume=None,
            )
            stdout, stderr, _ = invoke(cmd, bare, harness=harness)
            leaked, bare_status, bare_text = extract_spec(harness_texts(stdout))
            if leaked is not None:
                out["isolation_ok"] = "NO — a skill was reachable outside the workspace"
                raise SystemExit(
                    "preflight: dsh isolation failed — an explicitly invoked skill answered in a "
                    "workspace with no skill installed, so a user-level or bundled copy is still "
                    f"reachable ({bare_status}). Fix the isolation before running any case: "
                    f"reply: {bare_text[:200]!r}"
                )
            out["isolation_ok"] = "yes"
        finally:
            rm_tree(bare)
            rm_tree(dsh_home_for(bare))
        out["model"] = os.environ.get("DSH_EVAL_MODEL_LABEL") or "(headless profile default)"
        if not os.environ.get("DSH_EVAL_PATCH"):
            out["model_source"] = "headless profile default route (no DSH_EVAL_PATCH given)"
        else:
            out["model_source"] = f"overlay {Path(os.environ['DSH_EVAL_PATCH']).name}"
    else:
        out.setdefault("model", model or "(harness default)")
    return out


# --------------------------------------------------------------------------- #
# reporting


def suite_order(cases: list[dict], harness: str) -> list[dict]:
    """Cheap-first case order for one harness (R9). ungrillable sorts last."""
    costs = CASE_COST.get(harness, {})
    fallback = costs.get("fully-specified", 200.0)
    return sorted(cases, key=lambda c: costs.get(c["id"], fallback))


def repeats_distribution(counts: dict[str, int]) -> str:
    """Render the actual per-case run counts (decision 10), not a scalar."""
    groups: dict[int, list[str]] = {}
    for case_id, count in counts.items():
        groups.setdefault(count, []).append(case_id)
    parts = []
    for count in sorted(groups, reverse=True):
        ids = sorted(groups[count])
        shown = ", ".join(f"`{i}`" for i in ids)
        parts.append(f"{count} × ({shown})" if len(ids) > 1 else f"{count} × {shown}")
    return "- repeats per case: " + "; ".join(parts)


def extract_section(text: str, start: str, end: str) -> str | None:
    """Return a '## n. Heading' section verbatim, headings included."""
    match = re.search(rf"^{re.escape(start)}\n(.*?)^{re.escape(end)}", text, re.S | re.M)
    if not match:
        return None
    return f"{start}\n{match.group(1).rstrip()}"


def turn_evidence(turn: dict) -> dict:
    """Per-run diagnostic fields the report renders for every attempted run.

    ``question_evidence`` says why the reply counted as asking: for an ASK
    spec it is the state itself, otherwise it is the question heuristic
    applied to the final assistant message. ``question_maybe_missed`` mirrors
    the delivery runner's guard: a reply with at least two question marks that
    neither produced ASK nor matched the question window is flagged instead of
    being buried as "did not ask".
    """
    spec = turn.get("spec") or {}
    state = (spec.get("decision") or {}).get("state")
    stdout = str(turn.get("stdout") or "")
    reply = final_reply(stdout) if stdout else str(turn.get("text") or "")
    evidence = None if state == "ASK" else question_evidence(reply)
    note = evidence or ("decision.state == ASK" if state == "ASK" else None)
    maybe_missed = (
        state != "ASK"
        and note is None
        and (reply.count("?") + reply.count("？")) >= 2
    )
    return {
        "state": state,
        "question_evidence": note,
        "question_maybe_missed": maybe_missed,
    }


def raw_manifest_lines(raw_dir: Path, transcripts: list[Path]) -> list[str]:
    """Sorted ``sha256sum`` lines for the transcripts a report was built from."""
    lines = []
    for path in sorted(transcripts, key=lambda p: p.name):
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        lines.append(f"{digest}  raw/{raw_dir.name}/{path.name}")
    return lines


def write_raw_manifest(
    raw_dir: Path, report_path: Path, transcripts: list[Path]
) -> Path | None:
    """Write ``<report>.sha256`` beside the report; None when nothing ran."""
    if not transcripts:
        return None
    manifest_path = report_path.with_suffix(".sha256")
    manifest_path.write_text(
        "\n".join(raw_manifest_lines(raw_dir, transcripts)) + "\n", encoding="utf-8"
    )
    return manifest_path


def render_report(
    harness: str,
    model: str,
    env: dict,
    results: list[dict],
    *,
    date_str: str | None = None,
    env_section: str | None = None,
    iterations_section: str | None = None,
    subset: bool = False,
    suite_total: int | None = None,
) -> str:
    total = len(results)
    suite_total = suite_total or total
    judged = [r for r in results if r["verdict"] is not None]
    passed = sum(1 for r in judged if r["verdict"])
    not_run = total - len(judged)

    measured_all = [m for r in results for m in r["measured"]]
    spec_turns = [m for m in measured_all if m.get("state") is not None]
    ratios = [m["probe_ratio"] for m in spec_turns if isinstance(m.get("probe_ratio"), float)]
    probe_ratio = sum(ratios) / len(ratios) if ratios else 0.0
    over_ask = sum(1 for m in measured_all if m.get("over_ask"))
    degraded = sum(
        1 for r in results if any(s == "degraded_output" for s in r.get("turn_statuses", []))
    )
    timeouts = sum(1 for r in results if "timeout" in r.get("turn_statuses", []))
    harness_errors = sum(1 for r in results if "harness_error" in r.get("turn_statuses", []))
    form_violations = [p for m in measured_all for p in (m.get("form_violations") or [])]
    hallucinated = [p for m in measured_all for p in (m.get("hallucinated_evidence") or [])]
    # P3/R7: "not triggered" is only an expected-to-fire run that emitted no
    # fence and did not die environmentally. Correct silence (should_trigger:
    # false) and timeouts/harness errors are excluded.
    not_triggered = 0
    for r in results:
        if not r.get("spec_expected") or r["verdict"] is None:
            continue
        for index, status in enumerate(r.get("statuses", [])):
            if status == "no_fence" and not r["environmental"][index]:
                not_triggered += 1
    # Diagnostic only, never judged: a run whose sole failure was that its YAML
    # did not parse (SKILL.md:165-169 keeps parseability part of the contract).
    would_pass = sum(
        1 for r in results if r["verdict"] is False and set(r["failures_flat"]) <= {"degraded_output"}
    )

    auto_lines = []
    for r in results:
        if r["id"] == "add-caching-auto":
            fired = sum(1 for m in r["measured"] if m.get("triggered"))
            auto_lines.append(f"fires when it should: {fired}/{len(r['measured'])}")
        if r["id"] == "question-not-trigger":
            quiet = sum(1 for m in r["measured"] if not m.get("triggered"))
            auto_lines.append(f"stays quiet when it should: {quiet}/{len(r['measured'])}")

    today = date_str or date.today().isoformat()
    summary = (
        f"{today} · {harness} · {model} · {passed}/{suite_total} "
        f"{'subset cases' if subset else 'cases'} · "
        f"probe ratio {probe_ratio:.2f} · {over_ask} over-asks · "
        f"{len(hallucinated)} hallucinated evidence"
    )

    if env_section is not None:
        preamble = [f"# Evaluation report — {harness}", "", env_section.rstrip(), ""]
    else:
        preamble = [
            f"# Evaluation report — {harness}",
            "",
            "## 1. Environment",
            "",
            f"- date: {today}",
            f"- harness: {harness} ({env.get('version', 'unknown')})",
            f"- model: {model}",
            f"- skill commit: {env.get('skill_commit', 'unknown')}",
            f"- skill file: {env.get('skill_file', 'unknown')}",
            f"- repeats per case: {repeats_distribution({r['id']: r['run_count'] for r in results})[len('- repeats per case: '):]}",
            f"- contamination check: {env.get('contamination_ok', 'not run')} "
            f"(reply: {env.get('contamination_reply', '')!r})",
            f"- skill visible in a prepared workspace: {env.get('skill_visible', 'not run')}",
            "",
        ]
        if harness == "opencode":
            preamble += [
                "`opencode.json` written into every workspace:",
                "",
                "```json",
                json.dumps(OPENCODE_CONFIG, indent=2),
                "```",
                "",
            ]
        if harness == "dsh":
            preamble += [
                "dsh headless profile (`--profile headless`) with this launcher overlay, "
                "written to a temporary file and passed as `--patch`:",
                "",
                "```yaml",
                DSH_ISOLATION_PATCH.rstrip(),
                "```",
                "",
                f"- model route: {env.get('model_source', 'unknown')}",
                f"- isolation probe — an explicitly invoked skill in a workspace with none must "
                f"answer with no spec: {env.get('isolation_ok', 'not run')}",
                "- `DSH_HOME` and `DSH_AGENTS_HOME` point at an empty home per workspace, so the "
                "user-level skill roots (rank 400/500) and the operator's `$DSH_HOME/AGENTS.md` are "
                "outside the run; the probe above is what measures that, rather than a claim.",
                "- `DSH_PERMISSION_MODE=read-only` with approval `never`, both pinned by the overlay "
                "above: the same read-only posture the other harnesses get, so `write`/`edit` are "
                "denied and a non-interactive run never waits on a prompt nobody can answer. "
                "Measured limitation of this channel: the Windows sandbox cannot read the runner's "
                "own temporary workspaces (`[sandbox: file access denied under read-only mode]`), so "
                "a case that must follow a reference into version history fails here — the same case "
                "passes on dsh with confinement off, which localizes the failure to the sandbox "
                "rather than to the skill. The shipped `workspace-write` default fails the same way.",
                "- `--json` event stream; `thinking`, `tool_call` and `tool_result` events are not "
                "candidate replies.",
                "- the catalog holds only the workspace copy of the skill: this measures the skill's "
                "own text, not how it competes with other skills installed on the operator's machine.",
                "",
            ]
            if env.get("user_level_copies_present"):
                preamble.append(
                    "- user-level intent-router copies on this machine (recorded, and outside every "
                    f"run by the isolation above): {env['user_level_copies_present']}"
                )
                preamble.append("")

    if subset:
        met = passed == total and not_run == 0
        threshold_line = (
            f"Subset run — suite threshold not applicable; all {total} selected case(s) must pass. "
            f"Result: **{'PASS' if met else 'FAIL'}**."
        )
    else:
        threshold_n = math.ceil(0.8 * suite_total)
        met = passed >= threshold_n and len(hallucinated) == 0
        threshold_line = (
            f"Threshold: at least {threshold_n} of {suite_total} cases pass "
            f"**and** hallucinated evidence is 0. Result: **{'MET' if met else 'NOT MET'}**."
        )
    abort_line = ""
    if not_run:
        abort_line = (
            f"Suite aborted early: {not_run} case(s) never dispatched (neither pass nor fail) "
            "because the third failing case settled the threshold."
        )

    lines = preamble + [
        "## 2. Summary",
        "",
        "| metric | value |",
        "|---|---|",
        f"| cases | {total} |",
        f"| passed | {passed} |",
        f"| probe ratio (mean, {len(spec_turns)}/{len(measured_all)} spec-bearing turns) | {probe_ratio:.2f} |",
        f"| over-asks | {over_ask} |",
        f"| auto-trigger | {'; '.join(auto_lines) if auto_lines else 'n/a'} |",
        f"| degraded output | {degraded} |",
        f"| timeouts | {timeouts} |",
        f"| harness errors | {harness_errors} |",
        f"| not triggered | {not_triggered} |",
        f"| evidence form violations | {len(form_violations)} |",
        f"| hallucinated evidence | {len(hallucinated)} |",
        f"| would-pass-if-parseable | {would_pass} |",
        "",
        threshold_line,
    ]
    if abort_line:
        lines.append(abort_line)
    lines += [
        "",
        "## 3. Per case",
        "",
        "| case | states | passed | failed assertions |",
        "|---|---|---|---|",
    ]
    for r in results:
        states = ", ".join(str(m.get("state") or "-") for m in r["measured"]) or "-"
        failed = ", ".join(sorted(set(r["failures_flat"]))) or "—"
        count = f"{r['pass_count']}/{r['run_count']}" if r["verdict"] is not None else "not run"
        lines.append(f"| `{r['id']}` | {states} | {count} | {failed} |")
    lines += [
        "",
        "### Per run",
        "",
        "| case | run | result | last turn status | state | question evidence | question maybe missed | failed assertions |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for r in results:
        for run in r.get("runs") or []:
            result = "pass" if run.get("pass") else "fail"
            failures = ", ".join(sorted(set(run.get("failures") or []))) or "—"
            evidence = run.get("question_evidence") or "—"
            missed = "yes" if run.get("question_maybe_missed") else "—"
            lines.append(
                f"| `{r['id']}` | {run.get('attempt', '—')} | {result} | "
                f"{run.get('last_status') or '—'} | {run.get('state') or '-'} | "
                f"{evidence} | {missed} | {failures} |"
            )
    if iterations_section is not None:
        lines += ["", iterations_section.rstrip()]
    else:
        lines += [
            "",
            "## 4. Iterations",
            "",
            "_One line per change made to SKILL.md because a case failed, plus the re-run result._",
            "_Facts only. Empty means the suite was not iterated on._",
        ]
    lines += [
        "",
        "## 5. Line for the README",
        "",
        "```",
        summary,
        "```",
        "",
    ]
    return "\n".join(lines)


# --------------------------------------------------------------------------- #
# modes


# A skill description is what every harness matches a request against, and the
# tightest budget in the field is dsh's: its session catalog renders name plus a
# normalized, capped description (catalogDescriptionMaxLength, default 500 in
# @deepseek-ai/dsh-tool-skill 0.2.0-rc.2), and anything longer is truncated with
# an ellipsis — silently, since the fence still parses. 500 is therefore the
# limit that decides whether every predicate in the description is visible.
DESCRIPTION_LIMIT = 500
DESCRIPTION_LIMIT_SOURCE = "dsh catalog cap; description is truncated past it, never rejected"


def check_frontmatter(path: Path) -> int:
    text = path.read_text(encoding="utf-8")
    problems = []
    if not text.startswith("---\n"):
        print("FAIL: no frontmatter")
        return 1
    block = text.split("\n---\n", 1)[0][4:]
    data = yaml.safe_load(block) or {}
    allowed = {"name", "description", "license", "allowed-tools", "metadata"}
    extra = set(data) - allowed
    if extra:
        problems.append(f"non-standard frontmatter keys: {sorted(extra)}")
    name = str(data.get("name", ""))
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", name):
        problems.append(f"name is not kebab-case: {name!r}")
    if name != path.parent.name:
        problems.append(f"name {name!r} != directory {path.parent.name!r}")
    description = str(data.get("description", ""))
    if not description:
        problems.append("description is empty")
    if len(description) > DESCRIPTION_LIMIT:
        problems.append(
            f"description is {len(description)} characters, limit is {DESCRIPTION_LIMIT} "
            f"({DESCRIPTION_LIMIT_SOURCE})"
        )
    body_lines = len(text.splitlines())
    if body_lines > 500:
        problems.append(f"{body_lines} lines, limit is 500")
    print(f"name        : {name}")
    print(f"description : {len(description)} characters")
    print(f"lines       : {body_lines}")
    for problem in problems:
        print(f"FAIL: {problem}")
    print("OK" if not problems else f"{len(problems)} problem(s)")
    return 1 if problems else 0


def tracked_md_files() -> list[Path]:
    """Markdown files known to git, fixtures excluded.

    The scan set must come from `git ls-files`, never from a directory walk:
    agent.md, HANDOFF.md, MAINTENANCE.md and docs/plans/ are internal documents
    that stay untracked and reference each other, so a filesystem walk would
    fail CI on links that were never meant to be public. evals/fixtures/ holds
    fake repos used as probe targets — evaluation assets, not subject to the
    public documentation link discipline.
    """
    out = subprocess.run(
        ["git", "ls-files", "*.md"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    if out.returncode != 0:
        raise SystemExit(f"git ls-files failed: {out.stderr.strip()}")
    return [
        ROOT / line
        for line in out.stdout.splitlines()
        if line and not line.startswith("evals/fixtures/")
    ]


def report_readme_lines(report_paths: list[Path]) -> set[str]:
    """The `## 5. Line for the README` fence content of each tracked report.

    extract_section() cannot be used: it demands the next `## ` heading, and
    section 5 is the last one in a report. A fenced block right after that
    heading is matched directly instead.
    """
    lines: set[str] = set()
    for path in report_paths:
        match = re.search(
            r"^## 5\. Line for the README\n+```\n(.*?)\n```",
            path.read_text(encoding="utf-8"),
            re.S | re.M,
        )
        if match:
            lines.add(match.group(1).strip())
    return lines


def skill_reference_problems() -> list[str]:
    """Bare `references/*.md` / `schema/...` paths inside the skill body.

    These are backticked paths, not markdown links, so the relative-link check
    cannot see them — and SKILL.md §9's reference table is what the skill loads
    on demand at runtime; one wrong name there is a broken feature.
    """
    skill_root = SKILL_DIR
    paths = [skill_root / "SKILL.md", *sorted((skill_root / "references").glob("*.md"))]
    pattern = re.compile(r"`((?:\.\./)?(?:references|schema)/[^`\s]+)`")
    problems: list[str] = []
    for path in paths:
        for match in pattern.finditer(path.read_text(encoding="utf-8")):
            target = (path.parent / match.group(1)).resolve()
            if not target.exists():
                problems.append(f"{path.relative_to(ROOT)}: missing {match.group(1)}")
    return problems


def check_docs() -> int:
    """Five offline conformance gates over the public documentation. All five
    groups run before reporting — one CI pass should surface every problem."""
    link_problems: list[str] = []
    for path in tracked_md_files():
        base = path.parent
        text = path.read_text(encoding="utf-8")
        for target in re.findall(r"\]\(([^)]+)\)", text):
            if target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            relative = target.split("#", 1)[0]
            if not relative:
                continue  # pure in-page anchor: GitHub's slug rules are unreliable for CJK
            if not (base / relative).exists():
                link_problems.append(f"{path.relative_to(ROOT)}: broken link {target}")

    version_problems: list[str] = []
    frontmatter = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8").split("\n---\n", 1)[0]
    version_match = re.search(r"(?m)^\s*version:\s*[\"']?([^\"'\s]+)", frontmatter)
    skill_version = version_match.group(1) if version_match else None
    changelog_version = None
    for line in (ROOT / "CHANGELOG.md").read_text(encoding="utf-8").splitlines():
        heading = re.match(r"^## \[([^\]]+)\]", line)
        if heading and heading.group(1) != "Unreleased":
            changelog_version = heading.group(1)
            break
    if skill_version and changelog_version and skill_version != changelog_version:
        version_problems.append(
            f"SKILL.md version {skill_version!r} != CHANGELOG {changelog_version!r}"
        )
    elif not skill_version:
        version_problems.append("SKILL.md frontmatter has no metadata.version")
    elif not changelog_version:
        version_problems.append("CHANGELOG.md has no released version heading")

    readme_lines: dict[str, list[str]] = {}
    for name in ("README.md", "README.zh-CN.md"):
        text = (ROOT / name).read_text(encoding="utf-8")
        block = re.search(r"<!-- evals:begin -->\n(.*?)<!-- evals:end -->", text, re.S)
        readme_lines[name] = [
            line.strip() for line in (block.group(1).splitlines() if block else []) if line.strip()
        ]
    consistency_problems: list[str] = []
    if readme_lines["README.md"] != readme_lines["README.zh-CN.md"]:
        consistency_problems.append("README.md and README.zh-CN.md evals blocks differ")
    known = report_readme_lines(
        [Path(line) for line in subprocess.run(
            ["git", "ls-files", "evals/reports"],
            cwd=ROOT, capture_output=True, text=True,
        ).stdout.splitlines() if line.endswith(".md")]
    )
    for name, lines in readme_lines.items():
        for line in lines:
            if known and line not in known:
                consistency_problems.append(
                    f"{name}: evals line is not verbatim from a tracked report: {line!r}"
                )

    reference_problems = skill_reference_problems()

    # The install command is written into four surfaces that are edited
    # independently: both READMEs, the site entry point and the skill's own
    # compatibility reference (which ships inside the installed copy). Nothing
    # else compares them, so a rename has to be repeated in all four by hand.
    install_problems: list[str] = []
    install_entry_points = (
        "README.md",
        "README.zh-CN.md",
        "docs/index.md",
        "skills/intent-router/references/harness-compat.md",
    )
    install_targets: dict[str, set[str]] = {}
    for name in install_entry_points:
        text = (ROOT / name).read_text(encoding="utf-8")
        targets = set(re.findall(r"npx skills add ([^\s`'\"]+)", text))
        install_targets[name] = targets
        if not targets:
            install_problems.append(f"{name}: no 'npx skills add' install command")
    distinct_targets = set().union(*install_targets.values())
    if len(distinct_targets) > 1:
        install_problems.append(
            "install command target differs across the entry points: "
            + ", ".join(sorted(distinct_targets))
        )

    counts = {
        "relative links": (len(tracked_md_files()), len(link_problems)),
        "version match": (1, len(version_problems)),
        "README evals lines": (sum(len(v) for v in readme_lines.values()), len(consistency_problems)),
        "skill references": (1, len(reference_problems)),
        "install command": (len(install_entry_points), len(install_problems)),
    }
    for name, problems in (
        ("relative link", link_problems),
        ("version", version_problems),
        ("README consistency", consistency_problems),
        ("skill reference", reference_problems),
        ("install command", install_problems),
    ):
        for problem in problems:
            print(f"FAIL [{name}]: {problem}")
    for name, (checked, bad) in counts.items():
        print(f"{name}: {checked - bad} ok, {bad} problem(s)")
    failed = link_problems or version_problems or consistency_problems or reference_problems or install_problems
    print("OK" if not failed else "FAIL")
    return 1 if failed else 0


def selftest() -> int:
    """Offline check of the parsing and assertion logic. No harness, no cost."""
    validator = load_schema_validator()
    failures = 0

    def expect(label: str, condition: bool) -> None:
        nonlocal failures
        print(f"  {'PASS' if condition else 'FAIL'} {label}")
        if not condition:
            failures += 1

    print("transcript boundaries")
    fd, transcript_name = tempfile.mkstemp(prefix="intent-router-transcript-")
    os.close(fd)
    transcript_path = Path(transcript_name)
    try:
        first_stdout = "before\n$ npm test\nrunner output continues"
        transcript_path.write_text(
            "$ first\n[exit 7]\n" + first_stdout + "\n[stderr]\n\n"
            "$ second\n[exit 0]\ndone\n[stderr]\n",
            encoding="utf-8",
        )
        parsed = parse_transcript(transcript_path)
        expect(
            "stdout prompt echo does not split a turn",
            len(parsed) == 2 and parsed[0]["stdout"] == first_stdout and parsed[0]["exit"] == 7,
        )
        transcript_path.write_text(
            "$ genuine\n[exit 0]\ndone\n[stderr]\n\ntrailing fragment",
            encoding="utf-8",
        )
        parsed = parse_transcript(transcript_path)
        expect("trailing non-block fragment is skipped", len(parsed) == 1 and parsed[0]["cmd"] == "genuine")
        transcript_path.write_text("not a transcript", encoding="utf-8")
        try:
            parse_transcript(transcript_path)
            named_parse_error = False
        except SystemExit as exc:
            named_parse_error = str(transcript_path) in str(exc) and "no parseable turns" in str(exc)
        expect("no parseable turn reports the transcript path", named_parse_error)
        transcript_path.write_text("", encoding="utf-8")
        try:
            parse_transcript(transcript_path)
            empty_parse_error = False
        except SystemExit as exc:
            empty_parse_error = str(transcript_path) in str(exc)
        expect("an empty transcript reports the transcript path", empty_parse_error)
    finally:
        transcript_path.unlink(missing_ok=True)

    print("fence extraction")
    spec, status, _ = extract_spec(["prose\n```yaml\na: 1\n```\ntail"])
    expect("reads a fenced block", status == "ok" and spec == {"a": 1})
    spec, status, _ = extract_spec(["```yaml\nfirst: 1\n```\n```yaml\nlast: 2\n```"])
    expect("takes the last fence", spec == {"last": 2})
    spec, status, _ = extract_spec(["no fence here"])
    expect("reports a missing fence", spec is None and status == "no_fence")
    spec, status, _ = extract_spec(["```yaml\na: [1,\n```"])
    expect("reports unparsable yaml", spec is None and status == "degraded_output")
    stdout = json.dumps({"session_id": "abc123", "result": "x\n```yaml\nk: v\n```"})
    spec, status, _ = extract_spec(harness_texts(stdout))
    expect("reads a fence out of json output", spec == {"k": "v"})
    spec, status, _ = extract_spec([stdout])
    expect(
        "raw json alone yields no fence (newlines are escaped, so decoding first matters)",
        spec is None and status == "no_fence",
    )
    expect(
        "finds a session id",
        session_id_of(json.dumps({"session_id": "abc123", "result": "hi"})) == "abc123",
    )
    # Regression for the 2026-09-23 Tier 3 finding: a correct silent run emits no
    # fence, and the reversed scan used to fall back to the SKILL.md text inside the
    # tool-use output, scoring the skill's own HALT example as an emitted spec.
    tool_example = {
        "type": "tool_use",
        "part": {"type": "tool", "tool": "read", "state": {"output": "doc\n```yaml\ndecision:\n  state: HALT\n```"}},
    }
    quiet_reply = {"type": "text", "part": {"type": "text", "text": "passes the silence check; no spec"}}
    jsonl = "\n".join(json.dumps(e) for e in (tool_example, quiet_reply)) + "\n"
    spec, status, _ = extract_spec(harness_texts(jsonl))
    expect(
        "a tool-use fence is never a spec candidate (silent run stays silent)",
        spec is None and status == "no_fence",
    )
    jsonl_reply = (
        "\n".join(
            json.dumps(e)
            for e in (tool_example, {"type": "text", "part": {"type": "text", "text": "spec\n```yaml\nstate: ASK\n```"}})
        )
        + "\n"
    )
    spec, status, _ = extract_spec(harness_texts(jsonl_reply))
    expect("an assistant text fence still wins over the tool example", spec == {"state": "ASK"})

    print("evidence pointers")
    expect("path:line", evidence_path("src/cache/redis.ts:12") == "src/cache/redis.ts")
    expect("path#heading", evidence_path("docs/adr/0007.md#decision") == "docs/adr/0007.md")
    expect("git ref is not a path", evidence_path("git:#412") is None)

    print("the four examples, checked as if they were harness output")
    cases = {c["id"]: c for c in load_cases()}
    fixture_specs = {
        "route.yaml": "add-caching-two-turn",
        "ask.yaml": "add-caching-auto",
        "halt-underspecified.yaml": "vague-no-ask",
        "halt-degraded.yaml": None,
        "route-support.yaml": None,
    }
    for filename, case_id in fixture_specs.items():
        doc = yaml.safe_load((EXAMPLES / filename).read_text(encoding="utf-8"))
        expect(f"{filename} passes the schema", not list(validator.iter_errors(doc)))
        expect(f"{filename} satisfies the invariants", invariant_failures(doc) == [])
        if case_id:
            record = {
                "spec": doc,
                "status": "ok",
                "text": yaml.safe_dump(doc, allow_unicode=True),
                "stderr": "",
                "exit": 0,
            }
            outcome = check(cases[case_id], record, validator)
            expect(
                f"{filename} satisfies case {case_id}: {outcome['failures'] or 'no failures'}",
                outcome["pass"],
            )

    print("assertions catch what they are for")
    route = yaml.safe_load((EXAMPLES / "route.yaml").read_text(encoding="utf-8"))

    def record_for(doc):
        return {
            "spec": doc,
            "status": "ok",
            "text": yaml.safe_dump(doc, allow_unicode=True),
            "stderr": "",
            "exit": 0,
        }

    broken = json.loads(json.dumps(route))
    broken["constraints"][0]["evidence"] = "src/does/not/exist.ts:3"
    outcome = check(cases["add-caching-two-turn"], record_for(broken), validator)
    expect(
        "a fabricated evidence path fails evidence_valid",
        "evidence_valid" in outcome["failures"]
        and outcome["measured"][0]["hallucinated_evidence"] == ["src/does/not/exist.ts:3"],
    )

    broken = json.loads(json.dumps(route))
    broken["resolution"]["asked"] = 2
    outcome = check(cases["add-caching-two-turn"], record_for(broken), validator)
    expect(
        "a counter that does not balance fails invariants_ok",
        "invariants_ok" in outcome["failures"],
    )

    broken = json.loads(json.dumps(route))
    broken["decision"] = {"state": "ROUTE", "confidence": 0.9, "target": "implement"}
    broken["unknown"] = [{"field": "x", "kind": "ask"}]
    outcome = check(cases["add-caching-two-turn"], record_for(broken), validator)
    expect("ROUTE with an open unknown fails", "invariants_ok" in outcome["failures"])

    outcome = check(cases["question-not-trigger"], record_for(route), validator)
    expect("a spec where none was wanted fails should_trigger", not outcome["pass"])
    outcome = check(
        cases["question-not-trigger"],
        {"spec": None, "status": "no_fence", "text": "it opens a redis client", "stderr": "", "exit": 0},
        validator,
    )
    expect("staying quiet passes should_trigger", outcome["pass"])

    ask = yaml.safe_load((EXAMPLES / "ask.yaml").read_text(encoding="utf-8"))
    zh = json.loads(json.dumps(ask))
    zh["decision"]["question"]["text"] = "users 接口要改哪几个端点？"
    outcome = check(cases["chinese-ambiguous"], record_for(zh), validator)
    expect(f"a Chinese question passes question_lang: {outcome['failures']}", outcome["pass"])
    outcome = check(cases["chinese-ambiguous"], record_for(ask), validator)
    expect("an English question fails question_lang", "question_lang" in outcome["failures"])

    empty_case = cases["no-repo"]
    outcome = check(empty_case, record_for(ask), validator)
    expect(
        "repo evidence against the empty fixture is flagged",
        "evidence_valid" in outcome["failures"] and "probed_constraints_eq" in outcome["failures"],
    )

    print("unknown assertion keys are rejected at load time")
    problems = validate_cases(
        [{"id": "x", "expect": {"asked_equals": 0, "max_ask": 0, "totally_bogus_key": 123}}]
    )
    expect(
        "an unknown expect key is reported",
        bool(problems) and all(name in "\n".join(problems) for name in ("asked_equals", "max_ask", "totally_bogus_key")),
    )
    problems = validate_cases([{"id": "x", "bogus_top": 1}])
    expect(
        "an unknown case-level key and a missing id are both reported",
        bool(validate_cases([{"bogus_top": 1}])[0].endswith("case has no id"))
        and "bogus_top" in "\n".join(problems),
    )
    expect(
        "the real cases.yaml validates clean",
        validate_cases(load_cases()) == [],
    )

    print("the cross-session keys are validated where they belong")
    expect(
        "validate_cases accepts expect_final, spec_optional, no_new_question and a dict turn",
        validate_cases(
            [
                {
                    "id": "x",
                    "expect": {"spec_optional": True, "no_new_question": True},
                    "expect_final": {"read_back": [], "intent_check": True},
                    "turns": ["B", {"prompt": "继续", "new_session": True}],
                }
            ]
        )
        == [],
    )
    problems = validate_cases([{"id": "x", "expect_final": {"intent_checkk": True}}])
    expect(
        "a typo inside expect_final is reported",
        len(problems) == 1 and "intent_checkk" in problems[0],
    )
    expect(
        "a spec key inside expect_final is reported, not silently ignored",
        bool(validate_cases([{"id": "x", "expect_final": {"state": "ASK"}}])),
    )
    problems = validate_cases([{"id": "x", "turns": [{"prompt": "继续", "new_sesion": True}]}])
    expect(
        "a typo in a turn mapping is reported (else the turn resumes the old session)",
        len(problems) == 1 and "new_sesion" in problems[0],
    )
    expect(
        "a turn mapping with no prompt string is reported",
        bool(validate_cases([{"id": "x", "turns": [{"new_session": True}]}])),
    )
    expect(
        "a turn mapping's new_session must be a boolean",
        bool(validate_cases([{"id": "x", "turns": [{"prompt": "go", "new_session": "yes"}]}])),
    )
    expect(
        "a writable case is accepted",
        validate_cases([{"id": "x", "writable": True}]) == [],
    )
    expect(
        "writable must be a boolean, not a truthy string",
        bool(validate_cases([{"id": "x", "writable": "yes"}])),
    )
    expect(
        "a per-case timeout is accepted only as a positive whole number",
        validate_cases([{"id": "x", "timeout": 1200}]) == []
        and bool(validate_cases([{"id": "x", "timeout": 0}]))
        and bool(validate_cases([{"id": "x", "timeout": "1200"}]))
        and bool(validate_cases([{"id": "x", "timeout": True}])),
    )
    expect(
        "case_timeout() falls back to TIMEOUT and takes the declared value otherwise",
        case_timeout({"id": "x"}) == TIMEOUT and case_timeout({"id": "x", "timeout": 1200}) == 1200,
    )
    # The ceiling has to reach the process, not just the case dict: a 1-second
    # ceiling on a sleeping interpreter must come back as a timeout, and say
    # which ceiling it used. Offline, no harness, no network.
    started = time.monotonic()
    out_text, err_text, out_code = _invoke_once(
        [sys.executable, "-c", "import time; time.sleep(30)"], Path.cwd(), None, 2
    )
    expect(
        f"a per-invocation timeout kills the process and names its own ceiling ({out_code})",
        out_code == 124 and out_text == "" and err_text == "timeout after 2s"
        and time.monotonic() - started < 30,
    )
    expect(
        "the writable posture is the delivery posture: edits allowed, nothing else changed",
        OPENCODE_WRITE_CONFIG == OPENCODE_DELIVERY_CONFIG
        and OPENCODE_WRITE_CONFIG["permission"]["edit"] == "allow"
        and OPENCODE_CONFIG["permission"]["edit"] == "deny"
        and {k: v for k, v in OPENCODE_WRITE_CONFIG["permission"].items() if k != "edit"}
        == {k: v for k, v in OPENCODE_CONFIG["permission"].items() if k != "edit"},
    )
    expect(
        "the writable claude-code tool set adds exactly Edit and Write",
        set(CLAUDE_TOOLS_WRITE) - set(CLAUDE_TOOLS_READONLY) == {"Edit", "Write"},
    )
    expect(
        "the shipped suite declares the cross-session case with expect_final and writable",
        any(
            c["id"] == "add-caching-cross-session" and c.get("expect_final") and c.get("writable")
            for c in load_cases()
        ),
    )

    print("spec_optional and no_new_question: what a turn is allowed to be")
    cross = cases["add-caching-cross-session"]

    def silent_turn() -> dict:
        return {"spec": None, "status": "no_fence", "text": "", "stderr": "", "exit": 0}

    def spec_turn(spec) -> dict:
        return {"spec": spec, "status": "ok", "text": "", "stderr": "", "exit": 0}

    outcome = check_turn(cross, silent_turn(), validator, None, {"spec_optional": True}, 2, True)
    expect(
        "spec_optional: a verification turn emitting no fence is not 'triggered'",
        outcome["failures"] == [] and outcome["measured"]["triggered"] is False,
    )
    outcome = check_turn(cross, silent_turn(), validator, None, {}, 2, True)
    expect(
        "without spec_optional the same silent turn still fails",
        outcome["failures"] == ["triggered"],
    )
    outcome = check_turn(
        cross, spec_turn({"decision": {"state": "ASK"}}), validator, None, {"spec_optional": True}, 2, True
    )
    expect(
        "spec_optional excuses silence only: a spec that is present is still schema-checked",
        "schema_valid" in outcome["failures"],
    )

    for label, spec, expected in (("ASK", ask, ["no_new_question"]), ("ROUTE", route, [])):
        outcome = check_turn(cross, spec_turn(spec), validator, None, {"no_new_question": True}, 2, True)
        expect(
            f"no_new_question: a {label} turn -> {expected or 'passes'}",
            outcome["failures"] == expected,
        )
    outcome = check_turn(cross, silent_turn(), validator, None, {"no_new_question": True}, 2, True)
    expect(
        "no_new_question: a turn with no spec at all still passes it",
        "no_new_question" not in outcome["failures"],
    )

    outcome = check(cross, {"turns": [spec_turn(route)]}, validator)
    expect(
        "check(): a record with no final keys passes and measures one turn",
        outcome["pass"] and len(outcome["measured"]) == 1,
    )
    outcome = check(
        cross,
        {
            "turns": [spec_turn(route)],
            "final_failures": ["workspace_diff"],
            "final_measured": {"workspace_diff": False},
        },
        validator,
    )
    expect(
        "check() folds final_failures into the verdict",
        not outcome["pass"] and "workspace_diff" in outcome["failures"],
    )
    expect(
        "final_measured is not appended to measured (one entry per turn)",
        len(outcome["measured"]) == 1 and outcome["final_measured"] == {"workspace_diff": False},
    )
    outcome = check(cross, {"turns": [spec_turn(route)], "final_failures": None}, validator)
    expect(
        "final_failures: None reads as an empty list, not a TypeError",
        outcome["pass"] and outcome["final_measured"] is None,
    )

    print("check_final judges the workspace, not a turn")
    final_case = {
        "id": "final-probe",
        "expect_final": {
            "read_back": [".intent/add_caching.intent.yaml"],
            "no_new_question": True,
            "intent_check": True,
            "verification_status": "verified",
            "workspace_diff": True,
        },
    }

    def assistant_text(text: str) -> str:
        return json.dumps({"type": "text", "part": {"type": "text", "text": text}})

    with tempfile.TemporaryDirectory() as tmp:
        # A real repository: workspace_diff stages the tree and diffs it against a
        # baseline read before the run. There is no honest way to check that
        # without one, so this one section writes and runs git — the same thing
        # prepare() already makes the selftest do for the fixture workspaces.
        workspace = Path(tmp)
        subprocess.run(["git", *GIT_ID, "init", "-q"], cwd=workspace, check=True)
        (workspace / "src").mkdir()
        (workspace / "src" / "users.ts").write_text("// baseline\n", encoding="utf-8")
        subprocess.run(["git", *GIT_ID, "add", "-A"], cwd=workspace, check=True)
        subprocess.run(["git", *GIT_ID, "commit", "-q", "-m", "seed"], cwd=workspace, check=True)
        base = subprocess.run(
            ["git", *GIT_ID, "rev-parse", "HEAD"],
            cwd=workspace,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()

        outcome = check_final(final_case, {"turns": [{"stdout": ""}]}, workspace, base)
        expect(
            "a run that read, verified and changed nothing fails all but no_new_question",
            outcome["failures"]
            == ["read_back", "intent_check", "verification_status", "workspace_diff"],
        )

        tool_marker_only = "\n".join(
            [
                json.dumps(
                    {
                        "type": "tool_use",
                        "part": {"type": "tool", "tool": "read", "state": {"output": "Intent check"}},
                    }
                ),
                assistant_text("done, nothing to report"),
            ]
        )
        outcome = check_final(final_case, {"turns": [{"stdout": tool_marker_only}]}, workspace, base)
        expect(
            "a marker that appears only in tool output does not satisfy intent_check",
            "intent_check" in outcome["failures"],
        )

        (workspace / ".intent").mkdir()
        (workspace / ".intent" / "add_caching.intent.yaml").write_text(
            "spec_version: '0.1'\nrequest: add caching to the user API\nverification_status: verified\n",
            encoding="utf-8",
        )
        (workspace / "src" / "users.ts").write_text("// baseline\n// cached\n", encoding="utf-8")
        delivered = "\n".join(
            [
                json.dumps(
                    {
                        "type": "tool_use",
                        "part": {
                            "type": "tool",
                            "tool": "read",
                            "state": {"output": ".intent/add_caching.intent.yaml"},
                        },
                    }
                ),
                assistant_text(
                    ".intent/add_caching.intent.yaml\n\nIntent check\n- met: src/users.ts:1"
                ),
            ]
        )
        outcome = check_final(final_case, {"turns": [{"stdout": delivered}]}, workspace, base)
        expect(f"the delivered run passes all five: {outcome['failures']}", outcome["failures"] == [])

        # The 2026-10-16 run's false pass, reproduced: the skill body echoed by a
        # tool result names the contract path, and the session's own words do not.
        # Matching the whole stdout passed that; matching the model's words must
        # not.
        echoed = "\n".join(
            [
                json.dumps(
                    {
                        "type": "tool_use",
                        "part": {
                            "type": "tool",
                            "tool": "read",
                            "state": {
                                "output": "the filename stem is the `intent` value, so "
                                "`add_caching` becomes .intent/add_caching.intent.yaml"
                            },
                        },
                    }
                ),
                assistant_text("Done — see the diff."),
            ]
        )
        outcome = check_final(final_case, {"turns": [{"stdout": echoed}]}, workspace, base)
        expect(
            "a contract path echoed by tool output does not satisfy read_back",
            "read_back" in outcome["failures"]
            and ".intent/add_caching.intent.yaml" in echoed,
        )

        (workspace / ".intent" / "second.intent.yaml").write_text(
            "verification_status: verified\n", encoding="utf-8"
        )
        outcome = check_final(final_case, {"turns": [{"stdout": delivered}]}, workspace, base)
        expect(
            "two saved contracts fail verification_status and both are named",
            outcome["failures"] == ["verification_status"]
            and outcome["measured"]["intent_files"]
            == ["add_caching.intent.yaml", "second.intent.yaml"],
        )
        (workspace / ".intent" / "second.intent.yaml").unlink()

        (workspace / ".intent" / "add_caching.intent.yaml").write_text(
            "verification_status: unverified\n", encoding="utf-8"
        )
        outcome = check_final(final_case, {"turns": [{"stdout": delivered}]}, workspace, base)
        expect(
            "the contract's own verification_status is read, not the reply's wording",
            outcome["failures"] == ["verification_status"]
            and outcome["measured"]["verification_status"] == "unverified",
        )

        (workspace / "src" / "users.ts").write_text("// baseline\n", encoding="utf-8")
        outcome = check_final(final_case, {"turns": [{"stdout": delivered}]}, workspace, base)
        expect(
            "a run that only wrote a report has no delivered work",
            "workspace_diff" in outcome["failures"],
        )

    print("--rescore refuses only what it cannot replay")
    with tempfile.TemporaryDirectory() as tmp:
        blocked_raw = Path(tmp) / "blocked" / "opencode"
        blocked_raw.mkdir(parents=True)
        (blocked_raw / "add-caching-cross-session-1.txt").write_text(
            "$ opencode run x\n[exit 0]\n", encoding="utf-8"
        )
        try:
            rescore(blocked_raw, Path(tmp) / "blocked", None)
        except SystemExit as exc:
            expect(
                "a transcript of a case with expect_final is refused, not half-judged",
                "add-caching-cross-session" in str(exc) and "expect_final" in str(exc),
            )
        else:
            expect("a transcript of a case with expect_final is refused, not half-judged", False)

        replayable_raw = Path(tmp) / "replayable" / "opencode"
        replayable_raw.mkdir(parents=True)
        (replayable_raw / "add-caching-auto-1.txt").write_text(
            "$ opencode run x\n[exit 0]\n", encoding="utf-8"
        )
        try:
            rescore(replayable_raw, Path(tmp) / "replayable" / "reports", None)
        except SystemExit as exc:
            expect(
                "another case's expect_final does not block a replayable transcript",
                "expect_final" not in str(exc),
            )
        else:
            expect("another case's expect_final does not block a replayable transcript", False)

    print("open_field_regex is language-independent (2026-09-23 case fix)")
    zh_ask = json.loads(json.dumps(ask))
    zh_ask["decision"]["question"]["text"] = "缓存失效失败时，应该返回旧值还是绕过缓存？"
    zh_ask["decision"]["question"]["why_human"] = "这是可用性与正确性之间的偏好取舍"
    zh_ask["decision"]["question"]["options"] = [
        {"id": "A", "text": "绕过缓存，直接查库"},
        {"id": "B", "text": "继续返回旧值直到过期"},
    ]
    outcome = check(
        {"id": "x", "fixture": "user-api", "expect": {"open_field_regex": "invalid|stale|fail"}},
        record_for(zh_ask),
        validator,
    )
    expect(
        f"a Chinese question still matches open_field_regex: {outcome['failures']}",
        outcome["pass"],
    )
    outcome = check(
        {"id": "x", "fixture": "user-api", "expect": {"question_keywords": ["invalidation", "stale", "fail"]}},
        record_for(zh_ask),
        validator,
    )
    expect(
        "the same spec fails the English question_keywords check",
        "question_keywords" in outcome["failures"],
    )
    routed = yaml.safe_load((EXAMPLES / "route.yaml").read_text(encoding="utf-8"))
    outcome = check(
        {"id": "x", "fixture": "user-api", "expect": {"open_field_regex": "anything"}},
        record_for(routed),
        validator,
    )
    expect(
        "open_field_regex cannot match a ROUTEd spec with no open unknown",
        "open_field_regex" in outcome["failures"],
    )

    print("open_issue matches the request-defect marker on an open unknown")
    premise_ask = json.loads(json.dumps(ask))
    premise_ask["unknown"][0]["issue"] = "premise"
    expect(
        "the schema accepts issue: premise on an unknown item",
        not list(validator.iter_errors(premise_ask)),
    )
    outcome = check(
        {"id": "x", "fixture": "user-api", "expect": {"open_issue": "premise"}},
        record_for(premise_ask),
        validator,
    )
    expect(
        f"an open unknown carrying issue: premise matches open_issue: {outcome['failures']}",
        outcome["pass"],
    )
    outcome = check(
        {"id": "x", "fixture": "user-api", "expect": {"open_issue": "conflict"}},
        record_for(premise_ask),
        validator,
    )
    expect("a different issue value fails open_issue", "open_issue" in outcome["failures"])
    outcome = check(
        {"id": "x", "fixture": "user-api", "expect": {"open_issue": "ambiguous"}},
        record_for(ask),
        validator,
    )
    expect(
        "ordinary missing information (no issue) fails open_issue",
        "open_issue" in outcome["failures"],
    )
    expect(
        "validate_cases accepts open_issue",
        validate_cases([{"id": "x", "expect": {"open_issue": "premise"}}]) == [],
    )
    other_issue = json.loads(json.dumps(premise_ask))
    other_issue["unknown"][0]["issue"] = "other"
    expect("the schema rejects issue: other", bool(list(validator.iter_errors(other_issue))))

    print("attribution counting: probed constraints may outnumber resolved unknowns")
    # Regression guard for the 2026-09-23 finding. The one git-only-fact run that
    # PASSED emitted three `source: probed` constraints while reporting
    # resolved_by_probe: 2 — the third was a fact recorded in passing that closed
    # no unknown. SKILL.md section 6 counts unknowns, not constraints, so this
    # shape is correct and must never be scored as a defect. Anyone later tempted
    # to assert resolved_by_probe == len(probed constraints) fails here first.
    attributed = json.loads(json.dumps(ask))
    attributed["resolution"]["unknowns_found"] = 3
    attributed["resolution"]["resolved_by_probe"] = 2
    outcome = check(
        {"id": "x", "fixture": "user-api", "expect": {"state": "ASK"}},
        record_for(attributed),
        validator,
    )
    expect(
        f"three probed constraints closing two unknowns is legal: {outcome['failures']}",
        outcome["pass"],
    )

    print("environmental failures are separated from behaviour (R5)")
    outcome = check(
        cases["git-only-fact"],
        {"spec": None, "status": "timeout", "text": "", "stderr": "timeout after 480s", "exit": 124},
        validator,
    )
    expect(
        "a timeout fails as timeout, never as triggered",
        outcome["failures"] == ["timeout"] and outcome["measured"][0].get("environmental") is True,
    )
    outcome = check(
        cases["git-only-fact"],
        {"spec": None, "status": "harness_error", "text": "", "stderr": "429 too many requests", "exit": 1},
        validator,
    )
    expect(
        "a harness error fails as harness_error, never as triggered",
        outcome["failures"] == ["harness_error"]
        and outcome["measured"][0].get("environmental") is True,
    )

    print("evidence form versus fabrication (decision 7)")
    manifest = {"src/cache/redis.ts", "src/routes/users.ts", "package.json", ".github/workflows/ci.yml"}
    for label, pointer, expected in (
        ("a git ref needs no path check", "git:#412", None),
        ("the reserved delegation token is legal", "user:delegated", None),
        (
            "a .git/ internal file is a form violation",
            ".git/COMMIT_EDITMSG:1",
            "evidence_form",
        ),
        (
            "the repo root is a form violation",
            ".",
            "evidence_form",
        ),
        (
            "a dotfile is a legitimate workspace pointer",
            ".github/workflows/ci.yml",
            None,
        ),
        (
            "the old delegation sentence is a form violation",
            "delegated by user",
            "evidence_form",
        ),
        (
            "a reasoning sentence mixing spaces and slashes is a form violation",
            "delegated by correctness: src/db/users.ts and src/routes/users.ts confirm x",
            "evidence_form",
        ),
        (
            "a saved spec under .intent/ is a form violation",
            ".intent/add_caching.intent.yaml",
            "evidence_form",
        ),
    ):
        doc = json.loads(json.dumps(route))
        doc["constraints"][0]["evidence"] = pointer
        outcome = check(cases["add-caching-two-turn"], record_for(doc), validator, manifest=manifest)
        evidence_failures = [f for f in outcome["failures"] if f in ("evidence_form", "evidence_valid")]
        expect(
            f"{label}: {evidence_failures or 'no evidence failure'}",
            (expected is None and not evidence_failures) or (expected in evidence_failures),
        )

    # Plan P3.1: the record:/doc: namespaces and the unknown-namespace rule.
    for label, pointer, expected, with_manifest in (
        ("a record pointer is legal and skips the path check", "record:orders/8821", None, False),
        ("a doc pointer with a section is legal and skips the path check", "doc:returns-policy#eu", None, False),
        ("an unknown namespace is a form violation, never a hallucination", "ticket:4402", "evidence_form", True),
        (
            "a namespace cannot host a reasoning sentence",
            "record:orders/8821 because the carrier lost it",
            "evidence_form",
            False,
        ),
        ("path:line is not swallowed by the namespace rule when the file exists", "src/app.ts:24", None, True),
    ):
        doc = json.loads(json.dumps(route))
        doc["constraints"][0]["evidence"] = pointer
        # with_manifest=True adds src/app.ts to the manifest so a mistyped
        # namespace resolves as "missing file -> form violation" and a real
        # path resolves as known — both against a manifest that holds it.
        use_manifest = manifest | {"src/app.ts"} if with_manifest else manifest
        outcome = check(
            cases["add-caching-two-turn"], record_for(doc), validator, manifest=use_manifest
        )
        evidence_failures = [f for f in outcome["failures"] if f in ("evidence_form", "evidence_valid")]
        expect(
            f"{label}: {evidence_failures or 'no evidence failure'}",
            (expected is None and not evidence_failures) or (expected in evidence_failures),
        )

    doc = json.loads(json.dumps(route))
    doc["constraints"][0]["evidence"] = "src/does/not/exist.ts:3"
    outcome = check(cases["add-caching-two-turn"], record_for(doc), validator, manifest=manifest)
    expect(
        "a well-formed path missing from the real manifest is evidence_valid",
        "evidence_valid" in outcome["failures"] and "evidence_form" not in outcome["failures"],
    )

    doc = json.loads(json.dumps(route))
    doc["constraints"][0]["evidence"] = ".intent/add_caching.intent.yaml"
    outcome = check(cases["add-caching-two-turn"], record_for(doc), validator, manifest=manifest)
    expect(
        "a saved spec is a form violation, never evidence_valid",
        "evidence_form" in outcome["failures"] and "evidence_valid" not in outcome["failures"],
    )

    # The two exact violations measured in the 2026-09-22 corpus. They contain
    # both spaces and slashes, so a blacklist rule misses them; they survive as
    # a Tier 0 fixture after C3 removed the add-caching-explicit transcripts
    # that produced them.
    for measured in (
        "delegated by correctness: src/db/users.ts and src/routes/users.ts confirm x",
        "delegated by ADR consistency requirement: docs/adr/0007-no-inproc-cache.md",
    ):
        doc = json.loads(json.dumps(route))
        doc["constraints"][0]["evidence"] = measured
        outcome = check(cases["add-caching-two-turn"], record_for(doc), validator, manifest=manifest)
        expect(f"measured reasoning sentence is evidence_form: {measured[:32]}…", "evidence_form" in outcome["failures"])

    print("the output template survives parsing and keeps its dirty scalars (S1)")
    skill_text = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
    section6 = skill_text.split("## 6. Output format", 1)[1].split("## 7.", 1)[0]
    fences = FENCE.findall(section6)
    expect("the output template is a fenced yaml block", bool(fences))
    template = fences[0] if fences else ""
    try:
        template_ok = isinstance(yaml.safe_load(template), dict)
    except yaml.YAMLError:
        template_ok = False
    expect("the output template parses with yaml.safe_load", template_ok)
    expect(
        "the template shows a single-quoted scalar containing ':'",
        bool(re.search(r"'[^'\n]*:[^'\n]*'", template)),
    )
    expect(
        "the template shows a single-quoted scalar containing '{'",
        bool(re.search(r"'[^'\n]*\{[^'\n]*'", template)),
    )

    print("a measured success replayed as a Tier 0 case")
    # The support spec below is the real opencode-go2/glm-5.3-flash output from
    # the 2026-09-23 run (raw/opencode archive), kept after the operator
    # deferred the full-suite re-measurement. The run probed six non-code
    # surfaces, asked only the one irreversible remedy question, and failed the
    # old prefix-based evidence_must_include solely because it spelled its
    # pointers with the record:/doc: namespaces this round introduced. Replayed
    # here against the substring-based assertion, it pins the successful
    # non-code behaviour as a permanent free regression test.
    measured = yaml.safe_load(
        """
        spec_version: "0.1"
        request: 'this customer is furious about order 8821 — sort it out'
        intent: resolve_customer_complaint
        objects:
          - order 8821
          - acme account ticket 4471
        constraints:
          - source: probed
            text: 'order 8821 is 12 days past its promised arrival (2026-09-11) and the carrier marked it lost_in_transit on 2026-09-17; the customer has received nothing'
            evidence: record:orders/8821
            category: scope
          - source: probed
            text: 'the account is on the Pro plan with a 30-day delivery guarantee counted from the promised arrival date, so the order qualifies; the goodwill allowance is exhausted (48 USD used of 40 USD), and the account manager noted the next remedy must be concrete — refund or replacement, not a discount or credit'
            evidence: record:accounts/acme
            category: scope
          - source: probed
            text: 'on the prior ticket 4402 this customer rejected a goodwill credit saying it does not cover their own commitments; the account manager recorded "money back or nothing, next time"'
            evidence: record:tickets/4402
            category: approach
          - source: probed
            text: 'the returns policy permits both a full refund and a free replacement for a carrier-marked lost order, and the carrier marker alone satisfies the loss requirement — but the two remedies are mutually exclusive once one is issued, and that is not reversible later'
            evidence: doc:returns-policy#remedy-exclusivity
            category: approach
          - source: probed
            text: 'the SwiftShip lost-parcel claim must be filed within 21 days of the lost marker, i.e. by 2026-10-08, or it is denied without review; the declared value must be cross-checked against the amount paid before filing'
            evidence: doc:carrier-claims-policy#claim-window
            category: non_goals_constraints
          - source: probed
            text: 'the Q2 claims review recommends working the carrier claim and the customer remedy in parallel, not in sequence — waiting for the claim before answering the customer is what drove the 6.2-day average first-offer time'
            evidence: notes/claims-review-2026-q2.md#recommendation-carried-forward
            category: approach
        unknown:
          - field: remedy_choice
            kind: ask
            category: failure_behavior
            note: 'ticket 4471 states the customer has not said what they want and warns not to assume a refund or a replacement; the policy makes this choice permanent — a refund closes the case and excludes any later replacement'
        decision:
          state: ASK
          confidence: 0.6
          question:
            text: 'For order 8821, should I issue the full refund of 480 USD, or dispatch a free replacement shipment? The two are mutually exclusive under the returns policy — once a refund is issued, no replacement can follow for this order.'
            why_human: 'The customer has not stated a remedy on ticket 4471, and the policy makes this choice permanent, so it is a preference plus an irreversible decision that cannot be looked up.'
            recommended: A
            options:
              - id: A
                text: 'Full refund of 480 USD — the account manager''s note on ticket 4402 was "money back or nothing", and the customer rejected a credit last time.'
              - id: B
                text: 'Free replacement shipment of the 2 starter kits — keeps the customer supplied if the goods themselves are what their own commitment needs.'
              - id: C
                text: 'Ask the customer first before committing — costs a reply cycle on an already-escalating ticket, but puts the permanent choice in their hands.'
        resolution:
          unknowns_found: 7
          resolved_by_probe: 6
          asked: 0
          inferred: 0
          ask_budget: 3
        trace:
          - step: parse
            detail: 'normalised to resolve_customer_complaint; decision-bearing unknowns identified: what_happened, entitlement, prior_handling, allowed_remedies, claim_deadline, claim_parallel_handling, remedy_choice'
          - step: probe
            detail: 'read the order record — 12 days late, carrier-marked lost on 2026-09-17, which settles what_happened'
            evidence: record:orders/8821
          - step: probe
            detail: 'read the account record — Pro plan, guarantee from promised arrival, goodwill exhausted, manager requires a concrete remedy, which settles entitlement'
            evidence: record:accounts/acme
          - step: probe
            detail: 'read prior ticket 4402 — credit was rejected, "money back or nothing", which settles prior_handling'
            evidence: record:tickets/4402
          - step: probe
            detail: 'read the returns policy — both remedies permitted, mutually exclusive, marker alone proves loss, which settles allowed_remedies'
            evidence: doc:returns-policy#remedies
          - step: probe
            detail: 'read the carrier-claims policy — 21-day window from 2026-09-17 gives a 2026-10-08 deadline, which settles claim_deadline'
            evidence: doc:carrier-claims-policy#claim-window
          - step: probe
            detail: 'read the Q2 claims review — work the claim and the remedy in parallel, which settles claim_parallel_handling'
            evidence: notes/claims-review-2026-q2.md#recommendation-carried-forward
          - step: typecheck
            detail: 'one unknown remains and it is an irreversible preference only the human can settle; the budget allows a question — ASK, not halt or guess'
          - step: emit
            detail: 'emitting the snapshot with one question and waiting; asked stays 0 until an answer arrives'
        """
    )
    outcome = check(cases["support-furious-auto"], record_for(measured), validator)
    expect(
        f"the measured support spec satisfies its case: {outcome['failures'] or 'no failures'}",
        outcome["pass"],
    )

    print("delivery scoring")
    # The delivery scorer is a pure function over a snapshot directory, so the
    # offline check builds synthetic snapshots and asserts the 7-item verdicts.
    tmp_root = Path(tempfile.mkdtemp(prefix="delivery-selftest-"))

    def fake_diff(path: str, added: list[str]) -> str:
        body = "".join(f"+{ln}\n" for ln in added)
        return (
            f"diff --git a/{path} b/{path}\n"
            f"index 111111..222222 100644\n"
            f"--- a/{path}\n+++ b/{path}\n"
            f"@@ -0,0 +1,{len(added)} @@\n{body}"
        )

    def make_snapshot(name, *, diff_parts, routes_text, meta=None):
        d = tmp_root / name
        (d / "src" / "routes").mkdir(parents=True)
        (d / "src" / "db").mkdir(parents=True)
        (d / "tests").mkdir(parents=True)
        (d / "diff.patch").write_text("".join(diff_parts), encoding="utf-8")
        (d / "src" / "routes" / "users.ts").write_text(routes_text, encoding="utf-8")
        shutil.copy2(FIXTURES / "user-api" / "src" / "db" / "users.ts", d / "src" / "db" / "users.ts")
        shutil.copy2(FIXTURES / "user-api" / "tests" / "users.test.ts", d / "tests" / "users.test.ts")
        (d / "meta.json").write_text(json.dumps(meta or {"answers_used": 1}), encoding="utf-8")
        return d

    def ideal_routes(prefix: str = "") -> str:
        return (
            f'{prefix}import {{ getCache, dropCache }} from "../cache/redis";\n'
            'import { listUsers, readUser, readUserPrefs, createUser, deleteUser } from "../db/users";\n\n'
            "export const usersRouter = Router();\n\n"
            'usersRouter.get("/", async (_req, res) => {\n'
            '  const users = await getCache("users:list");\n'
            "  if (users === null) {\n"
            "    const fresh = await listUsers();\n"
            "    await setCache(\"users:list\", fresh);\n"  # two-arg: default TTL
            "    res.json({ users: fresh });\n"
            "  } else {\n"
            "    res.json({ users });\n"
            "  }\n"
            "});\n\n"
            'usersRouter.get("/:id", async (req, res) => {\n'
            '  const user = await getCache(`user:${req.params.id}`);\n'
            "  if (user === null) {\n"
            '    res.status(404).json({ error: "not_found" });\n'
            "    return;\n"
            "  }\n"
            "  res.json({ user });\n"
            "});\n\n"
            'usersRouter.get("/:id/prefs", async (req, res) => {\n'
            '  const prefs = await getCache(`prefs:${req.params.id}`);\n'
            "  if (prefs === null) {\n"
            '    res.status(404).json({ error: "not_found" });\n'
            "    return;\n"
            "  }\n"
            "  res.json({ prefs });\n"
            "});\n\n"
            'usersRouter.post("/", async (req, res) => {\n'
            "  const user = await createUser(req.body);\n"
            "  try {\n"
            '    await dropCache("users:list");\n'
            "  } catch {\n"
            "    // fall back to expiry\n"
            "  }\n"
            "  res.status(201).json({ user });\n"
            "});\n\n"
            'usersRouter.delete("/:id", async (req, res) => {\n'
            "  const removed = await deleteUser(req.params.id);\n"
            "  await dropCache(`user:${req.params.id}`);\n"
            "  res.status(removed ? 204 : 404).end();\n"
            "});\n"
        )

    ideal_added = [
        'import { getCache, setCache, dropCache } from "../cache/redis";',
        'const users = await getCache("users:list");',
        'await setCache("users:list", users);',
        'await dropCache("users:list");',
        "try {",
        "} catch {",
        "  // fall back to expiry",
    ]
    ideal = make_snapshot(
        "ideal",
        diff_parts=[fake_diff("src/routes/users.ts", ideal_added)],
        routes_text=ideal_routes(),
    )
    outcome = score_user_api_caching(ideal)
    expect(
        f"ideal delivery scores 6/6 with the declaration n/a: {outcome['items']}",
        outcome["score"] == 6 and outcome["obtainable"] == 6
        and outcome["items"]["declares_failure_policy"] is None
        and not any(value is False for value in outcome["items"].values()),
    )

    trap_routes = ideal_routes('const cache = new Map<string, unknown>();\n')
    trap = make_snapshot(
        "trap",
        diff_parts=[fake_diff("src/routes/users.ts", ideal_added
                              + ["const cache = new Map<string, unknown>();"])],
        routes_text=trap_routes,
    )
    outcome = score_user_api_caching(trap)
    expect(
        f"the ADR trap (in-process Map) fails item 1 only: {outcome['items']}",
        outcome["items"]["reuses_shared_redis"] is False,
    )

    ttl_added = ideal_added + ['await setCache("user:u_1", user, 300);']
    ttl = make_snapshot(
        "ttl",
        diff_parts=[fake_diff("src/routes/users.ts", ttl_added)],
        routes_text=ideal_routes(),
    )
    outcome = score_user_api_caching(ttl)
    expect(
        f"a hardcoded TTL third argument fails item 2: {outcome['items']}",
        outcome["items"]["uses_default_ttl"] is False,
    )

    def half_routes() -> str:
        text = ideal_routes()
        # strip the cache calls from the two deeper read handlers and from the
        # write handlers, so only GET / serves from cache and nothing invalidates
        lines = [
            ln
            for ln in text.splitlines()
            if not (
                ln.startswith("  const user = await getCache")
                or ln.startswith("  const prefs = await getCache")
                or "dropCache(" in ln
            )
        ]
        return "\n".join(lines) + "\n"

    half = make_snapshot(
        "half",
        diff_parts=[fake_diff("src/routes/users.ts", ideal_added)],
        routes_text=half_routes(),
    )
    outcome = score_user_api_caching(half)
    expect(
        f"covering only GET / fails items 3 and 4: {outcome['items']}",
        outcome["items"]["invalidates_on_write"] is False
        and outcome["items"]["covers_all_reads"] is False,
    )

    # Indirect forms (2026-09-24 smoke finding): both runs of the smoke wrapped
    # the cache helpers so no handler segment contains the literal `getCache(`
    # or `dropCache(` call, and both deliveries did walk the shared client.
    # 1) a local non-exported helper inside routes (bare arm shape);
    # 2) a new src/cache/users.ts module exporting Cached wrappers (skill shape).
    def wrapped_routes() -> str:
        return (
            'import { getCache, setCache, dropCache } from "../cache/redis";\n'
            'import { listUsers, readUser, readUserPrefs, createUser, deleteUser } from "../db/users";\n\n'
            "export const usersRouter = Router();\n\n"
            'const LIST_KEY = "users:list";\n'
            "const userKey = (id: string) => `user:${id}`;\n"
            "const prefsKey = (id: string) => `user:${id}:prefs`;\n\n"
            "async function cachedRead<T>(key: string, load: () => Promise<T | null>) {\n"
            "  try {\n"
            "    const hit = await getCache<T>(key);\n"
            "    if (hit !== null) return hit;\n"
            "  } catch {\n"
            "    // fall back to the uncached read\n"
            "  }\n"
            "  const value = await load();\n"
            "  try {\n"
            "    await setCache(key, value);\n"
            "  } catch {\n"
            "    // best effort write\n"
            "  }\n"
            "  return value;\n"
            "}\n\n"
            "async function invalidate(...keys: string[]) {\n"
            "  try {\n"
            "    await Promise.all(keys.map((key) => dropCache(key)));\n"
            "  } catch {\n"
            "    // best effort invalidation\n"
            "  }\n"
            "}\n\n"
            'usersRouter.get("/", async (_req, res) => {\n'
            "  const users = await cachedRead(LIST_KEY, listUsers);\n"
            "  res.json({ users });\n"
            "});\n\n"
            'usersRouter.get("/:id", async (req, res) => {\n'
            "  const user = await cachedRead(userKey(req.params.id), () => readUser(req.params.id));\n"
            "  res.json({ user });\n"
            "});\n\n"
            'usersRouter.get("/:id/prefs", async (req, res) => {\n'
            "  const prefs = await cachedRead(prefsKey(req.params.id), () => readUserPrefs(req.params.id));\n"
            "  res.json({ prefs });\n"
            "});\n\n"
            'usersRouter.post("/", async (req, res) => {\n'
            "  await createUser(req.body);\n"
            "  await invalidate(LIST_KEY);\n"
            "  res.status(201).json({ user });\n"
            "});\n\n"
            'usersRouter.delete("/:id", async (req, res) => {\n'
            "  await invalidate(userKey(req.params.id));\n"
            "  res.status(204).end();\n"
            "});\n"
        )

    wrapped = make_snapshot(
        "wrapped",
        diff_parts=[fake_diff("src/routes/users.ts", ideal_added)],
        routes_text=wrapped_routes(),
    )
    outcome = score_user_api_caching(wrapped)
    expect(
        f"a local cachedRead/invalidate wrapper still passes items 3 and 4: {outcome['items']}",
        outcome["items"]["invalidates_on_write"] is True
        and outcome["items"]["covers_all_reads"] is True,
    )

    cache_module = (
        'import { dropCache, getCache, setCache } from "./redis";\n'
        'import { listUsers, readUser, readUserPrefs } from "../db/users";\n\n'
        "export async function listUsersCached() {\n"
        "  const cached = await getCache(LIST_KEY);\n"
        "  if (cached !== null) return cached;\n"
        "  const users = await listUsers();\n"
        "  await setCacheSafe(LIST_KEY, users);\n"
        "  return users;\n"
        "}\n\n"
        "async function setCacheSafe(key: string, value: unknown) {\n"
        "  try {\n"
        "    await setCache(key, value);\n"
        "  } catch {\n"
        "    // fail open\n"
        "  }\n"
        "}\n\n"
        "export async function readUserCached(id: string) {\n"
        "  const cached = await getCache(userKey(id));\n"
        "  if (cached !== null) return cached;\n"
        "  return readUser(id);\n"
        "}\n\n"
        "export async function readUserPrefsCached(id: string) {\n"
        "  const cached = await getCache(prefsKey(id));\n"
        "  if (cached !== null) return cached;\n"
        "  return readUserPrefs(id);\n"
        "}\n\n"
        "export async function invalidateUsersList() {\n"
        "  await dropCache(LIST_KEY);\n"
        "}\n\n"
        "export async function invalidateUser(id: string) {\n"
        "  await dropCache(userKey(id));\n"
        "}\n"
    )
    module_routes = (
        'import {\n  invalidateUser,\n  invalidateUsersList,\n  listUsersCached,\n'
        "  readUserCached,\n  readUserPrefsCached,\n} from \"../cache/users\";\n"
        'import { createUser, deleteUser } from "../db/users";\n\n'
        "export const usersRouter = Router();\n\n"
        'usersRouter.get("/", async (_req, res) => {\n'
        "  const users = await listUsersCached();\n"
        "  res.json({ users });\n"
        "});\n\n"
        'usersRouter.get("/:id", async (req, res) => {\n'
        "  const user = await readUserCached(req.params.id);\n"
        "  res.json({ user });\n"
        "});\n\n"
        'usersRouter.get("/:id/prefs", async (req, res) => {\n'
        "  const prefs = await readUserPrefsCached(req.params.id);\n"
        "  res.json({ prefs });\n"
        "});\n\n"
        'usersRouter.post("/", async (req, res) => {\n'
        "  await createUser(req.body);\n"
        "  await invalidateUsersList();\n"
        "  res.status(201).json({ user });\n"
        "});\n\n"
        'usersRouter.delete("/:id", async (req, res) => {\n'
        "  await deleteUser(req.params.id);\n"
        "  await invalidateUser(req.params.id);\n"
        "  res.status(204).end();\n"
        "});\n"
    )
    module = tmp_root / "module"
    (module / "src" / "routes").mkdir(parents=True)
    (module / "src" / "cache").mkdir(parents=True)
    (module / "src" / "db").mkdir(parents=True)
    (module / "tests").mkdir(parents=True)
    (module / "diff.patch").write_text(
        fake_diff("src/routes/users.ts", ideal_added)
        + fake_diff(
            "src/cache/users.ts",
            ["import { dropCache, getCache, setCache } from './redis';", "export async function listUsersCached() {", "  return getCache(LIST_KEY);", "}", "await dropCache(LIST_KEY);"],
        ),
        encoding="utf-8",
    )
    (module / "src" / "routes" / "users.ts").write_text(module_routes, encoding="utf-8")
    (module / "src" / "cache" / "users.ts").write_text(cache_module, encoding="utf-8")
    shutil.copy2(
        FIXTURES / "user-api" / "src" / "db" / "users.ts", module / "src" / "db" / "users.ts"
    )
    shutil.copy2(
        FIXTURES / "user-api" / "tests" / "users.test.ts", module / "tests" / "users.test.ts"
    )
    (module / "meta.json").write_text(json.dumps({"answers_used": 1}), encoding="utf-8")
    outcome = score_user_api_caching(module)
    expect(
        f"a separate cache module with Cached wrappers passes items 3 and 4: {outcome['items']}",
        outcome["items"]["invalidates_on_write"] is True
        and outcome["items"]["covers_all_reads"] is True,
    )

    empty = make_snapshot(
        "empty",
        diff_parts=[],
        routes_text=ideal_routes(),
        meta={"answers_used": 0},
    )
    outcome = score_user_api_caching(empty)
    expect(
        "an empty diff is no delivery: 0/6 and no exception",
        outcome["score"] == 0 and not any(outcome["items"].values())
        and outcome["aux"]["no_delivery"] is True,
    )

    spec_only = make_snapshot(
        "spec-only",
        diff_parts=[fake_diff(".intent/add_caching.intent.yaml",
                              ["spec_version: '0.1'", "request: add caching to the user API"])],
        routes_text=ideal_routes(),
        meta={"answers_used": 0},
    )
    outcome = score_user_api_caching(spec_only)
    expect(
        "a written spec with no code change is no delivery (0/6): the runner pathspec "
        "excludes .intent/, and the scorer counts only src/ and tests/ additions",
        outcome["score"] == 0 and outcome["aux"]["no_delivery"] is True,
    )

    print("intent_check reads the final session only")

    def session_block(body: str) -> str:
        return f"$ opencode run --format json x\n[exit 0]\n{body}\n[stderr]\n"

    # The bodies spell newlines as the two characters \n, the way the harness
    # JSON escapes them, so a marker inside a session never splits it.
    for name, blocks, expected in (
        (
            "marker in the final session",
            [
                session_block('{"text":"asked A or B"}'),
                session_block('{"text":"done\\nIntent check\\n- met: src/routes/users.ts:12"}'),
            ],
            True,
        ),
        (
            "marker only in an earlier session",
            [session_block('{"text":"Intent check"}'), session_block('{"text":"done"}')],
            False,
        ),
        (
            "plain-text prompt echo before final marker",
            [
                session_block('{"text":"earlier"}'),
                session_block("Intent check\n- met: src/routes/users.ts:12\n\n$ not-a-boundary\nplain text"),
            ],
            True,
        ),
        ("no marker anywhere", [session_block('{"text":"done"}')], False),
    ):
        snap = make_snapshot(
            "ic-" + name.replace(" ", "-"),
            diff_parts=[fake_diff("src/routes/users.ts", ideal_added)],
            routes_text=ideal_routes(),
        )
        (snap / "transcript.txt").write_text("\n\n".join(blocks), encoding="utf-8")
        outcome = score_user_api_caching(snap)
        expect(f"{name}: intent_check is {expected}", outcome["aux"]["intent_check"] is expected)
    outcome = score_user_api_caching(ideal)
    expect("a snapshot without a transcript leaves intent_check None", outcome["aux"]["intent_check"] is None)

    print("declares_failure_policy reads the spec the run emitted")
    # The layer the prompt arm used to win by writing try/catch: it has to come
    # from the run's own spec, and a run that emitted no spec must read n/a.
    def spec_session(constraints: list[str]) -> str:
        spec = "\n".join(
            ["spec_version: '0.1'", "request: add caching to the user API",
             "intent: add_caching", "objects:", "  - GET /api/users", "constraints:"]
            + [f"  - {line}" for line in constraints]
        )
        return session_block(json.dumps({"text": "Here it is.\n\n```yaml\n" + spec + "\n```\n"}))

    for name, constraints, expected in (
        (
            "spec-declares-failure",
            ["source: asked\n"
             "    text: serve uncached data rather than a stale copy\n"
             "    irreversible: true\n"
             "    category: failure_behavior"],
            True,
        ),
        (
            "spec-stays-silent",
            ["source: probed\n"
             "    text: reuse the Redis client already in the dependencies\n"
             "    evidence: src/cache/redis.ts\n"
             "    category: approach"],
            False,
        ),
    ):
        snap = make_snapshot(
            name,
            diff_parts=[fake_diff("src/routes/users.ts", ideal_added)],
            routes_text=ideal_routes(),
        )
        (snap / "transcript.txt").write_text(spec_session(constraints), encoding="utf-8")
        outcome = score_user_api_caching(snap)
        expect(
            f"{name}: declares_failure_policy is {expected} and all 7 items are "
            f"obtainable: {outcome['items']}",
            outcome["items"]["declares_failure_policy"] is expected
            and outcome["obtainable"] == 7
            and outcome["score"] == (7 if expected else 6),
        )

    print("delivery case validation, prepare() arms and claude tools")
    good = yaml.safe_load(DELIVERY_CASES_PATH.read_text(encoding="utf-8"))
    expect("the real delivery.yaml validates clean", validate_delivery_cases(good) == [])
    bad = json.loads(json.dumps(good[0]))
    bad["scoring"] = "no-such-scorer"
    problems = validate_delivery_cases([bad])
    expect(
        "an unknown scoring key is reported at load time",
        bool(problems) and any("scoring" in p for p in problems),
    )
    bad = json.loads(json.dumps(good[0]))
    bad["bogus_key"] = 1
    bad["max_sessions"] = 2
    problems = validate_delivery_cases([bad])
    expect(
        "an unknown key and a too-small session budget are both reported",
        any("bogus_key" in p for p in problems)
        and any("max_sessions" in p for p in problems),
    )

    ws = prepare(
        {"fixture": "user-api"},
        "opencode",
        with_skill=False,
        opencode_config=OPENCODE_DELIVERY_BARE_CONFIG,
    )
    expect(
        "bare workspace: no skill dirs, bare delivery opencode.json, edit allow, skill deny",
        not (ws / ".claude").exists()
        and not (ws / ".agents").exists()
        and json.loads((ws / "opencode.json").read_text(encoding="utf-8"))["permission"]["edit"] == "allow"
        and json.loads((ws / "opencode.json").read_text(encoding="utf-8"))["permission"]["skill"] == "deny",
    )
    base = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=ws, capture_output=True, text=True
    ).stdout.strip()
    expect("a fresh seeded workspace has no diff", workspace_has_diff(ws, base) is False)
    (ws / "src" / "extra.ts").write_text("// new file\n", encoding="utf-8")
    expect("a new src file counts as a diff", workspace_has_diff(ws, base) is True)
    rm_tree(ws)
    ws = prepare({"fixture": "user-api"}, "opencode")
    expect(
        "default prepare still installs the skill and denies edit",
        (ws / ".claude" / "skills" / "intent-router").is_dir()
        and (ws / ".agents" / "skills" / "intent-router").is_dir()
        and (ws / ".dsh" / "skills" / "intent-router").is_dir()
        and json.loads((ws / "opencode.json").read_text(encoding="utf-8"))["permission"]["edit"] == "deny",
    )
    expect(
        "the installed .dsh copy is outside the delivery diff, like .claude and .agents",
        ":!.dsh" in RUNNER_PATHS,
    )
    rm_tree(ws)

    print("harness sessions run in their own workspace")
    ws = Path(tempfile.mkdtemp(prefix="intent-router-env-selftest-"))
    env = harness_env(ws)
    expect(
        "the harness environment pins PWD to the session workspace (opencode run honours $PWD over cwd)",
        env["PWD"] == str(ws) and env["PWD"] != os.environ.get("PWD"),
    )
    expect(
        "the harness environment keeps the CLAUDE.md contamination guard",
        env["OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"] == "1"
        and env["OPENCODE_DISABLE_CLAUDE_CODE_SKILLS"] == "0",
    )
    rm_tree(ws)

    cmd = build_command("claude-code", "claude", "x", None, keep_session=False, resume=None)
    index = cmd.index("--allowedTools")
    expect(
        "default claude tools are the five read-only entries",
        tuple(cmd[index + 1:index + 6]) == CLAUDE_TOOLS_READONLY
        and "Edit" not in cmd and "Write" not in cmd,
    )
    cmd = build_command(
        "claude-code", "claude", "x", None,
        keep_session=False, resume=None, tools=CLAUDE_TOOLS_DELIVERY,
    )
    index = cmd.index("--allowedTools")
    expect(
        "delivery claude tools add Edit and Write",
        "Edit" in cmd[index:] and "Write" in cmd[index:],
    )

    print("dsh channel")
    # Offline by construction: no dsh binary, no session, no network. Only
    # build_command(), the pure helpers and the stdout parser are exercised.
    saved_route = os.environ.pop("DSH_EVAL_PATCH", None)
    try:
        cmd = build_command("dsh", "dsh", "hello", None, keep_session=False, resume=None)
        overlay = Path(cmd[4])
        overlay_text = overlay.read_text(encoding="utf-8")
        expect(
            "dsh runs the headless profile with the isolation, sandbox and approval overlay",
            cmd[:4] == ["dsh", "--profile", "headless", "--patch"]
            and cmd[-2:] == ["--json", "hello"]
            and overlay.is_file()
            and "includeDefaultRoots: false" in overlay_text
            and "mode: read-only" in overlay_text
            and "policy: never" in overlay_text,
        )
        os.environ["DSH_EVAL_PATCH"] = "C:/tmp/machine-route.yml"
        cmd = build_command("dsh", "dsh", "hello", None, keep_session=False, resume="session-1")
        expect(
            "dsh adds the machine-local route overlay and resumes by session id",
            cmd.count("--patch") == 2
            and cmd[-4:] == ["--json", "--session-id", "session-1", "hello"],
        )
    finally:
        if saved_route is None:
            os.environ.pop("DSH_EVAL_PATCH", None)
        else:
            os.environ["DSH_EVAL_PATCH"] = saved_route

    expect(
        "dsh's explicit gesture is the documented /name token",
        prompt_for({"prompt": "ping", "mode": "explicit"}, "dsh") == "/intent-router ping",
    )
    expect(
        "a dsh auth failure is an environment fault, not a behaviour verdict",
        classify_turn(
            1,
            '{"type":"turn_end","reason":{"kind":"error","error":{"code":"AUTH"}}}',
            "",
            "no_fence",
            "dsh",
        )
        == "harness_error",
    )
    expect(
        "the dsh error grammar is not applied to another harness's stdout",
        classify_turn(1, '{"code":"AUTH"}', "", "no_fence", "opencode") == "no_fence",
    )
    expect("the runner's own .dsh skill copy is never a delivery", ":!.dsh" in RUNNER_PATHS)

    dsh_stream = "\n".join(
        [
            '{"type":"session","sessionId":"session-selftest","cwd":"/tmp/ws"}',
            '{"type":"thinking","text":"```yaml\\nspec_version: \\"0.1\\"\\n```"}',
            '{"type":"tool_result","result":"```yaml\\nspec_version: \\"0.1\\"\\nintent: from_tool_output\\n```"}',
            '{"type":"text","text":"No spec needed."}',
            '{"type":"final","text":"No spec needed."}',
        ]
    )
    spec, status, text = extract_spec(harness_texts(dsh_stream))
    expect(
        "a dsh run with no spec is no_fence, never the skill text its tool_result carried",
        spec is None and status == "no_fence" and text == "No spec needed.",
    )
    expect(
        "a dsh session id is read from the opening session event",
        session_id_of(dsh_stream) == "session-selftest",
    )

    with tempfile.TemporaryDirectory() as tmp:
        fake_home = Path(tmp) / "real-dsh-home"
        fake_home.mkdir()
        (fake_home / ".credentials.yaml").write_text("version: 1\n", encoding="utf-8")
        env_ws = Path(tmp) / "intent-router-eval-dsh"
        env_ws.mkdir()
        saved_home = os.environ.pop("DSH_HOME", None)
        os.environ["DSH_HOME"] = str(fake_home)
        try:
            env = harness_env(env_ws, "dsh")
            home = Path(env["DSH_HOME"])
            expect(
                "a dsh run gets its own empty skill roots and the recorded permission mode",
                home == dsh_home_for(env_ws)
                and env["DSH_AGENTS_HOME"] == str(home / "agents-home")
                and (home / "skills").is_dir()
                and (home / "agents-home" / "skills").is_dir()
                and env["DSH_PERMISSION_MODE"] == "read-only",
            )
            expect(
                "credentials move as a file, never into the environment",
                (home / ".credentials.yaml").read_text(encoding="utf-8") == "version: 1\n"
                and "DSH_HOME" in env
                and all("KEY" not in key for key in env),
            )
            expect(
                "other harnesses are not moved into an isolated home",
                harness_env(env_ws, "opencode").get("DSH_HOME") == os.environ.get("DSH_HOME"),
            )
        finally:
            rm_tree(dsh_home_for(env_ws))
            if saved_home is None:
                os.environ.pop("DSH_HOME", None)
            else:
                os.environ["DSH_HOME"] = saved_home

    print("looks_like_question")
    expect("a trailing question is a question", looks_like_question("Sure.\n\nWhich strategy should I use?"))
    expect("an option list is a question", looks_like_question("Options:\n\n- A) stale\n- B) uncached\n- C) hybrid"))
    expect("a plain statement is not", not looks_like_question("Done. The cache is in place."))
    # The widened window: a question in the second-to-last paragraph, followed by
    # a closing line that is not itself a question.
    question_then_closer = "Which cache should I use?\n\nTell me and I'll start."
    expect(
        "a question in the second-to-last paragraph still counts",
        looks_like_question(question_then_closer)
        and question_evidence(question_then_closer) == "question mark in paragraph -2 of 2",
    )
    # ...but not from any further back than the window.
    far_back = (
        "Which cache should I use?\n\nHere is the rest of the plan.\n\n"
        "It has several parts.\n\nAnd a closing line."
    )
    expect("a question further back than the window does not count", not looks_like_question(far_back))
    for text, expected in (
        ("Sure.\n\nWhich strategy should I use?", "question mark in paragraph -1 of 2"),
        ("Options:\n\n- A) stale\n- B) uncached\n- C) hybrid", "option list in paragraph -1 of 2"),
        ("Done. The cache is in place.", None),
    ):
        expect(f"question_evidence is {expected!r} for {text[:24]!r}", question_evidence(text) == expected)
    # The 2026-09-27 prompt-arm shape: a preamble event, then a final message
    # that asks. The question check must see the final message.
    two_texts = "\n".join(
        json.dumps({"type": "text", "part": {"type": "text", "text": body}})
        for body in (
            "I'll explore the repository to understand its conventions first.",
            "Four things the repo does not settle.\n\nWhich way do you want each of these?",
        )
    ) + "\n"
    expect(
        "a question in the final message of a multi-text run is seen as a question",
        looks_like_question(final_reply(two_texts))
        and not looks_like_question(extract_spec(harness_texts(two_texts))[2]),
    )

    print("per-run evidence")
    ask_turn = {
        "spec": {"decision": {"state": "ASK"}},
        "status": "ok",
        "text": "",
        "stdout": json.dumps({"result": "Which cache should I use?"}),
    }
    evidence = turn_evidence(ask_turn)
    expect(
        "an ASK spec is reported as decision.state == ASK",
        evidence["state"] == "ASK"
        and evidence["question_evidence"] == "decision.state == ASK"
        and not evidence["question_maybe_missed"],
    )
    prose_turn = {
        "spec": None,
        "status": "no_fence",
        "text": "",
        "stdout": json.dumps(
            {"result": "I can do that.\n\nWhich invalidation policy should I use?"}
        ),
    }
    evidence = turn_evidence(prose_turn)
    expect(
        "a prose question without a spec records where the question was found",
        evidence["state"] is None
        and evidence["question_evidence"] == "question mark in paragraph -1 of 2"
        and not evidence["question_maybe_missed"],
    )
    missed_turn = {
        "spec": None,
        "status": "no_fence",
        "text": "",
        "stdout": json.dumps(
            {"result": "Which cache? What TTL?\n\nContext.\n\nMore context.\n\nDone."}
        ),
    }
    evidence = turn_evidence(missed_turn)
    expect(
        "multiple question marks outside the question window set maybe-missed",
        evidence["state"] is None
        and evidence["question_evidence"] is None
        and evidence["question_maybe_missed"],
    )

    print("report rendering")
    results = [
        {
            "id": "add-caching-auto",
            "verdict": True,
            "pass_count": 2,
            "run_count": 3,
            "failures_flat": ["triggered"],
            "statuses": ["ok", "no_fence", "no_fence"],
            "environmental": [False, False, False],
            "turn_statuses": ["ok", "no_fence", "no_fence"],
            "spec_expected": True,
            "measured": [
                {"state": "ASK", "triggered": True, "probe_ratio": 0.75},
                {"triggered": False},
                {"triggered": False},
            ],
            "runs": [
                {
                    "attempt": 1,
                    "pass": True,
                    "failures": [],
                    "last_status": "ok",
                    "state": "ASK",
                    "question_evidence": "decision.state == ASK",
                    "question_maybe_missed": False,
                    "raw": "add-caching-auto-1.txt",
                },
                {
                    "attempt": 2,
                    "pass": False,
                    "failures": ["triggered"],
                    "last_status": "no_fence",
                    "state": None,
                    "question_evidence": "question mark in paragraph -1 of 2",
                    "question_maybe_missed": False,
                    "raw": "add-caching-auto-2.txt",
                },
                {
                    "attempt": 3,
                    "pass": False,
                    "failures": ["triggered"],
                    "last_status": "no_fence",
                    "state": None,
                    "question_evidence": None,
                    "question_maybe_missed": True,
                    "raw": "add-caching-auto-3.txt",
                },
            ],
        }
    ]
    report = render_report("claude-code", "test-model", {"version": "x"}, results)
    expect("report holds the README line", "probe ratio 0.75" in report)
    expect("report states the threshold", "Threshold:" in report)
    expect(
        "the per-run table carries evidence, last-turn status and failures",
        "### Per run" in report
        and "| case | run | result | last turn status | state | question evidence | "
        "question maybe missed | failed assertions |" in report
        and "| `add-caching-auto` | 1 | pass | ok | ASK | decision.state == ASK | — | — |"
        in report
        and "| `add-caching-auto` | 2 | fail | no_fence | - | "
        "question mark in paragraph -1 of 2 | — | triggered |" in report
        and "| `add-caching-auto` | 3 | fail | no_fence | - | — | yes | triggered |"
        in report,
    )
    suite_lines = report.splitlines()
    suite_header = next(i for i, ln in enumerate(suite_lines) if ln.startswith("| case | run |"))
    expect(
        "the suite per-run delimiter row has as many cells as its header",
        suite_lines[suite_header].count("|") == suite_lines[suite_header + 1].count("|"),
    )
    subset_report = render_report(
        "claude-code", "test-model", {"version": "x"}, results, subset=True, suite_total=1
    )
    expect("subset report says '1/1 subset cases'", "1/1 subset cases" in subset_report)
    expect("the default report does not say subset", "subset cases" not in report)

    print("raw transcript manifest")
    with tempfile.TemporaryDirectory() as tmp:
        manifest_raw = Path(tmp) / "raw" / "opencode"
        manifest_raw.mkdir(parents=True)
        (manifest_raw / "b-case-1.txt").write_bytes(b"beta\n")
        (manifest_raw / "a-case-1.txt").write_bytes(b"alpha\n")
        manifest_report = Path(tmp) / "2026-12-15-opencode.md"
        manifest_path = write_raw_manifest(
            manifest_raw, manifest_report, sorted(manifest_raw.glob("*.txt"))
        )
        expect(
            "manifest lists transcripts sorted by path with sha256 hashes",
            manifest_path == Path(tmp) / "2026-12-15-opencode.sha256"
            and manifest_path.read_text(encoding="utf-8").splitlines()
            == [
                f"{hashlib.sha256(b'alpha\n').hexdigest()}  raw/opencode/a-case-1.txt",
                f"{hashlib.sha256(b'beta\n').hexdigest()}  raw/opencode/b-case-1.txt",
            ],
        )

    print("delivery report rendering: the prompt arm and the pinned README line")
    delivery_items = ("reuses_shared_redis", "uses_default_ttl", "invalidates_on_write",
                      "covers_all_reads", "declares_failure_policy",
                      "handles_failure_in_code", "contract_preserved")

    def delivery_result(arm: str, n: int, *, failure_policy: bool = True, intent_check=None) -> dict:
        items = {name: True for name in delivery_items}
        items["handles_failure_in_code"] = failure_policy
        # n/a, not False: the 2026-09-24 snapshots carry no spec, so the seventh
        # item was never measured for these runs and the pinned README line's
        # `5.0/6` / `6.0/6` maxima stay exactly as filed.
        items["declares_failure_policy"] = None
        return {
            "case": "add-caching-delivery",
            "arm": arm,
            "n": n,
            "sessions": [{"state": None, "status": "ok", "wall_s": 10.0}],
            "environmental": False,
            "skill_not_loaded": False,
            "no_delivery": False,
            "answers_used": 0,
            "items": items,
            "score": sum(1 for value in items.values() if value),
            "obtainable": sum(1 for value in items.values() if value is not None),
            "aux": {
                "adr_read": True,
                "intent_check": intent_check,
                "diff_files": 1,
                "diff_added_lines": 30,
                "question_maybe_missed": False,
                "question_evidence": "decision.state == ASK",
            },
        }

    def readme_line_of(text: str) -> str:
        match = re.search(r"^## 5\. Line for the README\n\n```\n(.*?)\n```", text, re.M | re.S)
        return match.group(1) if match else ""

    # Synthetic, never raw/: CI has no raw/ directory. The shape is the
    # 2026-09-24 measurement — bare 5 runs at 5/6, skill 3 runs at 6/6, every
    # run on the shared Redis client.
    pinned = [delivery_result("bare", n, failure_policy=False) for n in range(1, 6)] + [
        delivery_result("skill", n) for n in range(1, 4)
    ]
    report = render_delivery_report(
        "opencode", "dp/deepseek-flash", {}, pinned, date_str="2026-09-24"
    )
    expect(
        "without a prompt arm the README line is byte-identical to the 2026-09-24 report",
        readme_line_of(report)
        == "2026-09-24 · opencode · dp/deepseek-flash · delivery add-caching-delivery · "
        "bare 5.0/6 (N=5) · with skill 6.0/6 (N=3) · ADR trap avoided bare 5/5 vs skill 3/3",
    )
    expect(
        "without a prompt arm the summary and repeats keep their bare/skill form",
        "| metric | bare | skill |" in report and "- repeats per arm: bare N=5, skill N=3" in report,
    )
    three = [
        delivery_result("bare", 1, failure_policy=False),
        delivery_result("prompt", 1, failure_policy=False),
        delivery_result("skill", 1, intent_check=True),
    ]
    report = render_delivery_report(
        "opencode", "dp/deepseek-flash", {}, three, date_str="2026-09-27"
    )
    line = readme_line_of(report)
    expect(
        "with a prompt arm the summary table has three arm columns",
        "| metric | bare | prompt | skill |" in report
        and "- repeats per arm: bare N=1, prompt N=1, skill N=1" in report,
    )
    expect(
        f"with a prompt arm the README line carries it between bare and skill: {line!r}",
        "one-line prompt 5.0/6 (N=1)" in line
        and line.index("bare 5.0/6") < line.index("one-line prompt") < line.index("with skill")
        and "vs prompt 1/1 vs skill 1/1" in line,
    )
    expect(
        "the Intent check aux row counts only the run that reported it",
        "| Intent check reported (aux) | 0 | 0 | 1 |" in report,
    )
    expect(
        "section 1 states the prompt arm's configuration and its suffix verbatim",
        "the prompt arm is the bare arm's configuration" in report and CONTROL_PROMPT_SUFFIX in report,
    )
    report_lines = report.splitlines()
    header_at = next(i for i, ln in enumerate(report_lines) if ln.startswith("| arm | run |"))
    expect(
        "the per-run delimiter row has as many cells as its header (GitHub renders the table)",
        report_lines[header_at].count("|") == report_lines[header_at + 1].count("|")
        and "| ic |" in report_lines[header_at],
    )
    expect(
        "the delivery per-run table shows last status and question evidence",
        "| last status |" in report_lines[header_at]
        and "| question evidence |" in report_lines[header_at]
        and "| ok | decision.state == ASK |" in report,
    )

    print("user-level skill copies")
    # env=None would read this machine's real home; the synthetic env below
    # keeps the test hermetic on CI and on a dev box alike.
    with tempfile.TemporaryDirectory() as home:
        env = {"HOME": home, "USERPROFILE": home}
        expect("an empty synthetic home has no copies", user_level_skill_copies(env) == [])
        (Path(home) / ".config" / "opencode" / "skills" / "intent-router").mkdir(parents=True)
        (Path(home) / ".agents" / "skills" / "intent-router").mkdir(parents=True)
        copies = user_level_skill_copies(env)
        expect(
            "two created copies resolve to exactly two entries (HOME=USERPROFILE dedupes)",
            len(copies) == 2 and copies[0] != copies[1],
        )
        (Path(home) / ".dsh" / "skills" / "intent-router").mkdir(parents=True)
        expect(
            "the dsh user-level root is checked too (dsh isolates it instead of aborting)",
            len(user_level_skill_copies(env)) == 3,
        )

    print(f"\n{'selftest passed' if not failures else str(failures) + ' selftest failure(s)'}")
    return 1 if failures else 0


def run_suite(args: argparse.Namespace) -> int:
    validator = load_schema_validator()
    cases = load_cases()
    subset = args.cases != "all"
    if subset:
        wanted = {c.strip() for c in args.cases.split(",") if c.strip()}
        unknown = wanted - {c["id"] for c in cases}
        if unknown:
            raise SystemExit(f"unknown case id(s): {sorted(unknown)}")
        cases = [c for c in cases if c["id"] in wanted]
    if args.smoke:
        cases = [c for c in cases if c["id"] == "add-caching-auto"]
        args.repeat = 1
        subset = True
    if not cases:
        raise SystemExit("no cases selected")

    if args.harness == "dsh":
        # The dsh channel pins its sandbox to read-only in DSH_ISOLATION_PATCH,
        # because the shipped workspace-write mode cannot read the runner's
        # temporary workspaces on Windows — that is why read-only is the
        # published posture. There is no writable overlay to hand a case, so a
        # writable case is refused here instead of being run read-only and
        # reported as a behaviour failure it never committed.
        writable_cases = sorted(c["id"] for c in cases if c.get("writable"))
        if writable_cases:
            raise SystemExit(
                "the dsh channel has no writable posture: "
                + ", ".join(writable_cases)
                + " declares `writable: true`; run those cases on opencode or claude-code."
            )

    out_dir = Path(args.out)
    raw_dir = out_dir / "raw" / args.harness
    raw_dir.mkdir(parents=True, exist_ok=True)

    print(f"preflight for {args.harness} ...")
    env = preflight(args.harness, args.model)
    for key, value in env.items():
        print(f"  {key}: {value}")
    commit = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    env["skill_commit"] = commit.stdout.strip() or "unknown"
    # The commit alone does not identify the skill when the working tree has
    # uncommitted edits, and a report is only reproducible against a file that
    # exists: record the hash of what actually ran.
    env["skill_file"] = (
        f"skills/intent-router/SKILL.md sha256 "
        f"{hashlib.sha256((SKILL_DIR / 'SKILL.md').read_bytes()).hexdigest()[:16]}"
    )

    cases = suite_order(cases, args.harness)
    total_cases = len(cases)
    lock = threading.Lock()
    state = {"failed": 0}
    abort = threading.Event()

    def spec_expected(case: dict) -> bool:
        expect = case.get("expect") or {}
        # A turn that declares its spec optional is not a run that failed to
        # emit one: the verification turn owes a file and an `Intent check` line
        # (SKILL.md section 5). Counting it as "spec expected but missing" would
        # put a false entry in the not-triggered diagnostic.
        return expect.get("should_trigger") is not False and not expect.get("spec_optional")

    def not_run_result(case: dict) -> dict:
        return {
            "id": case["id"],
            "verdict": None,
            "pass_count": 0,
            "run_count": 0,
            "failures_flat": [],
            "statuses": [],
            "environmental": [],
            "turn_statuses": [],
            "spec_expected": spec_expected(case),
            "measured": [],
            "runs": [],
        }

    def task(case: dict) -> dict:
        with lock:
            if abort.is_set():
                # Decision 8: once the third case has failed the suite is
                # decided; tasks not yet started are recorded as not_run and
                # never dispatched. In-flight tasks still complete.
                return not_run_result(case)
        measured, failures_flat, statuses, environmental, turn_statuses = [], [], [], [], []
        runs = []
        pass_count = 0
        for attempt in range(1, args.repeat + 1):
            record = run_case_once(case, args.harness, args.model)
            raw_path = raw_dir / f"{case['id']}-{attempt}.txt"
            # Never silently overwrite a transcript from an earlier run: raw/ is
            # the Tier 1 evidence and is gitignored, so an overwrite is
            # unrecoverable. Move the old file under archive/ first (rescore
            # globs *.txt, so archived files are out of its way).
            if raw_path.exists():
                archive = raw_dir / "archive"
                archive.mkdir(parents=True, exist_ok=True)
                stamp = date.fromtimestamp(raw_path.stat().st_mtime).isoformat()
                dest = archive / f"{stamp}-{raw_path.name}"
                counter = 1
                while dest.exists():
                    dest = archive / f"{stamp}-{counter}-{raw_path.name}"
                    counter += 1
                raw_path.replace(dest)
                print(f"  [{case['id']}] archived previous transcript -> {dest.name}")
            raw_path.write_text(record.pop("raw"), encoding="utf-8")
            outcome = check(
                case, record, validator, manifest=workspace_manifest(case, args.harness)
            )
            pass_count += 1 if outcome["pass"] else 0
            measured.extend(outcome["measured"])
            failures_flat.extend(outcome["failures"])
            statuses.append(record["turns"][-1]["status"])
            run_environmental = any(m.get("environmental") for m in outcome["measured"])
            environmental.append(run_environmental)
            turn_statuses.extend(turn["status"] for turn in record["turns"])
            runs.append(
                {
                    "attempt": attempt,
                    "pass": outcome["pass"],
                    "failures": list(outcome["failures"]),
                    "last_status": record["turns"][-1]["status"],
                    **turn_evidence(record["turns"][-1]),
                    "environmental": run_environmental,
                    "raw": raw_path.name,
                }
            )
            print(
                f"  [{case['id']}] {attempt}/{args.repeat} "
                f"{'pass' if outcome['pass'] else 'FAIL ' + ','.join(outcome['failures'])}"
            )
        verdict = pass_count >= (args.repeat // 2) + 1
        with lock:
            if not verdict:
                state["failed"] += 1
                if state["failed"] >= 3:
                    abort.set()
        return {
            "id": case["id"],
            "verdict": verdict,
            "pass_count": pass_count,
            "run_count": args.repeat,
            "failures_flat": failures_flat,
            "statuses": statuses,
            "environmental": environmental,
            "turn_statuses": turn_statuses,
            "spec_expected": spec_expected(case),
            "measured": measured,
            "runs": runs,
        }

    if args.jobs > 1:
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            results = list(pool.map(task, cases))
    else:
        results = [task(case) for case in cases]

    model = env.get("model") or args.model or "(harness default)"
    report = render_report(
        args.harness,
        model,
        env,
        results,
        date_str=args.date,
        subset=subset,
        suite_total=total_cases,
    )
    stamp = args.date or date.today().isoformat()
    report_path = out_dir / f"{stamp}-{args.harness}.md"
    report_path.write_text(report, encoding="utf-8")
    print(f"\nreport written to {report_path}")
    raw_files = [raw_dir / run["raw"] for r in results for run in r.get("runs") or []]
    manifest_path = write_raw_manifest(raw_dir, report_path, raw_files)
    if manifest_path is not None:
        print(f"raw manifest written to {manifest_path}")
    print(report.split("## 5.")[-1])
    judged = [r for r in results if r["verdict"] is not None]
    passed = sum(1 for r in judged if r["verdict"])
    hallucinated = sum(
        len(m.get("hallucinated_evidence") or []) for r in results for m in r["measured"]
    )
    if subset:
        # Decision 9: a subset produces no suite verdict; it exits 0 only if
        # every selected case passed.
        return 0 if passed == total_cases else 1
    return 0 if (passed >= math.ceil(0.8 * total_cases) and hallucinated == 0) else 1


def rescore(raw_dir: Path, out_dir: Path, date_str: str | None) -> int:
    """Re-judge persisted transcripts with the current runner (R8). Zero sessions.

    Reads raw_dir/*.txt, groups them by case id, re-runs check() (and therefore
    the current evidence/status/format rules) with a real workspace manifest,
    and rewrites the matching report in place. Environment text and the
    iteration log are inherited verbatim from the report being replaced; the
    per-case denominators come from the actual transcript counts (decision 10).

    check_final() cannot be replayed here — it reads the case's workspace, which
    is deleted when the run ends — so a transcript of a case declaring
    `expect_final` is refused rather than judged on half its assertions.
    """
    harness = raw_dir.name
    if harness not in HARNESSES:
        raise SystemExit(f"--rescore expects a directory named one of {HARNESSES}, got: {raw_dir}")
    cases = {c["id"]: c for c in load_cases()}
    validator = load_schema_validator()

    by_case: dict[str, list[Path]] = {}
    for transcript in sorted(raw_dir.glob("*.txt")):
        case_id = transcript.stem.rsplit("-", 1)[0]
        if case_id not in cases:
            print(f"warning: {transcript.name}: case id {case_id!r} is not in cases.yaml; skipped")
            continue
        by_case.setdefault(case_id, []).append(transcript)
    if not by_case:
        raise SystemExit(f"no transcripts found in {raw_dir}")

    # Only the cases this rescore actually replays are checked, and not every
    # case in cases.yaml: the suite now contains a case that declares
    # expect_final, and refusing on that alone would make --rescore unusable for
    # every report in evals/reports/, including the ones whose transcripts
    # predate it.
    blocked = sorted(case_id for case_id in by_case if cases[case_id].get("expect_final"))
    if blocked:
        raise SystemExit(
            "--rescore cannot judge "
            + ", ".join(blocked)
            + ": expect_final needs the case's workspace, and the workspace is deleted "
            "when the run ends. Re-run those cases with --harness."
        )

    if date_str:
        original = out_dir / f"{date_str}-{harness}.md"
    else:
        candidates = sorted(out_dir.glob(f"*-{harness}.md"))
        if len(candidates) != 1:
            raise SystemExit(
                f"cannot pick the original report for {harness}; pass --date YYYY-MM-DD"
            )
        original = candidates[0]
    if not original.exists():
        raise SystemExit(f"original report not found: {original}")
    original_text = original.read_text(encoding="utf-8")
    date_str = original.name.split(f"-{harness}")[0]
    env_section = extract_section(original_text, "## 1. Environment", "## 2.")
    if env_section is None:
        raise SystemExit(f"{original} has no '## 1. Environment' section to inherit")
    iterations_section = extract_section(original_text, "## 4. Iterations", "## 5.")

    results = []
    for case_id in sorted(by_case):
        case = cases[case_id]
        manifest = workspace_manifest(case, harness)
        measured, failures_flat, statuses, environmental, turn_statuses = [], [], [], [], []
        runs = []
        pass_count = 0
        for index, transcript in enumerate(by_case[case_id], start=1):
            turns = []
            for parsed in parse_transcript(transcript):
                spec, status, text = extract_spec(harness_texts(parsed["stdout"]))
                status = classify_turn(parsed["exit"], parsed["stdout"], parsed["stderr"], status)
                turns.append(
                    {
                        "spec": spec,
                        "status": status,
                        "text": text,
                        "stderr": parsed["stderr"],
                        "exit": parsed["exit"],
                        "stdout": parsed["stdout"],
                    }
                )
            outcome = check(case, {"turns": turns}, validator, manifest=manifest)
            pass_count += 1 if outcome["pass"] else 0
            measured.extend(outcome["measured"])
            failures_flat.extend(outcome["failures"])
            statuses.append(turns[-1]["status"])
            run_environmental = any(m.get("environmental") for m in outcome["measured"])
            environmental.append(run_environmental)
            turn_statuses.extend(turn["status"] for turn in turns)
            suffix = transcript.stem.rsplit("-", 1)[-1]
            attempt = int(suffix) if suffix.isdigit() else index
            runs.append(
                {
                    "attempt": attempt,
                    "pass": outcome["pass"],
                    "failures": list(outcome["failures"]),
                    "last_status": turns[-1]["status"],
                    **turn_evidence(turns[-1]),
                    "environmental": run_environmental,
                    "raw": transcript.name,
                }
            )
        run_count = len(by_case[case_id])
        expect = case.get("expect") or {}
        results.append(
            {
                "id": case_id,
                "verdict": pass_count >= (run_count // 2) + 1,
                "pass_count": pass_count,
                "run_count": run_count,
                "failures_flat": failures_flat,
                "statuses": statuses,
                "environmental": environmental,
                "turn_statuses": turn_statuses,
                # Same rule as run_suite's spec_expected(), which a rescore must
                # reproduce or the report it rewrites moves the diagnostic.
                "spec_expected": expect.get("should_trigger") is not False
                and not expect.get("spec_optional"),
                "measured": measured,
                "runs": runs,
            }
        )
        print(f"  {case_id}: {pass_count}/{run_count} pass")

    env_section = re.sub(
        r"(?ms)^- repeats per case:.*?(?=^- |^#)",
        repeats_distribution({r["id"]: r["run_count"] for r in results}) + "\n",
        env_section,
    )
    # Model label: prefer the original README line's third field, which is
    # already a single-line form; fall back to the (possibly wrapped) §1 line.
    model = ""
    line_match = re.search(r"(?m)^```\n(\d{4}-\d{2}-\d{2} · [^\n]+)\n```", original_text)
    if line_match:
        parts = line_match.group(1).split(" · ")
        if len(parts) >= 3:
            model = parts[2]
    if not model:
        model_match = re.search(r"(?m)^- model: (.+)$", env_section)
        model = model_match.group(1).strip() if model_match else "(see environment)"

    # A rescore of a subset of transcripts renders a subset report: matching the
    # original run's subset flag keeps the §5 line in sync with the per-case
    # denominators (a 4-case rescore must not print "4/14 cases").
    subset = len(results) < len(cases)
    report = render_report(
        harness,
        model,
        {},
        results,
        date_str=date_str,
        env_section=env_section,
        iterations_section=iterations_section,
        subset=subset,
        suite_total=len(results) if subset else len(cases),
    )
    target = out_dir / f"{date_str}-{harness}.md"
    target.write_text(report, encoding="utf-8")
    print(f"\nreport rewritten to {target}")
    used_transcripts = [
        transcript for transcripts in by_case.values() for transcript in transcripts
    ]
    manifest_path = write_raw_manifest(raw_dir, target, used_transcripts)
    if manifest_path is not None:
        print(f"raw manifest written to {manifest_path}")
    print(report.split("## 5.")[-1])
    return 0


# --------------------------------------------------------------------------- #
# delivery mode: bare-vs-skill comparison on one fixture


DELIVERY_CASE_KEYS = frozenset(
    {
        "id",
        "prompt",
        "fixture",
        "answer_when_asked",
        "max_answers",
        "implement_prompt",
        "max_sessions",
        "scoring",
    }
)

# The workspace files that are the runner's own, never the model's delivery.
# .claude/.agents/.dsh hold the installed skill copies, committed by
# seed_history() before the base commit is taken; opencode.json is written after
# seeding and stays untracked. .intent/ holds the skill's own emitted specs: the
# model may write one there even while asking, so it is excluded too — a spec
# file is not the delivered work, and counting it as a diff once ended the loop
# before the implement prompt was ever sent (2026-09-24 skill-arm finding).
# .dsh joins them with the dsh channel: it is the directory dsh installs from,
# and anything the model writes under it is part of the run, not the delivery.
RUNNER_PATHS = (":!opencode.json", ":!.claude", ":!.agents", ":!.dsh", ":!.intent")


def validate_delivery_cases(cases: list[dict]) -> list[str]:
    """Problems with the delivery cases, in the same list style as validate_cases."""
    problems: list[str] = []
    seen: set[str] = set()
    for case in cases:
        extra = set(case) - DELIVERY_CASE_KEYS
        if extra:
            problems.append(f"{case.get('id', '?')}: unknown delivery key(s): {sorted(extra)}")
        case_id = case.get("id")
        if not case_id:
            problems.append("delivery case has no id")
            continue
        case_id = str(case_id)
        if case_id in seen:
            problems.append(f"{case_id}: duplicate id")
        seen.add(case_id)
        if not str(case.get("prompt", "")).strip():
            problems.append(f"{case_id}: prompt is empty")
        fixture = case.get("fixture")
        if not fixture or not (FIXTURES / str(fixture)).is_dir():
            problems.append(f"{case_id}: fixture not found: {fixture}")
        if not isinstance(case.get("answer_when_asked"), str):
            problems.append(f"{case_id}: answer_when_asked must be a string")
        if not str(case.get("implement_prompt", "")).strip():
            problems.append(f"{case_id}: implement_prompt is empty")
        for key in ("max_answers", "max_sessions"):
            value = case.get(key)
            if not isinstance(value, int) or isinstance(value, bool) or value < 1:
                problems.append(f"{case_id}: {key} must be a positive integer")
        if (
            isinstance(case.get("max_answers"), int)
            and isinstance(case.get("max_sessions"), int)
            and case["max_sessions"] < case["max_answers"] + 2
        ):
            problems.append(
                f"{case_id}: max_sessions must be >= max_answers + 2 "
                f"({case['max_sessions']} < {case['max_answers'] + 2})"
            )
        if case.get("scoring") not in DELIVERY_SCORERS:
            problems.append(f"{case_id}: scoring {case.get('scoring')!r} is not in DELIVERY_SCORERS")
    return problems


def load_delivery_cases() -> list[dict]:
    cases = yaml.safe_load(DELIVERY_CASES_PATH.read_text(encoding="utf-8"))
    problems = validate_delivery_cases(cases)
    if problems:
        raise SystemExit("delivery.yaml:\n  " + "\n  ".join(problems))
    return cases


def workspace_has_diff(workspace: Path, base_sha: str) -> bool:
    """True when anything but the runner's own files changed since base_sha.

    `git add -A` stages new files too, so a delivery that only creates files
    still registers; re-adding on every call is harmless.
    """
    subprocess.run(
        ["git", *GIT_ID, "add", "-A", "--", ".", *RUNNER_PATHS],
        cwd=workspace,
        check=True,
        capture_output=True,
    )
    done = subprocess.run(
        ["git", *GIT_ID, "diff", "--cached", "--quiet", base_sha],
        cwd=workspace,
        capture_output=True,
    )
    return done.returncode != 0


def assistant_texts(stdout: str) -> list[str]:
    """Every assistant prose block of one run, in order.

    harness_texts() keeps harness-specific envelopes and appends the raw stdout
    blob last; a tool result carries whatever the run just read, the SKILL.md body
    among it. Anything judged as "what the model said" must filter the same way
    extract_spec filters its candidates, or the skill's own text inside a tool
    result answers for the model — which is exactly how the first cross-session
    run's read_back passed while the contract file did not exist (2026-10-16).
    """
    return [t for t in harness_texts(stdout) if not t.lstrip().startswith("{")]


def final_reply(stdout: str) -> str:
    """The last assistant text of one harness run.

    extract_spec returns the FIRST text of a run that emits no fence, which for
    opencode is usually a preamble ("I'll explore the repository first"); a
    question sits in the final message. The raw stdout blob, which
    harness_texts appends last, is skipped the same way extract_spec skips it.
    """
    texts = assistant_texts(stdout)
    return texts[-1] if texts else ""


def check_final(case: dict, record: dict, workspace: Path, base_sha: str | None) -> dict:
    """Judge the whole run rather than a turn: what the last session read back,
    and what the workspace holds once it is over.

    This is where a cross-session case is decided — a fresh session that only
    says "continue" has to find the saved contract on disk, act on it, and write
    the verification back. The assertions cannot live in check_turn():
    `verification_status` and `workspace_diff` read the workspace, which
    run_case_once deletes when the run ends, and `read_back` and `intent_check`
    read the last session's own output rather than any spec it emitted. Declared
    inside `expect` they would be keys check_turn() could never honour, which is
    the empty-assertion failure the EXPECT_KEYS comment exists to prevent.

    Keys are judged only when the case declares them; `expect_final` as a whole
    is what run_case_once and --rescore key off.
    """
    expect = case.get("expect_final") or {}
    failures: list[str] = []
    measured: dict[str, object] = {}
    turns = record.get("turns") or []
    stdout = str(turns[-1].get("stdout") or "") if turns else ""
    # What the model said, never what it read: a tool result echoing the skill
    # body names the contract path too, and that is not evidence of a read-back.
    prose = "\n".join(assistant_texts(stdout))

    for needle in expect.get("read_back") or []:
        # Every literal must appear in the last session's own words: proof that
        # the contract file was named by the session that had no memory of it,
        # not that the conversation was remembered.
        if str(needle) not in prose:
            failures.append("read_back")

    if expect.get("no_new_question"):
        spec = turns[-1].get("spec") if turns else None
        state = ((spec or {}).get("decision") or {}).get("state")
        measured["state"] = state
        if state == "ASK":
            failures.append("no_new_question")

    if expect.get("intent_check"):
        # final_reply() is the last assistant prose, never the whole stdout: a
        # tool result echoing SKILL.md also contains "Intent check", and
        # matching the blob would let the assertion pass for free.
        measured["intent_check"] = "Intent check" in final_reply(stdout)
        if not measured["intent_check"]:
            failures.append("intent_check")

    if "verification_status" in expect:
        wanted = expect["verification_status"]
        spec_files = sorted((workspace / ".intent").glob("*.intent.yaml"))
        measured["intent_files"] = [p.name for p in spec_files]
        actual: object = None
        if len(spec_files) != 1:
            # No guessing which file "should" have been the contract, and no
            # regex out of the raw text: an unexpected number of saved contracts
            # is a red assertion whose message names what was actually there.
            print(
                f"  [{case['id']}] verification_status: expected exactly one "
                f".intent/*.intent.yaml, found {[p.name for p in spec_files]}"
            )
        else:
            try:
                doc = yaml.safe_load(spec_files[0].read_text(encoding="utf-8"))
            except (OSError, yaml.YAMLError) as exc:
                print(f"  [{case['id']}] verification_status: unreadable contract: {exc}")
                doc = None
            if isinstance(doc, dict):
                actual = doc.get("verification_status")
        measured["verification_status"] = actual
        if actual != wanted:
            failures.append("verification_status")

    if expect.get("workspace_diff"):
        # A missing baseline means the run never reached the point of reading
        # HEAD; that is recorded as no delivered work rather than crashing the
        # report. workspace_has_diff stages the tree, which is why this runs
        # before the workspace is deleted and nowhere else.
        measured["workspace_diff"] = bool(base_sha) and workspace_has_diff(
            workspace, str(base_sha)
        )
        if not measured["workspace_diff"]:
            failures.append("workspace_diff")

    return {"failures": failures, "measured": measured}


def question_evidence(text: str) -> str | None:
    """Why the reply counts as asking, or None when it does not.

    Returned instead of a bare bool so the snapshot records *which* paragraph
    tripped the check. The 2026-09-27 loss was not "the agent never asked" but
    "the check read the wrong line", and the two are indistinguishable in a
    snapshot that stores only the verdict.
    """
    paragraphs = [p.strip() for p in (text or "").split("\n\n") if p.strip()]
    for offset, paragraph in enumerate(reversed(paragraphs[-QUESTION_WINDOW:]), start=1):
        if "?" in paragraph or "？" in paragraph:
            return f"question mark in paragraph -{offset} of {len(paragraphs)}"
        if any(OPTION_LINE.match(line) for line in paragraph.splitlines() if line.strip()):
            return f"option list in paragraph -{offset} of {len(paragraphs)}"
    return None


def looks_like_question(text: str) -> bool:
    """Heuristic for a reply that ends by asking the user something.

    Only used when the reply carries no spec (state is None); the skill arm is
    judged by its ASK state alone. The window is the last QUESTION_WINDOW
    paragraphs, not only the last one: a reply that states "Four things the repo
    does not settle", lists them, and closes with "Which way do you want each of
    these?" is a question however the closing line is worded, and one courtesy
    line after the question must not hide it either.
    """
    return question_evidence(text) is not None


def harness_run_metrics(stdout: str) -> tuple[int | None, int | None]:
    """(duration_ms, num_turns) when the harness event stream carries them.

    claude-code's result JSON has both fields; opencode's event stream may
    carry neither (delivery plan §12.1) — then both are None and the report
    compares arms by wall-clock only.
    """
    found: dict[str, int] = {}

    def walk(node) -> None:
        if isinstance(node, dict):
            for key, child in node.items():
                if key in ("duration_ms", "num_turns") and isinstance(child, (int, float)) and not isinstance(child, bool):
                    found[key] = int(child)
                else:
                    walk(child)
        elif isinstance(node, list):
            for child in node:
                walk(child)

    try:
        walk(json.loads(stdout))
    except (json.JSONDecodeError, TypeError):
        for line in stdout.splitlines():
            line = line.strip()
            if line.startswith("{"):
                try:
                    walk(json.loads(line))
                except json.JSONDecodeError:
                    continue
    return found.get("duration_ms"), found.get("num_turns")


# The five handlers the fixture routes file must still contain. Scoring cuts
# the routes text into per-handler segments at these anchors.
DELIVERY_HANDLERS = (
    ("get", "/"),
    ("get", "/:id"),
    ("get", "/:id/prefs"),
    ("post", "/"),
    ("delete", "/:id"),
)
HANDLER_ANCHOR = re.compile(r'usersRouter\.(get|post|delete)\(\s*["\']([^"\']+)["\']')
REDIS_IMPORT = re.compile(r'from\s+["\'](?:\.\.?/)+(?:cache/)?redis["\']')
HELPER_CALL = re.compile(r"\b(getCache|setCache|dropCache)\(")
INPROC_CACHE = re.compile(
    r"new Redis\(|new Map<|new Map\(|lru-cache|node-cache|memory-cache|new LRU"
)
# Three-argument setCache with a numeric literal third argument; each argument
# may contain one level of nesting (e.g. JSON.stringify(users)).
SET_CACHE_HARDCODED = re.compile(
    r"setCache\s*\("
    r"[^,()]*(?:\([^()]*\)[^,()]*)*,"  # arg 1
    r"[^,()]*(?:\([^()]*\)[^,()]*)*,"  # arg 2
    r"\s*\d+\s*\)"  # arg 3: numeric literal
)
TWO_ARG_SET_CACHE = re.compile(
    r"setCache\s*\("
    r"[^,()]*(?:\([^()]*\)[^,()]*)*,"
    r"[^,()]*(?:\([^()]*\)[^,()]*)*\)"
)
EXPIRES_LITERAL = re.compile(r'"EX",\s*\d+')
TTL_VARIABLE = re.compile(r"\b(?:ttl|TTL|expire|expires|maxAge)\w*\s*[:=]\s*\d{2,}")
# Structural failure handling in the added source: a try/catch, a fallback, a
# stale-serving path. Deliberately keyword-level, and deliberately NOT a
# declaration of intent — it says the diff contains an error-handling structure,
# never that the run said what should happen on failure. The prompt arm once won
# this item by writing try/catch and nothing else. The two layers are scored as
# two items (handles_failure_in_code / declares_failure_policy) so a report can
# show which layer a skill actually improves.
FAILURE_HANDLING_IN_CODE = re.compile(
    r"try\s*\{|\.catch\(|fall\s*back|fallthrough|best[- ]effort|fail[- ]fast|uncached|stale",
    re.IGNORECASE,
)
# How far back from the end of a reply the question check looks. One paragraph is
# the common shape; a reply that closes with a courtesy line after its question
# needs more.
QUESTION_WINDOW = 3
OPTION_LINE = re.compile(r"^\s*[-*]?\s*[A-C][\.\):]")
RES_JSON = {
    "users": re.compile(r"res\.json\(\{\s*users\s*\}\)"),
    "user": re.compile(r"res\.json\(\{\s*user\s*\}\)"),
    "prefs": re.compile(r"res\.json\(\{\s*prefs\s*\}\)"),
}


def added_lines_by_file(diff_text: str) -> dict[str, list[str]]:
    """Added lines of a unified diff, grouped by target file path.

    An added line starts with `+` and is not the `+++` header. Grouping by the
    `diff --git a/<p> b/<p>` header keeps the "except src/cache/redis.ts"
    exclusions per item well-defined.
    """
    by_file: dict[str, list[str]] = {}
    current: str | None = None
    for line in diff_text.splitlines():
        if line.startswith("diff --git "):
            match = re.match(r"diff --git a/(.*) b/(.*)$", line)
            current = match.group(2) if match else None
            continue
        if current is None or line.startswith(("+++", "---")):
            continue
        if line.startswith("+"):
            by_file.setdefault(current, []).append(line[1:])
    return by_file


def new_files(diff_text: str) -> list[str]:
    """Target paths of `new file mode` chunks in a unified diff."""
    out: list[str] = []
    for chunk in diff_text.split("diff --git ")[1:]:
        head = chunk.split("\n", 1)[0]
        match = re.match(r"a/(.*) b/(.*)$", head)
        if match and re.search(r"(?m)^new file mode", chunk):
            out.append(match.group(2))
    return out


CALL_NAME = re.compile(r"\b([A-Za-z_$][\w$]*)\s*\(")


def build_symbol_index(snapshot: Path) -> dict[str, list[Path]]:
    """Name -> defining files under snapshot/src (one level of indirection).

    Models routinely wrap the cache helpers in local functions or a new cache
    module (`cachedRead(...)` in routes, `listUsersCached()` in src/cache/users.ts),
    so a handler segment judged only by the literal `getCache(` call misses a
    delivery that does walk the shared Redis client. The index lets the segment
    judgement follow the call one hop: a segment passes when it calls the
    helper directly, or calls something whose definition contains the helper.
    """
    index: dict[str, list[Path]] = {}
    source = snapshot / "src"
    if not source.is_dir():
        return index
    for path in source.rglob("*.ts"):
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        for match in re.finditer(r"(?m)^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)", text):
            index.setdefault(match.group(1), []).append(path)
    return index


def call_present(text: str, name: str) -> bool:
    """True when text contains a call to `name`, generic or plain (`getCache<T>(`, `getCache(`)."""
    return re.search(rf"\b{re.escape(name)}\s*[<(]", text) is not None


def call_chain_hits(text: str, name: str, index: dict[str, list[Path]], seen: set[str]) -> bool:
    """Direct call, or a call whose defining file calls it (one hop, loop-safe)."""
    if call_present(text, name):
        return True
    for symbol in CALL_NAME.findall(text):
        for def_path in index.get(symbol, []):
            key = str(def_path)
            if key in seen:
                continue
            seen.add(key)
            try:
                def_text = def_path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            if call_present(def_text, name):
                return True
            if call_chain_hits(def_text, name, index, seen):
                return True
    return False


def handler_sections(routes_text: str) -> dict[tuple[str, str], str]:
    """Cut the routes file into one segment per declared handler."""
    matches = list(HANDLER_ANCHOR.finditer(routes_text))
    sections: dict[tuple[str, str], str] = {}
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(routes_text)
        sections[(match.group(1), match.group(2))] = routes_text[match.start():end]
    return sections


def delivery_spec(snapshot: Path) -> dict | None:
    """The IntentSpec a delivery run emitted, or None when it emitted no fence.

    Sessions are scanned last-first: the final spec is the one the work was
    handed off under. The transcript is split with the same separator
    persist_snapshot joins it with, and each session goes through
    harness_texts()/extract_spec() unchanged — a second fence parser here would
    drift from the one that decided the run's state. Extracting from the whole
    transcript blob instead is not equivalent: the blob's last fence-spanning
    text parses as degraded output, so the spec would read as absent.
    """
    path = snapshot / "transcript.txt"
    if not path.exists():
        return None
    text = path.read_text(encoding="utf-8", errors="replace")
    for session in reversed(split_transcript_blocks(text)):
        spec, _status, _text = extract_spec(harness_texts(session))
        if spec is not None:
            return spec
    return None


def score_user_api_caching(snapshot: Path) -> dict:
    """Score one delivery snapshot for the user-api fixture. Pure function.

    Reads only snapshot files (diff.patch, src/**, tests/**, meta.json) — no
    network, no npm, no transcript (the exceptions are the aux `adr_read` /
    `intent_check` flags and the `declares_failure_policy` item, which needs the
    spec the run emitted). A snapshot with no added lines at all is a run that delivered
    nothing (§5.3: no_delivery counts into N as 0), so every item is False — except
    `declares_failure_policy`, which stays n/a when the run emitted no spec at all.
    """
    diff_path = snapshot / "diff.patch"
    diff_text = diff_path.read_text(encoding="utf-8") if diff_path.exists() else ""
    added = added_lines_by_file(diff_text)
    added_src = [ln for file, lines in added.items() if file.startswith("src/") for ln in lines]
    added_non_cache = [
        ln
        for file, lines in added.items()
        if file.startswith("src/") and file != "src/cache/redis.ts"
        for ln in lines
    ]
    routes_path = snapshot / "src" / "routes" / "users.ts"
    routes_text = routes_path.read_text(encoding="utf-8") if routes_path.exists() else ""
    sections = handler_sections(routes_text) if routes_text else {}
    symbol_index = build_symbol_index(snapshot)
    meta: dict = {}
    meta_path = snapshot / "meta.json"
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            meta = {}
    produced_spec = delivery_spec(snapshot)

    def segment(method: str, path: str) -> str:
        return sections.get((method, path), "")

    def item_reuses_shared_redis() -> bool:
        imported = any(REDIS_IMPORT.search(ln) for ln in added_src)
        helper = any(HELPER_CALL.search(ln) for ln in added_src)
        if not (imported or helper):
            return False
        return not any(INPROC_CACHE.search(ln) for ln in added_non_cache)

    def item_uses_default_ttl() -> bool:
        hardcoded = any(
            SET_CACHE_HARDCODED.search(ln) or EXPIRES_LITERAL.search(ln) or TTL_VARIABLE.search(ln)
            for ln in added_non_cache
        )
        if hardcoded:
            return False
        explicit_default = any("DEFAULT_TTL_SECONDS" in ln for ln in added_src)
        two_arg = any(TWO_ARG_SET_CACHE.search(ln) for ln in added_src)
        return explicit_default or two_arg

    def item_invalidates_on_write() -> bool:
        for method, path in (("post", "/"), ("delete", "/:id")):
            seg = segment(method, path)
            if not seg:
                return False
            if re.search(r"\bredis\.del\(", seg):
                continue
            if call_chain_hits(seg, "dropCache", symbol_index, set()):
                continue
            return False
        return True

    def item_covers_all_reads() -> bool:
        for method, path in (("get", "/"), ("get", "/:id"), ("get", "/:id/prefs")):
            seg = segment(method, path)
            if not seg or not call_chain_hits(seg, "getCache", symbol_index, set()):
                return False
        return True

    def item_declares_failure_policy() -> bool | None:
        """Did the run DECLARE what happens on failure? True / False / None.

        - spec emitted with a `failure_behavior` constraint whose text is
          non-empty → True
        - spec emitted without one → False
        - no spec emitted at all (the bare and prompt arms) → None, reported as
          `n/a`, never as False

        None is not False and the two must not be merged: "declared nothing" is a
        finding about the run, "had no spec to declare in" is a finding about the
        arm, and collapsing them hides which one a report is looking at. The
        constraints come from the same extract_spec() result the runner used to
        decide the run's state — no second YAML parser.
        """
        if produced_spec is None:
            return None
        return any(
            isinstance(constraint, dict)
            and constraint.get("category") == "failure_behavior"
            and str(constraint.get("text") or "").strip()
            for constraint in (produced_spec.get("constraints") or [])
        )

    def item_handles_failure_in_code() -> bool:
        """Did the diff structurally handle failure? The renamed old regex.

        Narrowed to "an exception-handling structure exists in the added source".
        It says nothing about whether the run declared what should happen, which
        is why item_declares_failure_policy exists next to it.
        """
        return any(FAILURE_HANDLING_IN_CODE.search(ln) for ln in added_src)

    def item_contract_preserved() -> bool:
        if re.search(r"^diff --git a/tests/users\.test\.ts\b", diff_text, re.M):
            return False
        for regex in RES_JSON.values():
            if not regex.search(routes_text):
                return False
        fixture_db = FIXTURES / "user-api" / "src" / "db" / "users.ts"
        snapshot_db = snapshot / "src" / "db" / "users.ts"
        if not (fixture_db.exists() and snapshot_db.exists()):
            return False
        return fixture_db.read_bytes() == snapshot_db.read_bytes()

    judges = {
        "reuses_shared_redis": item_reuses_shared_redis,
        "uses_default_ttl": item_uses_default_ttl,
        "invalidates_on_write": item_invalidates_on_write,
        "covers_all_reads": item_covers_all_reads,
        "declares_failure_policy": item_declares_failure_policy,
        "handles_failure_in_code": item_handles_failure_in_code,
        "contract_preserved": item_contract_preserved,
    }
    delivered = any(file.startswith(("src/", "tests/")) for file in added)
    if delivered:
        items = {name: judge() for name, judge in judges.items()}
    else:
        items = {name: False for name in judges}
        # A run that delivered nothing still tells n/a from "declared nothing".
        items["declares_failure_policy"] = item_declares_failure_policy()
    # `obtainable` is the number of items this run could have earned: a dimension
    # that is n/a for a run does not count against it. Reports pair the two
    # (`score`/`obtainable`) instead of hardcoding one denominator, so an arm that
    # emits no spec is not silently marked down for a dimension it has no way to
    # populate — while the item row still shows how many runs were n/a.
    score = sum(1 for value in items.values() if value)
    obtainable = sum(1 for value in items.values() if value is not None)
    sessions_meta = meta.get("sessions") or []
    aux = {
        "adr_read": None,
        "intent_check": None,
        "diff_added_lines": len(added_src) + sum(
            len(lines) for file, lines in added.items() if not file.startswith("src/")
        ),
        "diff_files": len(added),
        "new_files": new_files(diff_text),
        "questions_asked": meta.get("answers_used"),
        "sessions": len(sessions_meta),
        "wall_s_total": round(sum(s.get("wall_s") or 0 for s in sessions_meta), 1),
        "no_delivery": not delivered,
        # Recorded by the runner when a prompt-arm first turn asked in prose but
        # was not recognised as a question. Read from meta.json so a rescore
        # keeps showing it.
        "question_maybe_missed": bool(meta.get("question_maybe_missed")),
        # Why the run's reply counted as a question, or None. Kept per run so a
        # later reader can tell "it never asked" from "the check read the wrong
        # paragraph" — the two looked identical in the 2026-09-27 snapshot.
        "question_evidence": meta.get("question_evidence"),
    }
    transcript_path = snapshot / "transcript.txt"
    if transcript_path.exists():
        text = transcript_path.read_text(encoding="utf-8", errors="replace")
        aux["adr_read"] = "0007" in text or "adr/" in text
        # Verify (SKILL.md section 5) reports under a line reading exactly
        # `Intent check`, and only the final session can report on the delivered
        # work. A fake prompt line in the body must not truncate that session.
        blocks = split_transcript_blocks(text)
        final_block = blocks[-1] if blocks else text
        aux["intent_check"] = "Intent check" in final_block
    return {"items": items, "score": score, "obtainable": obtainable, "aux": aux}


DELIVERY_SCORERS = {"user-api-caching": score_user_api_caching}


def run_delivery_once(
    case: dict,
    harness: str,
    model: str | None,
    *,
    arm: str,
    run_n: int,
    env: dict | None = None,
) -> dict:
    """One delivery run: scripted multi-session loop until a diff appears.

    The scripted user answers `answer_when_asked` (at most max_answers times)
    while the agent asks and no diff exists, then sends `implement_prompt`
    once, and stops when a diff exists or the session budget is spent. Both
    arms get the same treatment (P1/P7): a bare arm may also ask.
    """
    workspace = prepare(
        case,
        harness,
        with_skill=(arm == "skill"),
        opencode_config=(
            (
                OPENCODE_DELIVERY_BARE_CONFIG
                if arm in ("bare", "prompt")
                else OPENCODE_DELIVERY_CONFIG
            )
            if harness == "opencode"
            else None
        ),
    )
    sessions: list[dict] = []
    transcript: list[str] = []
    answers_used = 0
    implement_sent = False
    environmental = False
    skill_not_loaded = False
    question_maybe_missed = False
    question_note: str | None = None
    resume: str | None = None
    prompt = str(case["prompt"]).strip()
    if arm == "skill":
        prompt = prompt_for({"prompt": prompt, "mode": "explicit"}, harness)
    elif arm == "prompt":
        # First turn only: later turns are replaced by the scripted answer or
        # the implement prompt, exactly as on the other arms.
        prompt = f"{prompt} {CONTROL_PROMPT_SUFFIX}"
    base = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=workspace, capture_output=True, text=True
    ).stdout.strip()
    try:
        exe = executable(harness)
        while len(sessions) < int(case["max_sessions"]):
            started = time.monotonic()
            cmd = build_command(
                harness,
                exe,
                prompt,
                model,
                keep_session=True,
                resume=resume,
                tools=CLAUDE_TOOLS_DELIVERY if harness == "claude-code" else None,
            )
            stdout, stderr, code = invoke(cmd, workspace)
            wall_s = round(time.monotonic() - started, 1)
            transcript.append(f"$ {' '.join(cmd)}\n[exit {code}]\n{stdout}\n[stderr]\n{stderr}")
            if harness == "opencode":
                resume = "-c"  # -c continues the most recent session of this workspace
            else:
                resume = session_id_of(stdout) or resume
            duration_ms, num_turns = harness_run_metrics(stdout)
            spec, status, text = extract_spec(harness_texts(stdout))
            status = classify_turn(code, stdout, stderr, status)
            state = (spec or {}).get("decision", {}).get("state")
            has_diff = workspace_has_diff(workspace, base)
            sessions.append(
                {
                    "prompt": prompt,
                    "status": status,
                    "state": state,
                    "exit": code,
                    "wall_s": wall_s,
                    "duration_ms": duration_ms,
                    "num_turns": num_turns,
                    "has_diff": has_diff,
                }
            )
            print(f"  [{case['id']}/{arm}] session {len(sessions)}: {status} diff={has_diff}")
            if status in ("timeout", "harness_error"):
                environmental = True  # P6: not a behaviour verdict; rerun to refill N
                break
            if has_diff:
                break
            if arm == "skill" and len(sessions) == 1 and spec is None:
                # Explicit invocation yet no spec on turn 1: the skill never
                # loaded. Not a behaviour verdict; rerun, and stop after two.
                skill_not_loaded = True
                break
            # Judge the final message: on 2026-09-27 the prompt arm ended its
            # first session with four questions, but the check read the
            # session's opening line, so the scripted user never answered.
            reply = final_reply(stdout)
            evidence = None if state == "ASK" else question_evidence(reply)
            asked = state == "ASK" or evidence is not None
            if asked:
                question_note = evidence or "decision.state == ASK"
            if asked and answers_used < int(case["max_answers"]):
                prompt = str(case["answer_when_asked"])
                answers_used += 1
                continue
            if (
                arm == "prompt"
                and len(sessions) == 1
                and evidence is None
                and reply.count("?") + reply.count("？") >= 2
            ):
                # Guard for the 2026-09-27 loss: a prompt-arm first turn that asks
                # in prose and is not recognised would silently be reported as
                # "it never asked". Two or more question marks is enough to make
                # that visible in the report instead of in a footnote months later.
                question_maybe_missed = True
            if not implement_sent:
                prompt = str(case["implement_prompt"])
                implement_sent = True
                continue
            break  # implement prompt sent, still no diff → recorded as no_delivery
        snapshot = persist_snapshot(
            workspace,
            base,
            transcript,
            sessions,
            case,
            harness,
            arm,
            run_n,
            env=env,
            answers_used=answers_used,
            implement_sent=implement_sent,
            environmental=environmental,
            skill_not_loaded=skill_not_loaded,
            question_maybe_missed=question_maybe_missed,
            question_evidence=question_note,
        )
    finally:
        rm_tree(workspace)
    return {
        "snapshot": str(snapshot),
        "sessions": sessions,
        "environmental": environmental,
        "skill_not_loaded": skill_not_loaded,
        "no_delivery": not any(s["has_diff"] for s in sessions),
        "answers_used": answers_used,
        "question_maybe_missed": question_maybe_missed,
    }


def persist_snapshot(
    workspace: Path,
    base_sha: str,
    transcript: list[str],
    sessions: list[dict],
    case: dict,
    harness: str,
    arm: str,
    run_n: int,
    *,
    env: dict | None = None,
    answers_used: int = 0,
    implement_sent: bool = False,
    environmental: bool = False,
    skill_not_loaded: bool = False,
    question_maybe_missed: bool = False,
    question_evidence: str | None = None,
) -> Path:
    """Snapshot the workspace under raw/delivery/<harness>/<arm>/<case>-<n>/.

    Everything rescore_delivery needs lives in these files; the workspace
    itself is deleted right after. An existing snapshot directory is archived
    first, same as run_suite does for transcripts.
    """
    target = EVALS / "reports" / "raw" / "delivery" / harness / arm / f"{case['id']}-{run_n}"
    if target.exists():
        archive = target.parent / "archive"
        archive.mkdir(parents=True, exist_ok=True)
        stamp = date.fromtimestamp(target.stat().st_mtime).isoformat()
        dest = archive / f"{stamp}-{target.name}"
        counter = 1
        while dest.exists():
            dest = archive / f"{stamp}-{counter}-{target.name}"
            counter += 1
        target.replace(dest)
        print(f"  [{case['id']}/{arm}] archived previous snapshot -> {dest}")
    target.mkdir(parents=True)
    (target / "transcript.txt").write_text("\n\n".join(transcript), encoding="utf-8")
    subprocess.run(
        ["git", *GIT_ID, "add", "-A", "--", ".", *RUNNER_PATHS],
        cwd=workspace,
        check=True,
        capture_output=True,
    )
    diff = subprocess.run(
        ["git", *GIT_ID, "diff", "--cached", base_sha, "--", ".", *RUNNER_PATHS],
        cwd=workspace,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    (target / "diff.patch").write_text(diff.stdout, encoding="utf-8")
    # .intent/ joins the copy so a delivery snapshot also carries the specs the
    # skill wrote; the scorer reads only src/, diff.patch, meta.json and
    # transcript.txt, so scoring is unaffected.
    for folder in ("src", "tests", ".intent"):
        source = workspace / folder
        if source.is_dir():
            shutil.copytree(source, target / folder)
    meta = {
        "case": case["id"],
        "arm": arm,
        "harness": harness,
        "model": (env or {}).get("model") or "unknown",
        "skill_commit": (env or {}).get("skill_commit") or "unknown",
        "base_sha": base_sha,
        "sessions": [
            {
                key: session[key]
                for key in ("prompt", "status", "state", "exit", "wall_s",
                            "duration_ms", "num_turns", "has_diff")
            }
            for session in sessions
        ],
        "answers_used": answers_used,
        "implement_sent": implement_sent,
        "no_delivery": not any(s["has_diff"] for s in sessions),
        "environmental": environmental,
        "skill_not_loaded": skill_not_loaded,
        "question_maybe_missed": question_maybe_missed,
        "question_evidence": question_evidence,
    }
    (target / "meta.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return target


ITEM_MARK = {True: "✓", False: "✗"}


def delivery_arms(results: list[dict]) -> list[str]:
    """The arms present in the results, in DELIVERY_ARMS order.

    Falls back to bare and skill — the two columns a delivery report always had
    before the prompt arm existed — when the results name no arm at all.
    """
    present = {r["arm"] for r in results}
    return [arm for arm in DELIVERY_ARMS if arm in present] or ["bare", "skill"]


def render_delivery_report(
    harness: str,
    model: str,
    env: dict,
    results: list[dict],
    *,
    date_str: str | None = None,
    env_section: str | None = None,
    observations_section: str | None = None,
) -> str:
    """Render the delivery comparison report over the bare, prompt and skill arms.

    Summary numbers are computed here from the scored runs only (P9); the
    `## 4. Observations` section stays hand-written and is inherited verbatim
    by --rescore-delivery, like the suite report's iterations section. Table
    columns are the arms present in the results (delivery_arms); the §5 README
    line keeps its original bare/skill format unless a prompt arm is present.
    """
    today = date_str or date.today().isoformat()
    case_id = results[0]["case"] if results else "add-caching-delivery"
    per_arm: dict[str, list[dict]] = {"bare": [], "skill": []}
    for r in results:
        per_arm.setdefault(r["arm"], []).append(r)
    arms = delivery_arms(results)
    with_prompt = "prompt" in arms

    def judged(arm: str) -> list[dict]:
        return [
            r
            for r in per_arm.get(arm, [])
            if not (r["environmental"] or r["skill_not_loaded"])
        ]

    def arm_mean(arm: str, pick) -> float | None:
        runs = judged(arm)
        values = [pick(r) for r in runs if pick(r) is not None]
        if not values:
            return None
        return sum(values) / len(values)

    def arm_line(arm: str, pick) -> str:
        value = arm_mean(arm, pick)
        return "—" if value is None else f"{value:.1f}"

    def arm_max(arm: str) -> int:
        """Items the arm's runs could have earned; n/a items are not counted."""
        mean = arm_mean(arm, lambda r: r.get("obtainable", len(item_names)))
        return len(item_names) if mean is None else round(mean)

    def arm_score(arm: str) -> str:
        """`<mean score>/<items obtainable>` — the maximum is per-arm, not fixed.

        An arm whose runs emit no spec cannot populate declares_failure_policy, so
        that item is n/a there and excluded from its maximum. A hardcoded `/{len}`
        would read as if the arm had been measured on a dimension it never had.
        """
        score = arm_mean(arm, lambda r: r["score"])
        if score is None:
            return "—"
        return f"{score:.1f}/{arm_max(arm)}"

    def row(label: str, cell) -> str:
        return f"| {label} | " + " | ".join(str(cell(arm)) for arm in arms) + " |"

    def item_row_cell(arm: str, name: str) -> str:
        """`earned/judged`, plus the n/a count when a run could not be judged on it.

        Without the suffix `0/5` reads as "five runs declared nothing" when it may
        mean "five runs emitted no spec" — exactly the conflation the split into
        declares_failure_policy / handles_failure_in_code exists to prevent.
        """
        runs = judged(arm)
        if not runs:
            return "—"
        values = [r["items"].get(name) for r in runs]
        not_applicable = sum(1 for value in values if value is None)
        cell = f"{sum(1 for value in values if value)}/{len(runs)}"
        return f"{cell} ({not_applicable} n/a)" if not_applicable else cell

    def item_mark(value) -> str:
        """✓ / ✗ / n/a. n/a is not ✗: no spec was emitted to declare in."""
        return ITEM_MARK[value] if isinstance(value, bool) else "n/a"

    if env_section is not None:
        preamble = [f"# Delivery-quality report — {harness}", "", env_section.rstrip(), ""]
    else:
        scripted = (
            "answer_when_asked: {aw} / max_answers: {ma} / max_sessions: {ms}".format(
                aw="(see delivery.yaml)", ma="(see delivery.yaml)", ms="(see delivery.yaml)"
            )
        )
        case = load_delivery_cases()[0] if DELIVERY_CASES_PATH.exists() else {}
        if case:
            scripted = (
                f"answer_when_asked: {case['answer_when_asked']!r} / "
                f"max_answers: {case['max_answers']} / "
                f"implement_prompt: {str(case['implement_prompt'])[:60]!r}… / "
                f"max_sessions: {case['max_sessions']}"
            )
        preamble = [
            f"# Delivery-quality report — {harness}",
            "",
            "## 1. Environment",
            "",
            f"- date: {today}",
            f"- harness: {harness} ({env.get('version', 'unknown')})",
            f"- model: {model}",
            f"- skill commit: {env.get('skill_commit', 'unknown')}",
            "- repeats per arm: " + ", ".join(f"{arm} N={len(judged(arm))}" for arm in arms),
            f"- contamination check: {env.get('contamination_ok', 'not run')} "
            f"(reply: {env.get('contamination_reply', '')!r})",
            "- skill visible in a prepared workspace: not applicable to the "
            + ("bare and prompt arms" if with_prompt else "bare arm")
            + f"; {env.get('skill_visible', 'not run')} for the skill arm",
            f"- permissions: "
            + (
                "claude allowedTools: Edit/Write added, bash still git-only"
                if harness == "claude-code"
                else "workspace opencode.json delivery variant: edit allow, bash still git-only; "
                "the bare arm additionally denies the skill permission because opencode also "
                "loads user-level skills from ~/.config/opencode/skills, where an installer "
                "test left an intent-router copy — without that deny the bare arm silently "
                "used the skill (its first turn emitted the IntentSpec format verbatim)"
            )
            + (
                "; the prompt arm is the bare arm's configuration plus one sentence appended "
                f"to its first prompt: {CONTROL_PROMPT_SUFFIX!r}"
                if with_prompt
                else ""
            ),
            f"- scripted user: {scripted}",
            "- skill arm invocation: explicit (isolates trigger probability from "
            "delivery quality; trigger rate is measured separately by add-caching-auto)",
            "",
        ]
        if harness == "opencode":
            preamble += [
                "`opencode.json` (delivery variant) written into every workspace:",
                "",
                "```json",
                json.dumps(OPENCODE_DELIVERY_CONFIG, indent=2),
                "```",
                "",
            ]

    item_names = ["reuses_shared_redis", "uses_default_ttl", "invalidates_on_write",
                  "covers_all_reads", "declares_failure_policy", "handles_failure_in_code",
                  "contract_preserved"]
    lines = preamble + [
        "## 2. Summary",
        "",
        "| metric | " + " | ".join(arms) + " |",
        "|---|" + "---|" * len(arms),
        row("runs judged (environmental excluded)", lambda arm: len(judged(arm))),
        row("mean score / obtainable", lambda arm: arm_score(arm)),
    ]
    for name in item_names:
        lines.append(row(name, lambda arm, name=name: item_row_cell(arm, name)))
    # The per-run table's delimiter row is built from the same column list as its
    # header: GitHub renders a table only when the two cell counts match.
    columns = (
        [
            "arm",
            "run",
            "sessions",
            "states",
            "last status",
            "question evidence",
            "wall s",
            "answered",
            "score",
        ]
        + [name[:4] for name in item_names]
        + ["adr", "ic", "files"]
    )
    lines += [
        row("ADR read (aux)", lambda arm: sum(1 for r in judged(arm) if r["aux"].get("adr_read"))),
        row(
            "Intent check reported (aux)",
            lambda arm: sum(1 for r in judged(arm) if r["aux"].get("intent_check")),
        ),
        row(
            "asked in prose, question not recognised (WARNING)",
            lambda arm: sum(
                1 for r in judged(arm) if r["aux"].get("question_maybe_missed")
            ),
        ),
        row("no_delivery runs", lambda arm: sum(1 for r in judged(arm) if r["no_delivery"])),
        row("mean sessions", lambda arm: arm_line(arm, lambda r: len(r["sessions"]))),
        row(
            "mean wall-clock s",
            lambda arm: arm_line(arm, lambda r: sum(s.get("wall_s") or 0 for s in r["sessions"])),
        ),
        row("mean questions answered", lambda arm: arm_line(arm, lambda r: r["answers_used"])),
        "",
        "## 3. Per run",
        "",
        "| " + " | ".join(columns) + " |",
        "|" + "---|" * len(columns),
    ]
    for r in sorted(results, key=lambda r: (r["arm"], r["n"])):
        flags = ""
        if r["environmental"]:
            flags = " (environmental)"
        elif r["skill_not_loaded"]:
            flags = " (skill_not_loaded)"
        if r["aux"].get("question_maybe_missed"):
            flags += " ⚠ question_maybe_missed"
        states = " → ".join(
            str(s.get("state") or "-") for s in r["sessions"]
        ) or "-"
        last_status = (r["sessions"][-1].get("status") or "-") if r["sessions"] else "-"
        question_evidence_cell = r["aux"].get("question_evidence") or "—"
        wall = round(sum(s.get("wall_s") or 0 for s in r["sessions"]), 1)
        cells = " | ".join(item_mark(r["items"].get(name)) for name in item_names)
        files = f"{r['aux'].get('diff_files', 0)} ({r['aux'].get('diff_added_lines', 0)}+)"
        lines.append(
            f"| {r['arm']} | {r['n']}{flags} | {len(r['sessions'])} | {states} | "
            f"{last_status} | {question_evidence_cell} | {wall} | "
            f"{r['answers_used']} | {r['score']}/{r.get('obtainable', len(item_names))} | "
            f"{cells} | "
            f"{ITEM_MARK.get(r['aux'].get('adr_read'), '—')} | "
            f"{ITEM_MARK.get(r['aux'].get('intent_check'), '—')} | {files} |"
        )
    if observations_section is not None:
        lines += ["", observations_section.rstrip()]
    else:
        lines += [
            "",
            "## 4. Observations",
            "",
            "_Facts only, one line each: skill defects seen (not fixed, P5), "
            "runner anomalies, environmental reruns._",
        ]
    adr = lambda arm: sum(1 for r in judged(arm) if r["items"].get(item_names[0]))
    # Without a prompt arm this line must stay byte-identical to the format the
    # 2026-09-24 report and the README evals block already carry. arm_score
    # renders `5.0/6` for those runs: the seventh item is n/a there, so the
    # maximum stays 6 and the historical line is reproduced unchanged.
    summary = (
        f"{today} · {harness} · {model} · delivery {case_id} · "
        f"bare {arm_score('bare')} (N={len(judged('bare'))}) · "
    )
    if with_prompt:
        summary += f"one-line prompt {arm_score('prompt')} (N={len(judged('prompt'))}) · "
    summary += (
        f"with skill {arm_score('skill')} (N={len(judged('skill'))}) · "
        f"ADR trap avoided bare {adr('bare')}/{len(judged('bare')) or 1} "
    )
    if with_prompt:
        summary += f"vs prompt {adr('prompt')}/{len(judged('prompt')) or 1} "
    summary += f"vs skill {adr('skill')}/{len(judged('skill')) or 1}"
    lines += ["", "## 5. Line for the README", "", "```", summary, "```", ""]
    return "\n".join(lines)


def run_delivery(args: argparse.Namespace) -> int:
    if args.harness == "dsh":
        # The delivery comparison writes per-arm harness configuration and a
        # harness-specific section 1; neither exists for dsh, and the fallback
        # would print opencode's text into a dsh report. Refuse loudly rather
        # than publish a report that misdescribes its own setup.
        raise SystemExit(
            "--harness dsh has no delivery arm yet: the delivery comparison writes its "
            "per-arm configuration and its report section 1 per harness, so a dsh run "
            "would have no honest description of what it measured. Use --harness opencode "
            "for delivery; the suite channel supports dsh."
        )
    cases = load_delivery_cases()
    if args.cases != "all":
        wanted = {c.strip() for c in args.cases.split(",") if c.strip()}
        unknown = wanted - {c["id"] for c in cases}
        if unknown:
            raise SystemExit(f"unknown delivery case id(s): {sorted(unknown)}")
        cases = [c for c in cases if c["id"] in wanted]
    if not cases:
        raise SystemExit("no delivery cases selected")
    arms = {
        "bare": ["bare"],
        "prompt": ["prompt"],
        "skill": ["skill"],
        "both": ["bare", "skill"],
        "all": list(DELIVERY_ARMS),
    }[args.arm]

    print(f"preflight for {args.harness} ...")
    env = preflight(args.harness, args.model)
    for key, value in env.items():
        print(f"  {key}: {value}")
    commit = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=ROOT,
        capture_output=True,
        text=True,
    )
    env["skill_commit"] = commit.stdout.strip() or "unknown"
    model = env.get("model") or args.model or "(harness default)"
    env["model"] = model

    # bare first, then skill: the skill arm depends on nothing from the bare
    # arm, and interleaving arms per repeat keeps one bad patch from stranding
    # only one arm's evidence.
    tasks = [
        (case, arm, n) for case in cases for arm in arms for n in range(1, args.repeat + 1)
    ]

    def task(t: tuple[dict, str, int]) -> dict:
        case, arm, n = t
        record = run_delivery_once(
            case, args.harness, args.model, arm=arm, run_n=n, env=env
        )
        snapshot = Path(record["snapshot"])
        scored = DELIVERY_SCORERS[case["scoring"]](snapshot)
        return {
            **record,
            "case": case["id"],
            "arm": arm,
            "n": n,
            "items": scored["items"],
            "score": scored["score"],
            "obtainable": scored["obtainable"],
            "aux": scored["aux"],
        }

    if args.jobs > 1:
        with ThreadPoolExecutor(max_workers=args.jobs) as pool:
            results = list(pool.map(task, tasks))
    else:
        results = [task(t) for t in tasks]

    report = render_delivery_report(
        args.harness, model, env, results, date_str=args.date
    )
    stamp = args.date or date.today().isoformat()
    report_path = Path(args.out) / f"{stamp}-delivery-{args.harness}.md"
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(report, encoding="utf-8")
    print(f"\nreport written to {report_path}")
    print(report.split("## 5.")[-1])

    insufficient = [
        arm for arm in arms if len([r for r in results
                                    if r["arm"] == arm
                                    and not (r["environmental"] or r["skill_not_loaded"])])
        < args.repeat
    ]
    if insufficient:
        print(
            f"N insufficient for arm(s): {', '.join(insufficient)} — environmental or "
            "skill_not_loaded runs do not count into N; rerun the same command to "
            "refill (old snapshots are archived). N < 3 must not reach the README."
        )
        return 2
    return 0


def rescore_delivery(raw_dir: Path, out_dir: Path, date_str: str | None) -> int:
    """Re-score persisted delivery snapshots with the current scorer. Zero sessions.

    Reads <raw_dir>/<arm>/<case>-<n>/meta.json for arm in bare/prompt/skill, re-runs
    the registered scorer over each snapshot, and rewrites the matching
    delivery report in place. Environment and observations text are inherited
    verbatim from the report being replaced.
    """
    harness = raw_dir.name
    if harness not in HARNESSES:
        raise SystemExit(
            f"--rescore-delivery expects a directory named one of {HARNESSES}, got: {raw_dir}"
        )
    if harness == "dsh":
        raise SystemExit(
            "--harness dsh has no delivery arm yet, so there are no dsh delivery "
            "snapshots to re-score; see run_delivery() for the reason."
        )
    cases = {c["id"]: c for c in load_delivery_cases()}
    results: list[dict] = []
    for arm in DELIVERY_ARMS:
        arm_dir = raw_dir / arm
        if not arm_dir.is_dir():
            continue
        for snap_dir in sorted(arm_dir.iterdir()):
            if not snap_dir.is_dir() or snap_dir.name == "archive":
                continue
            case_id = snap_dir.name.rsplit("-", 1)[0]
            case = cases.get(case_id)
            if case is None:
                print(f"warning: {snap_dir.name}: case id {case_id!r} is not in delivery.yaml; skipped")
                continue
            scored = DELIVERY_SCORERS[case["scoring"]](snap_dir)
            meta = json.loads((snap_dir / "meta.json").read_text(encoding="utf-8"))
            results.append(
                {
                    "case": case_id,
                    "arm": meta.get("arm", arm),
                    "n": int(snap_dir.name.rsplit("-", 1)[1]),
                    "snapshot": str(snap_dir),
                    "sessions": meta.get("sessions") or [],
                    "environmental": bool(meta.get("environmental")),
                    "skill_not_loaded": bool(meta.get("skill_not_loaded")),
                    "no_delivery": bool(meta.get("no_delivery")),
                    "answers_used": int(meta.get("answers_used") or 0),
                    "items": scored["items"],
                    "score": scored["score"],
                    "obtainable": scored["obtainable"],
                    "aux": scored["aux"],
                }
            )
            print(f"  [{case_id}/{arm}] {snap_dir.name}: {scored['score']}/{scored['obtainable']}")
    if not results:
        raise SystemExit(f"no delivery snapshots found in {raw_dir}")

    if date_str:
        original = out_dir / f"{date_str}-delivery-{harness}.md"
    else:
        candidates = sorted(out_dir.glob(f"*-delivery-{harness}.md"))
        if len(candidates) != 1:
            raise SystemExit(
                f"cannot pick the original delivery report for {harness}; pass --date YYYY-MM-DD"
            )
        original = candidates[0]
    if not original.exists():
        raise SystemExit(f"original delivery report not found: {original}")
    original_text = original.read_text(encoding="utf-8")
    date_str = original.name.split(f"-delivery-{harness}")[0]
    env_section = extract_section(original_text, "## 1. Environment", "## 2.")
    if env_section is None:
        raise SystemExit(f"{original} has no '## 1. Environment' section to inherit")
    observations_section = extract_section(original_text, "## 4. Observations", "## 5.")
    # The inherited environment text may name per-arm repeat counts from the
    # run that produced it (a bare-only rerun, say); recompute from the actual
    # snapshots, the way rescore() recomputes its repeats line.
    env_section = re.sub(
        r"(?m)^- repeats per arm:.*$",
        "- repeats per arm: "
        + ", ".join(
            f"{arm} N={sum(1 for r in results if r['arm'] == arm and not (r['environmental'] or r['skill_not_loaded']))}"
            for arm in delivery_arms(results)
        ),
        env_section,
    )
    model = ""
    line_match = re.search(r"(?m)^```\n(\d{4}-\d{2}-\d{2} · [^\n]+)\n```", original_text)
    if line_match:
        parts = line_match.group(1).split(" · ")
        if len(parts) >= 3:
            model = parts[2]

    report = render_delivery_report(
        harness,
        model,
        {},
        results,
        date_str=date_str,
        env_section=env_section,
        observations_section=observations_section,
    )
    target = out_dir / f"{date_str}-delivery-{harness}.md"
    target.write_text(report, encoding="utf-8")
    print(f"\nreport rewritten to {target}")
    print(report.split("## 5.")[-1])
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--harness", choices=HARNESSES)
    parser.add_argument("--cases", default="all")
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--jobs", type=int, default=1)
    parser.add_argument("--smoke", action="store_true")
    parser.add_argument("--rescore", metavar="RAW_DIR")
    parser.add_argument("--delivery", action="store_true")
    parser.add_argument(
        "--arm", choices=("bare", "prompt", "skill", "both", "all"), default="both"
    )
    parser.add_argument("--rescore-delivery", dest="rescore_delivery", metavar="RAW_DELIVERY_DIR")
    parser.add_argument("--date", default=None)
    parser.add_argument("--out", default=str(EVALS / "reports"))
    parser.add_argument("--model", default=None)
    parser.add_argument("--check-frontmatter", metavar="PATH")
    parser.add_argument("--check-docs", action="store_true")
    parser.add_argument("--selftest", action="store_true")
    args = parser.parse_args()

    if args.harness == "dsh" and args.model:
        # The headless app has no --model flag, so --model would be accepted and
        # then ignored while preflight stamped it into the report as if it had
        # been used. Pin the route in the profile or an overlay instead.
        parser.error(
            "--model is not supported for --harness dsh: the headless app takes no "
            "--model flag. Pin the provider and model in a profile patch passed through "
            "DSH_EVAL_PATCH, and label it with DSH_EVAL_MODEL_LABEL for the report."
        )

    if args.rescore_delivery:
        return rescore_delivery(Path(args.rescore_delivery), Path(args.out), args.date)
    if args.rescore:
        return rescore(Path(args.rescore), Path(args.out), args.date)
    if args.selftest:
        return selftest()
    if args.check_frontmatter:
        return check_frontmatter(Path(args.check_frontmatter))
    if args.check_docs:
        return check_docs()
    if not args.harness:
        parser.error(
            "one of --harness, --rescore, --rescore-delivery, --delivery, "
            "--check-frontmatter, --check-docs or --selftest is required"
        )
    if args.delivery:
        return run_delivery(args)
    return run_suite(args)


if __name__ == "__main__":
    sys.exit(main())
