/**
 * Model-facing `intent_alignment` tool.
 *
 * The tool shares `decide()` with the human command path. It only exposes
 * read/propose/ack/check; user-only actions (edit, confirm, reject, remove,
 * undo, restart, mode) are intentionally absent from its schema and switch.
 */

import {
  HOST_ERROR_TEXT,
  STATE_VERSION,
  decide,
} from './contract.js'
import {
  authorizeAgent,
  toolErrorText,
  withSessionLock,
} from './commands.js'

export const TOOL_NAME = 'intent_alignment'

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['read', 'propose', 'ack', 'check'],
      description: 'read current state; propose new or patched understanding; ack a user correction; check acceptance criteria.',
    },
    baseRev: {
      type: 'integer',
      description: 'Current rev from read. Required for every action except read.',
    },
    contentRev: {
      type: 'integer',
      description: 'Current contentRev from read. Required for ack and check.',
    },
    changeId: {
      type: 'string',
      description: 'Latest correction changeId from read. Required for ack.',
    },
    impact: {
      type: 'string',
      description: 'For ack: what stops, what stays, and how existing work is affected.',
    },
    items: {
      type: 'array',
      description: 'For propose: item patches keyed by existing id, or new items with kind and text.',
      items: { type: 'object', additionalProperties: true },
    },
    checks: {
      type: 'array',
      description: 'For check: criterion results with evidence.',
      items: { type: 'object', additionalProperties: true },
    },
  },
}

const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['message'],
    properties: {
      message: { type: 'string' },
      meta: {},
    },
  },
  render(_args, value) {
    return [{ type: 'text', text: value.message }]
  },
  presentationMeta(_args, value) {
    return value.meta === undefined ? {} : { intentRouter: value.meta }
  },
}

const GUIDANCE = [
  'For a real deliverable, check checkable facts first, read the current intent, and submit your understanding with propose before acting on an assumption.',
  'When the user states a clear task that will produce a deliverable, in the same normal reply (not a separate background turn), before doing side-effectful work or giving the final deliverable, call intent_alignment with action read and then call propose once. Read-only fact checking may come first; do not wait for the user to fill in a form. Build the first draft with exactly these separate roles: (1) goal = a concise name for the deliverable only, never containing scope words like "只导出...", constraints like "不含手机号" or "不写代码", format requests, or acceptance text; (2) outcome = each positive scope or sub-result the deliverable covers, e.g. "只导出勾选行", never a generic statement like "a plan about exporting"; (3) boundary = one item per explicit constraint, prohibition, or invariant, including prohibited data fields and actions; (4) criterion = each acceptance check inferable from the request, phrased against "the current scope" and never restating the initial selection rule, checked/unchecked rows, or fixed counts such as 2 or 8. Do not name checked/selected rows, phone numbers, code, files, or sample counts in any criterion; use generic wording such as "the current scope", "the current field restrictions", or "the current delivery requirements". Classify by meaning: "export only checked rows" is a positive scope and therefore an outcome, not a boundary. Every prohibition or exclusion—"no phone numbers", "exclude phone numbers", "omit X", "without Y", "do not include Z", "no code", "do not create files"—is always its own boundary item, never an outcome, never inside the goal, and not just mentioned in a criterion. Never absorb a boundary into the goal or an outcome, never put scope inside a boundary, and never pack outcomes, boundaries or criteria into the goal text. Create only items supported by the request or checked facts—never invent details; still record a clear goal if no outcome, boundary, or criterion is known yet. New items contain only kind and text—never your own id; use id only to patch an existing item from read, and patch that item instead of adding a duplicate. Example: goal "给订单页出导出方案"; outcome "只导出勾选行"; two separate boundary items "不含手机号" and "不写代码"; criterion "用样例核对当前导出范围和列是否符合要求". When only the scope changes later, patch just that outcome and keep the criterion phrased against the current scope.',
  'If the task still has ambiguity that would change its direction, ask one key question as before and do not guess or create a goal; once the same turn clarifies enough, draft it then. Do not start a draft for greetings, pure explanations, rounds with no change, or background or teammate messages, and never fill a placeholder goal from small talk or missing attachments.',
  'If read shows a goal already exists (including a user-written goal, an old session or an inherited session), skip first creation; when the task changes, follow the existing proposal rules. The first draft must include an explicit goal item and omit its source field so it is recorded as ai-authored, unlocked and unconfirmed. After propose succeeds, call read again only to verify that it took effect; do not claim it is recorded based on the tool confirmation wording alone. For check, send checks as objects with criterionId (the current criterion item id from read), result ("met", "missed", or "unverified"), and concrete evidence for met or missed; do not invent other field names such as criterion, itemId, or status. On a version conflict, re-read at most once, and retry propose at most once only if that re-read shows no goal and the task is still the same clear one; if a concurrent write has created a goal, stop first creation immediately. If the draft is still not shown after any other failure or after a re-read, do not automatically wake the model or inject a new turn, and do not alter existing data; tell the user plainly that the intent is not yet recorded and that they can enter it manually. If nothing else blocks the work you may continue the task, but do not continue any action that awaits a necessary decision.',
  'When scope, boundaries or assumptions change, propose the difference. When the user corrects intent, read it and acknowledge that correction before proposing a new understanding; state in impact what stops, what stays and how existing work is affected. A user edit to one item changes only that item: treat every other current item as still in force exactly as written. Do not rewrite, tighten, reframe, or reformat any other item—including AI-draft boundaries or criteria—when acknowledging or applying the user\'s edit. If you think another item should change, leave it untouched, do not call propose on it, and mention the suggestion in your reply for the user to decide. Other work may still follow the old requirement, so verify through the existing collaboration channel instead of claiming it stopped. Before delivering, check each criterion with evidence.',
  'Questioning modes: deep — check existing conventions, then ask one next impactful user-owned question at a time (scope, acceptance example) and challenge contradictions; balance — keep existing formats, ask only the key user-owned question with a recommendation, and never ask about file libraries or function names; low — follow conventions for reversible details and mark assumptions as AI tentative, but still confirm before a scope or data-disclosure change or an irreversible act, never defaulting to full data or permission.',
  'In every mode, do not repeat confirmed answers, act when enough is known, and pause only the affected action while a key question is unanswered. Confirming or editing items in the Intent-Router pane is not host tool approval and does not answer an existing question card. A mode change never changes confirmed needs, grants permission, restarts work or wakes an idle session.',
  'Skip intent_alignment for greetings, explanations, and rounds with no change. Never present a guess or an AI check as a user decision, and never use it to confirm, reject, edit, remove, undo, restart, or switch modes.',
].join(' ')

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function assertOnly(value, allowed, required) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(HOST_ERROR_TEXT.input)
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) throw new Error(HOST_ERROR_TEXT.input)
  }
}

function normalizeToolArgs(args) {
  if (!isPlainObject(args)) throw new Error(HOST_ERROR_TEXT.input)
  const action = args.action
  if (action === 'read') {
    assertOnly(args, ['action'], ['action'])
    return args
  }
  if (action === 'propose') {
    assertOnly(args, ['action', 'baseRev', 'items'], ['action', 'baseRev', 'items'])
    if (!Array.isArray(args.items)) throw new Error(HOST_ERROR_TEXT.input)
    return args
  }
  if (action === 'ack') {
    assertOnly(args, ['action', 'baseRev', 'contentRev', 'changeId', 'impact'], ['action', 'baseRev', 'contentRev', 'changeId', 'impact'])
    return args
  }
  if (action === 'check') {
    assertOnly(args, ['action', 'baseRev', 'contentRev', 'checks'], ['action', 'baseRev', 'contentRev', 'checks'])
    if (!Array.isArray(args.checks)) throw new Error(HOST_ERROR_TEXT.input)
    return args
  }
  throw new Error(HOST_ERROR_TEXT.input)
}

function readStateForTool(ctx, projectionHandle, exec) {
  const agent = exec.agent
  if (agent === undefined) throw new Error('Intent-Router requires a session.')
  const auth = authorizeAgent(ctx, agent)
  if (!auth.ok) throw new Error(auth.text)
  let state
  try {
    state = projectionHandle.stateOf(agent.session)
  } catch {
    throw new Error(HOST_ERROR_TEXT.unavailable)
  }
  return { agent, state }
}

function readPayload(state) {
  const currentReceipt = state.receipt !== undefined && state.receipt.revision === state.contentRev
    ? state.receipt
    : undefined
  return {
    mode: state.mode,
    rev: state.rev,
    contentRev: state.contentRev,
    hasRequest: state.hasRequest,
    latestChangeId: currentReceipt?.changeId ?? null,
    receipt: currentReceipt === undefined ? null : {
      changeId: currentReceipt.changeId,
      revision: currentReceipt.revision,
      phase: currentReceipt.phase,
      ...(currentReceipt.impact === undefined ? {} : { impact: currentReceipt.impact }),
    },
    items: state.items,
    proposals: state.proposals,
    checks: state.checks,
  }
}

function summaryMessage(action, noop) {
  if (noop) return 'No change.'
  switch (action) {
    case 'propose':
      return 'Submitted understanding; no user confirmation is implied. Use intent_alignment read to verify.'
    case 'ack':
      return 'Submitted acknowledgment; use intent_alignment read to verify the resulting state.'
    case 'check':
      return 'Submitted checks; use intent_alignment read to verify the resulting state.'
    default:
      return 'Submitted.'
  }
}

async function executeTool(ctx, projectionHandle, args, exec) {
  const clean = normalizeToolArgs(args)
  if (clean.action === 'read') {
    const { state } = readStateForTool(ctx, projectionHandle, exec)
    return { message: JSON.stringify(readPayload(state)) }
  }
  if (exec.signal?.aborted) throw new Error('Operation cancelled.')
  const initial = readStateForTool(ctx, projectionHandle, exec)
  return withSessionLock(initial.agent.session, exec.signal, async () => {
    if (exec.signal?.aborted) throw new Error('Operation cancelled.')
    const { agent, state } = readStateForTool(ctx, projectionHandle, exec)
    const request = { ...clean, opId: exec.callId }
    const result = decide(state, request, 'ai')
    if (!result.ok) throw new Error(toolErrorText(result))
    if (result.duplicate) return { message: summaryMessage(clean.action, false) }
    if (result.noop || result.changed !== true) return { message: summaryMessage(clean.action, true) }
    const marker = {
      type: 'intent-router/post',
      version: 1,
      stateVersion: STATE_VERSION,
      callId: exec.callId,
      action: clean.action,
      baseRev: clean.baseRev,
      contentRev: clean.contentRev ?? state.contentRev,
      post: result.post,
    }
    return {
      message: summaryMessage(clean.action, false),
      meta: marker,
    }
  })
}

/**
 * Register the intent alignment tool and its short prompt guidance.
 * @param ctx - plugin context with the tools service.
 * @param projectionHandle - awaited Session projection handle.
 */
export function registerAlignment(ctx, projectionHandle) {
  const tools = ctx.tools ?? ctx.get('tools')
  const definition = {
    name: TOOL_NAME,
    description: 'Record or correct the understood intent of this session and its acceptance checks. Use action read for current goal, boundaries, proposals, latest correction and versions; propose before acting on a possibly wrong assumption; ack the latest user correction with changeId, contentRev and impact; check acceptance criteria with evidence. User-only edits, confirmation, rejection, removal, undo, restart and mode switches are not available here.',
    parameters: PARAMETERS,
    output: OUTPUT,
    guidance: {
      order: 'TOOL_GOAL',
      text: GUIDANCE,
    },
    async execute(args, exec) {
      return executeTool(ctx, projectionHandle, args, exec)
    },
  }
  ctx.effect(() => tools.register(definition), 'intent-router: tool')
}
