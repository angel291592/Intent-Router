/**
 * Log-derived projection for Intent-Router.
 *
 * The fold accepts only the plugin's own structured message records and tool
 * results. Human text that merely looks like a command, messages from other
 * plugins, and unrelated tool calls are inert.
 */

import {
  AI_ACTIONS,
  createEmptyState,
  decide,
  messageIdFor,
  postEquals,
  stableStringify,
  stateSchema,
  toPost,
  validatePost,
  validateView,
  viewSchema,
} from './contract.js'

const viewCache = new WeakMap()

function carryCachedView(previous, next) {
  const cached = viewCache.get(previous)
  if (cached !== undefined) viewCache.set(next, cached)
  return next
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function resetChecksForState(checks, items, contentRev) {
  const criterionIds = new Set(items.filter(item => item.kind === 'criterion').map(item => item.id))
  return checks
    .filter(check => criterionIds.has(check.criterionId))
    .map(check => ({ criterionId: check.criterionId, revision: contentRev, result: 'unverified' }))
}

function extractText(content) {
  if (!Array.isArray(content)) return { text: '', hasAttachments: false }
  const parts = []
  let hasAttachments = false
  for (const block of content) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else if (block !== undefined && block !== null) {
      hasAttachments = true
    }
  }
  return { text: parts.join('\n').trim(), hasAttachments }
}

function isOwnInjectedMessage(message) {
  if (!isPlainObject(message) || message.role !== 'user') return false
  const source = message.source
  if (!isPlainObject(source)) return false
  return source.kind === 'intent-router'
    && source.type === 'intent-router/change'
    && source.version === 1
    && source.origin === 'user'
    && typeof message.id === 'string'
    && isPlainObject(source.request)
}

function applyHumanInboxMessage(state, message) {
  const source = message.source
  const request = source.request
  if (typeof request.opId !== 'string' || message.id !== messageIdFor(request.opId)) return state
  if (source.opId !== request.opId || source.action !== request.action) return state
  if (source.baseRev !== request.baseRev || source.contentRev !== state.contentRev) return state
  try {
    validatePost(source.post)
  } catch {
    return state
  }
  let result
  try {
    result = decide(state, request, 'user')
  } catch {
    return state
  }
  if (!result.ok || result.duplicate || result.noop || result.changed !== true || result.state === undefined) return state
  if (!postEquals(toPost(result.state), source.post)) return state
  if (source.changeId !== result.changeId) return state
  if (result.changeId !== undefined && result.post.receipt !== undefined
    && result.post.receipt.messageId !== message.id) return state
  return result.state
}

function applyToolCall(state, event) {
  const data = event.data
  if (!isPlainObject(data) || data.name !== 'intent_alignment') return state
  if (typeof data.callId !== 'string' || data.callId.length === 0) return state
  if (typeof data.arguments !== 'string') return state
  let args
  try {
    args = JSON.parse(data.arguments)
  } catch {
    return state
  }
  if (!isPlainObject(args) || !AI_ACTIONS.includes(args.action)) return state
  const pendingCalls = {
    ...state.pendingCalls,
    [data.callId]: {
      name: 'intent_alignment',
      arguments: data.arguments,
      action: args.action,
      fingerprint: stableStringify(args),
    },
  }
  return carryCachedView(state, { ...state, pendingCalls })
}

function applyToolResult(state, event) {
  const data = event.data
  if (!isPlainObject(data)) return state
  const message = isPlainObject(data.message) ? data.message : undefined
  const callId = message?.toolCallId ?? message?.source?.callId
  if (typeof callId !== 'string' || callId.length === 0) return state
  if (!Object.hasOwn(state.pendingCalls, callId)) return state
  const pending = state.pendingCalls[callId]
  const pendingCalls = { ...state.pendingCalls }
  delete pendingCalls[callId]
  const base = { ...state, pendingCalls }
  if (data.isError === true || data.error !== undefined || message?.isError === true) {
    return carryCachedView(state, base)
  }
  const marker = isPlainObject(data.meta) && isPlainObject(data.meta.intentRouter)
    ? data.meta.intentRouter
    : undefined
  if (marker === undefined) return carryCachedView(state, base)
  for (const key of Object.keys(marker)) {
    if (!['type', 'version', 'stateVersion', 'callId', 'action', 'baseRev', 'contentRev', 'post'].includes(key)) {
      return carryCachedView(state, base)
    }
  }
  if (marker.stateVersion !== undefined && marker.stateVersion !== 1) return carryCachedView(state, base)
  if (marker.type !== 'intent-router/post' || marker.version !== 1 || marker.callId !== callId) {
    return carryCachedView(state, base)
  }
  if (typeof marker.baseRev !== 'number' || !Number.isSafeInteger(marker.baseRev) || marker.baseRev < 0) {
    return carryCachedView(state, base)
  }
  if (typeof marker.contentRev !== 'number' || marker.contentRev !== state.contentRev) {
    return carryCachedView(state, base)
  }
  if (marker.action !== pending.action) return carryCachedView(state, base)
  try {
    validatePost(marker.post)
  } catch {
    return carryCachedView(state, base)
  }
  let args
  try {
    args = JSON.parse(pending.arguments)
  } catch {
    return carryCachedView(state, base)
  }
  if (!isPlainObject(args) || stableStringify(args) !== pending.fingerprint) return carryCachedView(state, base)
  if (Object.hasOwn(args, 'opId')) return carryCachedView(state, base)
  if (args.action !== pending.action || args.baseRev !== marker.baseRev) return carryCachedView(state, base)
  if (args.contentRev !== undefined && args.contentRev !== marker.contentRev) return carryCachedView(state, base)
  let result
  try {
    result = decide(base, { ...args, opId: callId }, 'ai')
  } catch {
    return carryCachedView(state, base)
  }
  if (!result.ok || result.duplicate || result.noop || result.changed !== true || result.state === undefined) {
    return carryCachedView(state, base)
  }
  if (!postEquals(toPost(result.state), marker.post)) return carryCachedView(state, base)
  return result.state
}

/**
 * Initial state for an empty log. Forked sessions replay their inherited events
 * and clear delivery state at the inherited `session/end-seed` marker.
 */
export function init() {
  return createEmptyState()
}

/**
 * Pure synchronous fold over one committed session event. Unrelated events
 * return the exact incoming state reference.
 */
export function apply(state, event) {
  try {
    if (!isPlainObject(event) || typeof event.type !== 'string') return state
    switch (event.type) {
      case 'user/message': {
        const data = event.data
        if (!isPlainObject(data)) return state
        let next = state
        // A delivery confirmation only advances the receipt.
        const receipt = next.receipt
        if (receipt !== undefined && data.id === receipt.messageId
          && isPlainObject(data.source) && data.source.kind === 'intent-router'
          && data.source.type === 'intent-router/change'
          && (receipt.phase === 'queued' || receipt.phase === 'unanswered')) {
          next = { ...next, receipt: { ...receipt, phase: 'entered' } }
        }
        if (!isPlainObject(data.source) || data.source.kind !== 'user') return next
        if (next.hasRequest) return next
        const { text, hasAttachments } = extractText(data.content)
        if (text.length === 0 && !hasAttachments) return next
        const rev = next.rev + 1
        const contentRev = next.contentRev + 1
        const requestRef = {
          messageId: data.id,
          seq: typeof event.seq === 'number' ? event.seq : 0,
          text,
          ...(hasAttachments ? { attachments: true } : {}),
        }
        const checks = resetChecksForState(next.checks, next.items, contentRev)
        return {
          ...next,
          hasRequest: true,
          requestRef,
          rev,
          contentRev,
          checks,
        }
      }
      case 'agent/inbox/spliced': {
        const inserted = isPlainObject(event.data) && Array.isArray(event.data.inserted) ? event.data.inserted : []
        let next = state
        for (const message of inserted) {
          if (!isOwnInjectedMessage(message)) continue
          next = applyHumanInboxMessage(next, message)
        }
        return next
      }
      case 'turn/end': {
        const receipt = state.receipt
        if (receipt === undefined) return state
        if (receipt.phase !== 'queued' && receipt.phase !== 'entered') return state
        return { ...state, receipt: { ...receipt, phase: 'unanswered' } }
      }
      case 'tool/call':
        return applyToolCall(state, event)
      case 'tool/result':
        return applyToolResult(state, event)
      case 'session/end-seed': {
        if (!isPlainObject(event.data) || event.data.inherited !== true) return state
        const hasReceipt = state.receipt !== undefined
        const hasPending = Object.keys(state.pendingCalls).length > 0
        if (!hasReceipt && !hasPending) return state
        const next = { ...state, pendingCalls: {} }
        if (hasReceipt) delete next.receipt
        return hasReceipt ? next : carryCachedView(state, next)
      }
      default:
        return state
    }
  } catch {
    return state
  }
}

/**
 * Whole-value client view. Internal-only changes (dedupe records, pending tool
 * calls) reuse the previous view reference so the projection registry does not
 * publish a change.
 */
export function view(state) {
  const cached = viewCache.get(state)
  if (cached !== undefined) return cached
  const next = {
    hasRequest: state.hasRequest,
    ...(state.requestRef === undefined ? {} : { requestRef: state.requestRef }),
    mode: state.mode,
    rev: state.rev,
    contentRev: state.contentRev,
    items: state.items,
    proposals: state.proposals,
    ...(state.receipt === undefined ? {} : { receipt: state.receipt }),
    checks: state.checks,
    history: state.history,
  }
  viewCache.set(state, next)
  return next
}

export const projectionDefinition = Object.freeze({
  key: 'intentRouter',
  stateVersion: 1,
  stateSchema,
  init,
  apply,
  wire: {
    viewSchema,
    view,
    summary: false,
  },
})

export { stateSchema, viewSchema, validateView }
