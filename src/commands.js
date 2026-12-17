/**
 * Host-side human command entry point and shared write helpers.
 *
 * Every write is checked for a real root agent, serialized per session, and
 * persisted by appending an ordinary session event (an injected user message).
 * The command itself records no raw input; the authoritative record is the
 * injected message with its structured metadata.
 */

import {
  HOST_ERROR_TEXT,
  HUMAN_ACTIONS,
  decide,
  messageIdFor,
} from './contract.js'

export const ERROR_TEXT = HOST_ERROR_TEXT

const sessionLocks = new WeakMap()

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Verify the calling Agent is a live top-level root before any write.
 * Subagents, unmanaged Agents and compositions without the subagent service
 * are refused with a user-comprehensible message.
 */
export function authorizeAgent(ctx, agent) {
  if (agent === null || typeof agent !== 'object' || agent.session === null || typeof agent.session !== 'object') {
    return { ok: false, text: HOST_ERROR_TEXT.unavailable }
  }
  if (typeof agent.id === 'string' && typeof agent.session?.id === 'string' && agent.id !== agent.session.id) {
    return { ok: false, text: HOST_ERROR_TEXT.unavailable }
  }
  const subagents = ctx.get('subagents')
  if (subagents === undefined || typeof subagents.rootOf !== 'function') {
    return { ok: false, text: HOST_ERROR_TEXT.unavailable }
  }
  try {
    if (subagents.rootOf(agent) !== agent) return { ok: false, text: HOST_ERROR_TEXT.unavailable }
  } catch {
    return { ok: false, text: HOST_ERROR_TEXT.unavailable }
  }
  return { ok: true }
}

/** Serialize writes for one Session without holding work across a rejected signal. */
export async function withSessionLock(session, signal, run) {
  const previous = sessionLocks.get(session) ?? Promise.resolve()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const tail = previous.then(() => gate)
  sessionLocks.set(session, tail)
  await previous
  try {
    if (signal?.aborted) {
      const error = new Error('cancelled')
      error.code = 'CANCELLED'
      throw error
    }
    return await run()
  } finally {
    release()
    if (sessionLocks.get(session) === tail) sessionLocks.delete(session)
  }
}

export function commandErrorText(result) {
  switch (result.code) {
    case 'STALE_BASE':
    case 'STALE_CONTENT':
      return HOST_ERROR_TEXT.conflict
    case 'FORBIDDEN':
    case 'INVALID_STATE':
      return HOST_ERROR_TEXT.unavailable
    case 'DUPLICATE_ITEM':
      return HOST_ERROR_TEXT.duplicate
    case 'NOT_FOUND':
      return HOST_ERROR_TEXT.notFound
    case 'PENDING_PROPOSAL':
      return HOST_ERROR_TEXT.pending
    case 'OP_ID_REUSED':
      return HOST_ERROR_TEXT.reused
    default:
      return HOST_ERROR_TEXT.input
  }
}

export function toolErrorText(result) {
  switch (result.code) {
    case 'STALE_BASE':
      return 'Intent changed since it was read; call intent_alignment read and retry.'
    case 'STALE_CONTENT':
      return 'Content changed since it was read; call intent_alignment read before continuing.'
    case 'STALE_CHANGE':
      return 'That changeId is no longer the latest correction; call intent_alignment read.'
    case 'NOT_ENTERED':
      return 'That correction has not entered model input yet; wait for it to be delivered.'
    case 'ALREADY_ACKNOWLEDGED':
      return 'That correction was already acknowledged; call intent_alignment read.'
    case 'NO_RECEIPT':
      return 'There is no user correction waiting for a response.'
    case 'IN_PROGRESS':
      return 'That correction is already being processed.'
    case 'FORBIDDEN':
      return 'That action is reserved for the user.'
    case 'PENDING_PROPOSAL':
      return 'That item already has a pending difference; wait for the user to decide.'
    case 'OP_ID_REUSED':
      return 'That call id was already used with different arguments.'
    case 'DUPLICATE_ITEM':
      return 'An equivalent item already exists; patch that item instead of adding another.'
    case 'NOT_FOUND':
      return 'The referenced item is missing or was removed.'
    default:
      return 'The intent request is invalid.'
  }
}

/** Check whether a plugin message id is still pending in the live Agent inbox. */
export function messageInInbox(agent, messageId) {
  const inbox = agent?.inbox
  if (inbox === null || typeof inbox !== 'object') return undefined
  if (!Array.isArray(inbox.nextTurn) || !Array.isArray(inbox.nextStep)) return undefined
  return inbox.nextTurn.some(message => message?.id === messageId)
    || inbox.nextStep.some(message => message?.id === messageId)
}

function formatItemLine(item) {
  const lock = item.locked ? ', locked' : ''
  return `- [${item.kind}/${item.source}${lock}] ${item.text}`
}

function formatHistoryEntries(entries) {
  return entries.map(entry => {
    const kind = entry.after?.kind ?? entry.before?.kind ?? 'item'
    if (entry.before === null && entry.after !== null) return `+ [${kind}] ${entry.after.text}`
    if (entry.before !== null && entry.after === null) return `- [${kind}] ${entry.before.text}`
    const before = entry.before?.text ?? ''
    const after = entry.after?.text ?? ''
    return before === after ? `= [${kind}] ${after}` : `~ [${kind}] ${before} -> ${after}`
  })
}

/** Build the model-facing context text for one persisted human operation. */
export function buildMessageContent(previousState, nextState, request, result) {
  const post = result.post
  const lines = []
  if (request.action === 'mode') {
    lines.push(`[Intent-Router] mode ${previousState.mode} -> ${post.mode} · rev ${post.rev} · contentRev ${post.contentRev}`)
    lines.push('This mode applies from your next step. It only changes how you ask questions; confirmed requirements and current work are unchanged.')
    return lines.join('\n')
  }
  let entries
  if (request.action === 'resend') {
    entries = result.changeId === undefined ? [] : nextState.history.filter(entry => entry.changeId === result.changeId)
    lines.push(`[Intent-Router] latest correction delivered again · changeId=${result.changeId ?? 'none'} · rev ${post.rev} · contentRev ${post.contentRev}`)
  } else {
    entries = nextState.history.slice(previousState.history.length)
    lines.push(`[Intent-Router] changeId=${result.changeId} · rev ${post.rev} · contentRev ${post.contentRev}`)
  }
  const changes = formatHistoryEntries(entries)
  lines.push('Changed by user:')
  lines.push(...(changes.length === 0 ? ['- (latest effective requirements are listed below)'] : changes))
  const active = post.items.length === 0
    ? ['- (none yet)']
    : post.items.map(formatItemLine)
  lines.push('Still in effect:')
  lines.push(...active)
  if (post.proposals.length > 0) {
    lines.push(`Pending differences for the user: ${post.proposals.length}. Do not treat them as accepted.`)
  }
  lines.push('Other work may still follow the old requirement; check through the existing collaboration channel instead of claiming it stopped.')
  lines.push('Do not claim the user confirmed anything that is not marked confirmed. The Intent-Router pane remains the source of truth.')
  return lines.join('\n')
}

export function buildHumanMessage(previousState, nextState, request, result) {
  const id = result.changeId === undefined
    ? messageIdFor(request.opId)
    : (result.post.receipt?.messageId ?? messageIdFor(request.opId))
  const content = buildMessageContent(previousState, nextState, request, result)
  const source = {
    kind: 'intent-router',
    type: 'intent-router/change',
    version: 1,
    origin: 'user',
    action: request.action,
    opId: request.opId,
    baseRev: request.baseRev,
    contentRev: previousState.contentRev,
    ...(result.changeId === undefined ? {} : { changeId: result.changeId }),
    request,
    post: result.post,
  }
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text: content }],
    source,
  }
}

function parseCommandPayload(rawInput) {
  if (typeof rawInput !== 'string') return undefined
  const text = rawInput.trim()
  if (text.length === 0) return undefined
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isPlainObject(payload)) return undefined
  const allowed = ['action', 'opId', 'baseRev', 'itemId', 'value', 'wake']
  if (Object.keys(payload).some(key => !allowed.includes(key))) return undefined
  if (!HUMAN_ACTIONS.includes(payload.action)) return undefined
  return payload
}

function successTextFor(action) {
  return action === 'mode' ? 'Mode updated.' : 'Saved.'
}

async function handleCommand(ctx, projectionHandle, invocation) {
  const { agent, signal } = invocation
  if (Array.isArray(invocation.attachments) && invocation.attachments.length > 0) {
    return { kind: 'error', text: HOST_ERROR_TEXT.input }
  }
  const payload = parseCommandPayload(invocation.rawInput)
  if (payload === undefined) return { kind: 'error', text: HOST_ERROR_TEXT.input }
  if (signal?.aborted) return { kind: 'error', text: HOST_ERROR_TEXT.cancelled }
  const initialAuth = authorizeAgent(ctx, agent)
  if (!initialAuth.ok) return { kind: 'error', text: initialAuth.text }
  try {
    return await withSessionLock(agent.session, signal, async () => {
      if (signal?.aborted) return { kind: 'error', text: HOST_ERROR_TEXT.cancelled }
      const auth = authorizeAgent(ctx, agent)
      if (!auth.ok) return { kind: 'error', text: auth.text }
      let state
      try {
        state = projectionHandle.stateOf(agent.session)
      } catch {
        return { kind: 'error', text: HOST_ERROR_TEXT.unavailable }
      }
      const result = decide(state, payload, 'user')
      if (!result.ok) return { kind: 'error', text: commandErrorText(result) }
      if (result.duplicate || result.noop || result.changed !== true) {
        if (result.duplicate) return { kind: 'success', text: successTextFor(payload.action) }
        return { kind: 'success', text: payload.action === 'mode' ? 'Mode unchanged.' : 'No change.' }
      }
      if (payload.action === 'resend' && state.receipt !== undefined
        && state.receipt.phase !== 'acknowledged' && state.receipt.phase !== 'entered') {
        const pending = messageInInbox(agent, state.receipt.messageId)
        if (pending === true) return { kind: 'error', text: HOST_ERROR_TEXT.queued }
        if (pending === undefined) return { kind: 'error', text: HOST_ERROR_TEXT.unavailable }
      }
      if (signal?.aborted) return { kind: 'error', text: HOST_ERROR_TEXT.cancelled }
      const message = buildHumanMessage(state, result.state, payload, result)
      try {
        // One explicit user choice: inject without waking, or steer to start a reply.
        if (payload.wake === true) agent.steer(message)
        else agent.inject(message)
      } catch {
        return { kind: 'error', text: HOST_ERROR_TEXT.send }
      }
      return { kind: 'success', text: successTextFor(payload.action) }
    })
  } catch (error) {
    if (error?.code === 'CANCELLED') return { kind: 'error', text: HOST_ERROR_TEXT.cancelled }
    return { kind: 'error', text: HOST_ERROR_TEXT.unavailable }
  }
}

/** Register the human-only `/ir-intent` command with no raw request logging. */
export function registerActions(ctx, projectionHandle) {
  const commands = ctx.commands ?? ctx.get('commands')
  ctx.effect(() => commands.register({
    name: 'ir-intent',
    description: 'Read or update the Intent-Router state for this session.',
    recordInput: false,
    handler: invocation => handleCommand(ctx, projectionHandle, invocation),
  }), 'intent-router: command')
}
