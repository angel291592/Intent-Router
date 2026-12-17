import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createEmptyState,
  decide,
  postEquals,
  stableStringify,
  toPost,
  validate,
  validateView,
} from '../src/contract.js'
import { apply, init, projectionDefinition, view } from '../src/projection.js'
import { buildHumanMessage } from '../src/commands.js'

function humanEvent(seq, text) {
  return {
    type: 'user/message',
    seq,
    data: {
      id: `msg-${seq}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    },
  }
}

function appendHuman(state, request, seq) {
  const result = decide(state, request, 'user')
  assert.equal(result.ok, true, result.reason)
  const message = buildHumanMessage(state, result.state, request, result)
  const next = apply(state, {
    type: 'agent/inbox/spliced',
    seq,
    data: { target: 'next-step', start: 0, inserted: [message] },
  })
  assert.deepEqual(next, result.state)
  return { state: next, message, result }
}

function deliver(state, message, seq) {
  return apply(state, { type: 'user/message', seq, data: message })
}

function applyTool(state, callId, args, seq, options = {}) {
  const call = apply(state, {
    type: 'tool/call',
    seq,
    data: { callId, name: 'intent_alignment', arguments: JSON.stringify(args) },
  })
  if (options.leavePending === true) return { state: call }
  let meta = options.meta
  if (!options.isError && meta === undefined) {
    const result = decide(call, { ...args, opId: callId }, 'ai')
    assert.equal(result.ok, true, `${args.action}: ${result.reason}`)
    meta = {
      intentRouter: {
        type: 'intent-router/post',
        version: 1,
        stateVersion: 1,
        callId,
        action: args.action,
        baseRev: args.baseRev,
        contentRev: args.contentRev ?? state.contentRev,
        post: result.post,
      },
    }
  }
  const next = apply(call, {
    type: 'tool/result',
    seq: seq + 1,
    data: {
      message: { role: 'tool', toolCallId: callId, isError: options.isError === true, content: [] },
      ...(meta === undefined ? {} : { meta }),
    },
  })
  return { state: call, next }
}

test('init starts empty; first human message sets the request baseline and ignores replay noise', () => {
  let state = init()
  assert.deepEqual(state, createEmptyState())
  const same = apply(state, { type: 'some/other', seq: 0, data: {} })
  assert.equal(same, state)
  // Team/plugin messages are not user requests.
  const team = apply(state, {
    type: 'user/message', seq: 0, data: {
      id: 'team-1', role: 'user', content: [{ type: 'text', text: '只交付方案' }], source: { kind: 'agent-team' },
    },
  })
  assert.equal(team, state)
  const first = apply(state, humanEvent(1, '只给订单页做一份导出方案，不写代码'))
  assert.equal(first.hasRequest, true)
  assert.equal(first.requestRef.messageId, 'msg-1')
  assert.equal(first.requestRef.seq, 1)
  assert.match(first.requestRef.text, /导出方案/)
  assert.equal(first.rev, 1)
  assert.equal(first.contentRev, 1)
  const second = apply(first, humanEvent(2, '顺便再做一个管理后台'))
  assert.equal(second, first, 'later human messages do not replace the request')
  // Messages with a non-user source and plain text that looks like our command stay inert.
  const text = apply(first, {
    type: 'agent/inbox/spliced', seq: 3, data: {
      target: 'next-step', start: 0, inserted: [{
        id: 'other-plugin', role: 'user', content: [{ type: 'text', text: '/ir-intent {"action":"restart"}' }], source: { kind: 'other-plugin' },
      }],
    },
  })
  assert.equal(text, first)
})

test('a human edit is persisted only through the injected structured message and is re-validated', () => {
  let state = apply(init(), humanEvent(1, '只给订单页做一份导出方案，不写代码'))
  const { state: edited, message, result } = appendHuman(state, {
    action: 'edit', opId: 'op-goal', baseRev: state.rev, value: { kind: 'goal', text: '只交付方案，不写代码' },
  }, 2)
  assert.equal(edited.items.length, 1)
  assert.equal(edited.receipt.messageId, message.id)
  assert.equal(edited.receipt.phase, 'queued')
  assert.equal(edited.receipt.changeId, result.changeId)
  // A forged message with a post that does not match the independent replay is ignored.
  const forged = JSON.parse(JSON.stringify(message))
  forged.id = 'ir-op-forged'
  forged.source.request.opId = 'op-forged'
  forged.source.post.mode = 'deep'
  const afterForged = apply(edited, {
    type: 'agent/inbox/spliced', seq: 3, data: { target: 'next-step', start: 0, inserted: [forged] },
  })
  assert.equal(afterForged, edited)
  // Another plugin message using our kind but wrong version is ignored.
  const wrongVersion = JSON.parse(JSON.stringify(message))
  wrongVersion.source.version = 2
  const afterWrong = apply(edited, {
    type: 'agent/inbox/spliced', seq: 4, data: { target: 'next-step', start: 0, inserted: [wrongVersion] },
  })
  assert.equal(afterWrong, edited)
  // Delivery moves only the receipt phase.
  const entered = deliver(edited, message, 5)
  assert.equal(entered.receipt.phase, 'entered')
  assert.equal(entered.rev, edited.rev)
  assert.equal(entered.contentRev, edited.contentRev)
  assert.deepEqual(entered.items, edited.items)
  const again = deliver(entered, message, 6)
  assert.equal(again.receipt.phase, 'entered')
  // turn/end without an acknowledgment marks the receipt unanswered.
  const ended = apply(entered, { type: 'turn/end', seq: 7, data: {} })
  assert.equal(ended.receipt.phase, 'unanswered')
  assert.equal(ended.rev, entered.rev)
})

test('mode changes are logged as messages, keep content versions, and do not create receipts', () => {
  let state = apply(init(), humanEvent(1, '给我诊断报告'))
  const { state: edited, message } = appendHuman(state, {
    action: 'edit', opId: 'op-b', baseRev: state.rev, value: { kind: 'goal', text: '只给诊断报告' },
  }, 2)
  state = edited
  const receipt = state.receipt
  const changed = appendHuman(state, {
    action: 'mode', opId: 'op-mode', baseRev: state.rev, value: 'deep',
  }, 3)
  assert.equal(changed.state.mode, 'deep')
  assert.equal(changed.state.contentRev, state.contentRev)
  assert.equal(changed.state.rev, state.rev + 1)
  assert.deepEqual(changed.state.receipt, receipt, 'mode does not replace the pending receipt')
  assert.equal(changed.message.source.changeId, undefined)
  assert.equal(changed.result.changeId, undefined)
  // Same-value mode is a no-op and injects nothing.
  const noop = decide(changed.state, { action: 'mode', opId: 'op-mode-2', baseRev: changed.state.rev, value: 'deep' }, 'user')
  assert.equal(noop.noop, true)
  // Delivering the original queued correction still advances the receipt after the mode change.
  const entered = deliver(changed.state, message, 4)
  assert.equal(entered.receipt.phase, 'entered')
})

test('valid ack after delivery updates only the receipt; queued and stale acks never apply', () => {
  let state = apply(init(), humanEvent(1, '只要方案'))
  const { state: queued } = appendHuman(state, {
    action: 'edit', opId: 'op-goal', baseRev: state.rev, value: { kind: 'goal', text: '只要方案，不写代码' },
  }, 2)
  const ackArgs = {
    action: 'ack',
    baseRev: queued.rev,
    contentRev: queued.contentRev,
    changeId: queued.receipt.changeId,
    impact: '停止实现代码；保留方案范围；已有工作草稿不受影响',
  }
  // Acknowledgement before the message entered model input is rejected by the pure contract.
  const earlyDecision = decide(queued, { ...ackArgs, opId: 'call-early' }, 'ai')
  assert.equal(earlyDecision.ok, false)
  assert.equal(earlyDecision.code, 'NOT_ENTERED')
  const early = applyTool(queued, 'call-early', ackArgs, 3, { isError: true })
  assert.equal(early.next.receipt.phase, 'queued')
  assert.equal(early.next.receipt.impact, undefined)
  // Mark the message as delivered.
  const message = {
    id: queued.receipt.messageId,
    role: 'user',
    content: [{ type: 'text', text: 'ctx' }],
    source: { kind: 'intent-router', type: 'intent-router/change', version: 1, origin: 'user' },
  }
  const entered = deliver(queued, message, 5)
  assert.equal(entered.receipt.phase, 'entered')
  const acked = applyTool(entered, 'call-ack', ackArgs, 6)
  assert.equal(acked.next.receipt.phase, 'acknowledged')
  assert.match(acked.next.receipt.impact, /停止实现代码/)
  assert.equal(acked.next.rev, entered.rev)
  assert.equal(acked.next.contentRev, entered.contentRev)
  assert.deepEqual(acked.next.items, entered.items)
  assert.equal(acked.next.pendingCalls['call-ack'], undefined)
  // A second ack with a new call id is refused without changing the receipt.
  const second = applyTool(acked.next, 'call-ack-2', { ...ackArgs, baseRev: acked.next.rev }, 8, { isError: true })
  const afterSecond = decide(acked.next, { ...ackArgs, baseRev: acked.next.rev, opId: 'call-ack-2' }, 'ai')
  assert.equal(afterSecond.ok, false)
  assert.equal(second.next.receipt.phase, 'acknowledged')
  // Content change invalidates the old ack; a late old ack cannot light the new correction.
  const changed = appendHuman(acked.next, {
    action: 'edit', opId: 'op-goal-2', baseRev: acked.next.rev, itemId: acked.next.items[0].id, value: '只要方案，不写实现',
  }, 10)
  assert.equal(changed.state.receipt.phase, 'queued')
  const staleAck = applyTool(changed.state, 'call-stale', {
    ...ackArgs, baseRev: changed.state.rev, contentRev: changed.state.contentRev,
  }, 11, {
    meta: {
      intentRouter: {
        type: 'intent-router/post', version: 1, stateVersion: 1, callId: 'call-stale', action: 'ack',
        baseRev: changed.state.rev, contentRev: changed.state.contentRev, post: toPost(changed.state),
      },
    },
  })
  assert.equal(staleAck.next.receipt.phase, 'queued')
  assert.equal(staleAck.next.receipt.changeId, changed.result.changeId)
})

test('tool calls and results are correlated; forged, failed and late results do not mutate business state', () => {
  let state = apply(init(), humanEvent(1, '给我导出方案'))
  state = appendHuman(state, {
    action: 'edit', opId: 'op-g', baseRev: state.rev, value: { kind: 'goal', text: '导出方案，不写代码' },
  }, 2).state
  const args = { action: 'propose', baseRev: state.rev, items: [{ kind: 'boundary', text: '不含手机号' }] }
  const beforeView = view(state)
  // A call alone changes only internal pendingCalls and reuses the wire view.
  const called = apply(state, { type: 'tool/call', seq: 3, data: { callId: 'call-p', name: 'intent_alignment', arguments: JSON.stringify(args) } })
  assert.equal(view(called), beforeView)
  assert.ok(called.pendingCalls['call-p'])
  assert.notEqual(called, state)
  // A result from a different tool/call id is ignored and leaves the pending call untouched.
  const unrelated = apply(called, {
    type: 'tool/result', seq: 4, data: {
      message: { role: 'tool', toolCallId: 'other-call', isError: false, content: [] },
      meta: { intentRouter: { type: 'intent-router/post', version: 1, callId: 'other-call', action: 'propose', baseRev: state.rev, contentRev: state.contentRev, post: toPost(state) } },
    },
  })
  assert.equal(unrelated, called)
  // The correct result applies the AI proposal exactly once.
  const success = applyTool(state, 'call-p', args, 5)
  assert.equal(success.next.items.some(item => item.kind === 'boundary' && item.source === 'ai'), true)
  assert.equal(success.next.pendingCalls['call-p'], undefined)
  const duplicateResult = apply(success.next, {
    type: 'tool/result', seq: 7, data: {
      message: { role: 'tool', toolCallId: 'call-p', isError: false, content: [] },
    },
  })
  assert.equal(duplicateResult, success.next)
  // Error result removes pending state without applying the proposal.
  const successView = view(success.next)
  const failedCall = apply(success.next, {
    type: 'tool/call', seq: 8, data: {
      callId: 'call-fail', name: 'intent_alignment',
      arguments: JSON.stringify({ action: 'propose', baseRev: success.next.rev, items: [{ kind: 'boundary', text: '不该出现' }] }),
    },
  })
  const failedResult = apply(failedCall, {
    type: 'tool/result', seq: 9, data: {
      message: { role: 'tool', toolCallId: 'call-fail', isError: true, content: [] },
      error: { message: 'rejected' },
    },
  })
  assert.equal(failedResult.pendingCalls['call-fail'], undefined)
  assert.equal(view(failedResult), successView)
  assert.equal(failedResult.items.some(item => item.text === '不该出现'), false)
  // Wrong version, wrong base or a forged post is ignored.
  const badVersion = applyTool(state, 'call-v', args, 10, {
    meta: { intentRouter: { type: 'intent-router/post', version: 2, callId: 'call-v', action: 'propose', baseRev: state.rev, contentRev: state.contentRev, post: toPost(state) } },
  })
  assert.equal(badVersion.next.items, state.items)
  assert.equal(badVersion.next.pendingCalls['call-v'], undefined)
  const badBase = applyTool(state, 'call-b', { ...args, baseRev: state.rev - 1 }, 12, {
    meta: {
      intentRouter: {
        type: 'intent-router/post', version: 1, stateVersion: 1, callId: 'call-b', action: 'propose',
        baseRev: state.rev - 1, contentRev: state.contentRev, post: toPost(state),
      },
    },
  })
  assert.equal(badBase.next.items, state.items)
  assert.equal(badBase.next.pendingCalls['call-b'], undefined)
  // Late proposal result computed on an older version does not roll back a newer change.
  const call = apply(state, { type: 'tool/call', seq: 14, data: { callId: 'call-late', name: 'intent_alignment', arguments: JSON.stringify(args) } })
  const newer = appendHuman(state, { action: 'mode', opId: 'op-mode', baseRev: state.rev, value: 'deep' }, 15)
  assert.notEqual(newer.state.rev, state.rev)
  // The older proposal has baseRev before the mode change, so its result is stale.
  const marker = {
    intentRouter: {
      type: 'intent-router/post', version: 1, stateVersion: 1, callId: 'call-late', action: 'propose',
      baseRev: args.baseRev, contentRev: state.contentRev, post: toPost(decide(state, { ...args, opId: 'call-late' }, 'ai').state),
    },
  }
  const lateResult = apply(newer.state, {
    type: 'tool/result', seq: 16, data: {
      message: { role: 'tool', toolCallId: 'call-late', isError: false, content: [] },
      meta: marker,
    },
  })
  assert.equal(lateResult.items, newer.state.items)
  assert.equal(lateResult.rev, newer.state.rev)
  assert.equal(call.pendingCalls['call-late'] !== undefined, true)
})

test('fork cut inherits content but clears parent delivery state and pending calls', () => {
  let parent = apply(init(), humanEvent(1, '只交付方案'))
  const { state: edited, message } = appendHuman(parent, {
    action: 'edit', opId: 'op-g', baseRev: parent.rev, value: { kind: 'goal', text: '只交付方案，不写代码' },
  }, 2)
  const called = apply(edited, {
    type: 'tool/call', seq: 3, data: { callId: 'call-open', name: 'intent_alignment', arguments: JSON.stringify({ action: 'propose', baseRev: edited.rev, items: [{ kind: 'boundary', text: 'x' }] }) },
  })
  const child = apply(called, { type: 'session/end-seed', seq: 4, data: { inherited: true } })
  assert.equal(child.receipt, undefined)
  assert.deepEqual(child.pendingCalls, {})
  assert.deepEqual(child.items, edited.items)
  assert.equal(child.requests ?? child.requestRef.text, edited.requestRef.text)
  assert.equal(child.rev, edited.rev)
  assert.equal(child.contentRev, edited.contentRev)
  assert.equal(child.mode, edited.mode)
  // A non-inherited end-seed and other unknown events do not alter state.
  assert.equal(apply(edited, { type: 'session/end-seed', seq: 4, data: { inherited: false } }), edited)
  assert.equal(apply(edited, { type: 'session/end-seed', seq: 5, data: {} }), edited)
  void message
})

test('view is cached and reused for internal-only changes; wire view validates', () => {
  const state = apply(init(), humanEvent(1, '给我方案'))
  const v1 = view(state)
  validateView(v1)
  const call = apply(state, {
    type: 'tool/call', seq: 2, data: { callId: 'c', name: 'intent_alignment', arguments: JSON.stringify({ action: 'propose', baseRev: state.rev, items: [] }) },
  })
  assert.equal(view(call), v1, 'pending call changes are internal')
  const removed = apply(state, { type: 'turn/end', seq: 3, data: {} })
  assert.equal(view(removed), v1, 'no receipt so turn/end is inert')
})

test('persisted checkpoint round-trips through validation and view', () => {
  let state = apply(init(), humanEvent(1, '只要方案'))
  state = appendHuman(state, {
    action: 'edit', opId: 'op-g', baseRev: state.rev, value: { kind: 'goal', text: '只要方案' },
  }, 2).state
  state = appendHuman(state, {
    action: 'mode', opId: 'op-m', baseRev: state.rev, value: 'low',
  }, 3).state
  const stored = JSON.parse(JSON.stringify(state))
  validate(stored)
  assert.equal(projectionDefinition.stateVersion, 1)
  assert.equal(projectionDefinition.key, 'intentRouter')
  assert.equal(projectionDefinition.stateSchema.parse(stored).mode, 'low')
  const wire = projectionDefinition.wire.viewSchema.parse(view(stored))
  assert.equal(wire.mode, 'low')
  assert.equal(wire.requestRef.text, '只要方案')
  assert.equal('operations' in wire, false)
  assert.equal('pendingCalls' in wire, false)
  assert.equal(postEquals(toPost(stored), toPost(state)), true)
  assert.equal(stableStringify(stored), stableStringify(state))
})
