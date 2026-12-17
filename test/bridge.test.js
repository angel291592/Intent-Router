import test from 'node:test'
import assert from 'node:assert/strict'
import {
  HOST_ERROR_TEXT,
  createEmptyState,
  validate,
} from '../src/contract.js'
import { apply as project, init } from '../src/projection.js'
import {
  commandErrorText,
  ERROR_TEXT,
  registerActions,
  withSessionLock,
} from '../src/commands.js'
import { TOOL_NAME, registerAlignment } from '../src/tool.js'
import { apply as applyPlugin, inject as hostInject, name as pluginName } from '../index.js'

function createHost(options = {}) {
  let seq = 0
  let state = options.state ?? createEmptyState()
  const emitted = []
  const handle = { stateOf: () => state }
  const calls = { injected: [], steered: [], commands: [] }
  const session = { id: 'session-1' }
  const agent = {
    id: 'session-1',
    session,
    status: 'idle',
    inbox: { nextTurn: [], nextStep: [] },
    inject(message) {
      calls.injected.push(message)
      emit({ type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [message] } })
      this.inbox.nextStep.push(message)
    },
    steer(message) {
      calls.steered.push(message)
      emit({ type: 'agent/inbox/spliced', data: { target: 'next-step', start: 0, inserted: [message] } })
      this.inbox.nextStep.push(message)
    },
  }
  function emit(event) {
    const full = { seq, ...event }
    seq += 1
    emitted.push(full)
    state = project(state, full)
    return full
  }
  const registry = { commands: [], tools: [], projections: [] }
  const subagents = options.subagents === 'missing'
    ? undefined
    : options.subagents === 'throw'
      ? { rootOf() { throw new Error('unavailable') } }
      : options.subagents ?? { rootOf: candidate => options.rootOf ? options.rootOf(candidate) : candidate }
  const services = {
    sessionProjections: {
      async register(definition) {
        registry.projections.push(definition)
        return handle
      },
    },
    commands: {
      register(definition) {
        registry.commands.push(definition)
        return () => {}
      },
    },
    tools: {
      register(definition) {
        registry.tools.push(definition)
        return () => {}
      },
    },
    ...(subagents === undefined ? {} : { subagents }),
  }
  const ctx = {
    commands: services.commands,
    tools: services.tools,
    get(serviceName) {
      return services[serviceName]
    },
    effect(run) {
      const dispose = run()
      return () => { if (typeof dispose === 'function') dispose() }
    },
  }
  registerActions(ctx, handle)
  registerAlignment(ctx, handle)
  const commandDef = registry.commands[0]
  const toolDef = registry.tools[0]
  let commandCounter = 0
  let callCounter = 0

  function startRequest(text = '只给订单页做一份导出方案，不写代码') {
    return emit({
      type: 'user/message',
      data: {
        id: 'human-1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' },
      },
    })
  }

  async function command(payload, { signal, rawInput, agentOverride, attachments } = {}) {
    const raw = rawInput ?? (typeof payload === 'string' ? payload : JSON.stringify(payload))
    commandCounter += 1
    const result = await commandDef.handler({
      commandId: `cmd-${commandCounter}`,
      agent: agentOverride === undefined ? agent : agentOverride,
      rawInput: raw,
      attachments: attachments ?? [],
      signal: signal ?? new AbortController().signal,
    })
    calls.commands.push(result)
    return result
  }

  async function tool(args, { callId, signal, agentOverride, log = true } = {}) {
    callCounter += 1
    const id = callId ?? `call-${callCounter}`
    if (log) {
      emit({ type: 'tool/call', data: { callId: id, name: TOOL_NAME, arguments: JSON.stringify(args) } })
    }
    try {
      const value = await toolDef.execute(args, {
        callId: id,
        agent: agentOverride === undefined ? agent : agentOverride,
        signal: signal ?? new AbortController().signal,
      })
      if (log) {
        emit({
          type: 'tool/result',
          data: {
            message: { role: 'tool', toolCallId: id, isError: false, content: [{ type: 'text', text: value.message }] },
            ...(value.meta === undefined ? {} : { meta: { intentRouter: value.meta } }),
          },
        })
      }
      return { ok: true, value }
    } catch (error) {
      if (log) {
        emit({
          type: 'tool/result',
          data: {
            message: { role: 'tool', toolCallId: id, isError: true, content: [] },
            error: { message: error instanceof Error ? error.message : String(error) },
          },
        })
      }
      return { ok: false, error }
    }
  }

  function deliver(message) {
    for (const queueName of ['nextTurn', 'nextStep']) {
      agent.inbox[queueName] = agent.inbox[queueName].filter(item => item.id !== message.id)
    }
    return emit({
      type: 'user/message',
      data: {
        id: message.id,
        role: 'user',
        content: message.content ?? [{ type: 'text', text: 'injected context' }],
        source: message.source,
      },
    })
  }

  return {
    ctx, agent, session, handle, registry, commandDef, toolDef, calls, emitted,
    get state() { return state },
    get seq() { return seq },
    emit, startRequest, command, tool, deliver,
  }
}

function commandPayload(opId, action, extra = {}) {
  return { action, opId, baseRev: extra.baseRev, ...extra }
}

test('command registration is human-only, silent about raw input, and saves an edit through inject', async () => {
  const host = createHost()
  host.startRequest()
  assert.equal(host.commandDef.name, 'ir-intent')
  assert.equal(host.commandDef.recordInput, false)
  assert.equal(typeof host.commandDef.handler, 'function')
  const baseRev = host.state.rev
  const result = await host.command({
    action: 'edit', opId: 'op-edit-1', baseRev, value: { kind: 'goal', text: '只交付方案，不写代码' },
  })
  assert.deepEqual(result, { kind: 'success', text: 'Saved.' })
  assert.equal(host.calls.injected.length, 1)
  assert.equal(host.calls.steered.length, 0)
  const message = host.calls.injected[0]
  assert.equal(message.id, 'ir-op-edit-1')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'intent-router')
  assert.equal(message.source.type, 'intent-router/change')
  assert.equal(message.source.origin, 'user')
  assert.equal(message.source.request.opId, 'op-edit-1')
  assert.match(message.content[0].text, /changeId=chg-/)
  assert.match(message.content[0].text, /contentRev 2/)
  assert.match(message.content[0].text, /只交付方案，不写代码/)
  assert.match(message.content[0].text, /Still in effect:/)
  assert.equal(host.state.items[0].text, '只交付方案，不写代码')
  assert.equal(host.state.receipt.messageId, message.id)
  validate(host.state)
})

test('undo after two rejections restores only the last named draft, preserving the edited goal', async () => {
  const host = createHost()
  const apply = async (opId, action, fields) => {
    const result = await host.command({ action, opId, baseRev: host.state.rev, ...fields })
    assert.equal(result.kind, 'success')
    validate(host.state)
  }
  await apply('start', 'edit', { value: { kind: 'goal', text: 'Plan the export' } })
  const goalId = host.state.items[0].id
  await apply('revise', 'edit', { itemId: goalId, value: { text: 'Plan a CSV export', locked: true } })
  const savedGoal = host.state.items[0]
  const draft = await host.tool({ action: 'propose', baseRev: host.state.rev, items: [
    { kind: 'boundary', text: 'Skip cancelled orders' },
    { kind: 'boundary', text: 'Omit private notes' },
  ] })
  assert.equal(draft.ok, true)
  const [, first, second] = host.state.items
  for (const item of [first, second]) {
    await apply(`reject-${item.id}`, 'reject', { itemId: item.id })
    const removed = host.state.history.filter(entry => entry.changeId === host.state.receipt.changeId)
    assert.equal(removed.length, 1)
    assert.equal(removed[0].before.text, item.text)
    assert.equal(removed[0].after, null)
  }
  assert.deepEqual(host.state.items, [savedGoal])
  await apply('restore-second', 'undo', { itemId: second.id })
  assert.deepEqual(host.state.items.map(item => item.text), [savedGoal.text, second.text])
  assert.deepEqual(host.state.items[0], savedGoal)
  assert.equal(host.state.items[1].source, 'ai')
  assert.equal(host.state.items[1].locked, false)
  assert.equal(host.calls.steered.length, 0)
})

test('command mode switches without wake or a new receipt and can be a no-op', async () => {
  const host = createHost()
  host.startRequest()
  await host.command({ action: 'edit', opId: 'op-g', baseRev: host.state.rev, value: { kind: 'goal', text: '只给方案' } })
  const oldReceipt = host.state.receipt
  const changed = await host.command({ action: 'mode', opId: 'op-mode', baseRev: host.state.rev, value: 'deep' })
  assert.equal(changed.kind, 'success')
  assert.equal(host.calls.injected.length, 2)
  assert.equal(host.calls.steered.length, 0)
  const modeMessage = host.calls.injected[1]
  assert.equal(modeMessage.source.changeId, undefined)
  assert.equal(host.state.mode, 'deep')
  assert.deepEqual(host.state.receipt, oldReceipt)
  // Same mode value does not inject or bump.
  const beforeSeq = host.seq
  const noop = await host.command({ action: 'mode', opId: 'op-mode-2', baseRev: host.state.rev, value: 'deep' })
  assert.equal(noop.kind, 'success')
  assert.equal(host.calls.injected.length, 2)
  assert.equal(host.seq, beforeSeq)
  // Wake is forbidden for mode, even false.
  const wake = await host.command({ action: 'mode', opId: 'op-mode-3', baseRev: host.state.rev, value: 'low', wake: false })
  assert.deepEqual(wake, { kind: 'error', text: HOST_ERROR_TEXT.input })
  assert.equal(host.calls.injected.length, 2)
  assert.equal(host.state.mode, 'deep')
})

test('command error text keeps duplicate, missing-item and pending-difference failures actionable', () => {
  assert.equal(commandErrorText({ ok: false, code: 'DUPLICATE_ITEM' }), HOST_ERROR_TEXT.duplicate)
  assert.equal(commandErrorText({ ok: false, code: 'NOT_FOUND' }), HOST_ERROR_TEXT.notFound)
  assert.equal(commandErrorText({ ok: false, code: 'PENDING_PROPOSAL' }), HOST_ERROR_TEXT.pending)
  assert.equal(commandErrorText({ ok: false, code: 'INVALID_ITEM' }), HOST_ERROR_TEXT.input)
  assert.match(commandErrorText({ ok: false, code: 'DUPLICATE_ITEM' }), /edit the existing item/u)
})

test('explicit wake uses steer once and never injects as well', async () => {
  const host = createHost()
  host.startRequest()
  const result = await host.command({
    action: 'edit', opId: 'op-wake', baseRev: host.state.rev, value: { kind: 'goal', text: '立即给我方案' }, wake: true,
  })
  assert.equal(result.kind, 'success')
  assert.equal(host.calls.steered.length, 1)
  assert.equal(host.calls.injected.length, 0)
  assert.equal(host.calls.steered[0].source.request.wake, true)
  assert.equal(host.state.receipt.messageId, host.calls.steered[0].id)
})

test('command refuses subagents, missing root verification and malformed or forged payloads', async () => {
  const host = createHost({ subagents: 'missing' })
  host.startRequest()
  const payload = { action: 'edit', opId: 'op-1', baseRev: host.state.rev, value: { kind: 'goal', text: '目标' } }
  const missing = await host.command(payload)
  assert.deepEqual(missing, { kind: 'error', text: HOST_ERROR_TEXT.unavailable })
  assert.equal(host.calls.injected.length, 0)
  assert.equal(host.state.items.length, 0)

  const throwing = createHost({ subagents: 'throw' })
  throwing.startRequest()
  assert.deepEqual(await throwing.command(payload), { kind: 'error', text: HOST_ERROR_TEXT.unavailable })

  const subHost = createHost({ rootOf: () => ({ id: 'parent-session' }) })
  subHost.startRequest()
  assert.deepEqual(await subHost.command(payload), { kind: 'error', text: HOST_ERROR_TEXT.unavailable })
  assert.equal(subHost.calls.injected.length, 0)

  const normal = createHost()
  normal.startRequest()
  assert.deepEqual(await normal.command('{bad json'), { kind: 'error', text: HOST_ERROR_TEXT.input })
  assert.deepEqual(await normal.command(''), { kind: 'error', text: HOST_ERROR_TEXT.input })
  assert.deepEqual(await normal.command({ ...payload, sessionId: 'other-session' }), { kind: 'error', text: HOST_ERROR_TEXT.input })
  assert.deepEqual(await normal.command(payload, { attachments: [{ type: 'file', receiptId: 'x' }] }), { kind: 'error', text: HOST_ERROR_TEXT.input })
  assert.equal(normal.calls.injected.length, 0)
  assert.equal(normal.state.items.length, 0)
})

test('command cancellation is checked before writing and queued writers re-check after acquiring the lock', async () => {
  const host = createHost()
  host.startRequest()
  const controller = new AbortController()
  controller.abort()
  const result = await host.command({
    action: 'edit', opId: 'op-cancel', baseRev: host.state.rev, value: { kind: 'goal', text: '不应写入' },
  }, { signal: controller.signal })
  assert.deepEqual(result, { kind: 'error', text: HOST_ERROR_TEXT.cancelled })
  assert.equal(host.calls.injected.length, 0)
  assert.equal(host.state.items.length, 0)

  const session = {}
  let release
  const first = withSessionLock(session, undefined, async () => {
    await new Promise(resolve => { release = resolve })
    return 'first'
  })
  await new Promise(resolve => setImmediate(resolve))
  const controller2 = new AbortController()
  let secondRan = false
  const second = withSessionLock(session, controller2.signal, async () => {
    secondRan = true
    return 'second'
  })
  controller2.abort()
  release()
  assert.equal(await first, 'first')
  await assert.rejects(second, error => error.code === 'CANCELLED')
  assert.equal(secondRan, false)
})

test('concurrent same-base command writes serialize: the first wins and the stale second conflicts', async () => {
  const host = createHost()
  host.startRequest()
  const baseRev = host.state.rev
  const [first, second] = await Promise.all([
    host.command({ action: 'edit', opId: 'op-a', baseRev, value: { kind: 'goal', text: '目标 A' } }),
    host.command({ action: 'edit', opId: 'op-b', baseRev, value: { kind: 'goal', text: '目标 B' } }),
  ])
  const results = [first, second]
  assert.equal(results.filter(result => result.kind === 'success').length, 1)
  assert.equal(results.filter(result => result.kind === 'error').length, 1)
  assert.equal(results.find(result => result.kind === 'error').text, HOST_ERROR_TEXT.conflict)
  assert.equal(host.calls.injected.length, 1)
  assert.equal(host.state.items.length, 1)
  assert.equal(host.state.operations.length, 1)
})

test('command opId dedupe returns the original outcome; different payload reuse is rejected', async () => {
  const host = createHost()
  host.startRequest()
  const baseRev = host.state.rev
  const request = { action: 'edit', opId: 'op-same', baseRev, value: { kind: 'goal', text: '目标' } }
  const first = await host.command(request)
  assert.equal(first.kind, 'success')
  const second = await host.command(request)
  assert.equal(second.kind, 'success')
  assert.equal(host.calls.injected.length, 1)
  const reused = await host.command({ ...request, value: { kind: 'goal', text: '另一个目标' } })
  assert.deepEqual(reused, { kind: 'error', text: HOST_ERROR_TEXT.reused })
  assert.equal(host.calls.injected.length, 1)
  assert.equal(host.state.items[0].text, '目标')
})

test('resend refuses queued or already acknowledged receipts and succeeds only after removal', async () => {
  const host = createHost()
  host.startRequest()
  await host.command({ action: 'edit', opId: 'op-g', baseRev: host.state.rev, value: { kind: 'goal', text: '只交付方案' } })
  const first = host.calls.injected[0]
  assert.equal(host.state.receipt.phase, 'queued')
  assert.equal(host.agent.inbox.nextStep.some(message => message.id === first.id), true)
  const whileQueued = await host.command({ action: 'resend', opId: 'op-resend-1', baseRev: host.state.rev })
  assert.deepEqual(whileQueued, { kind: 'error', text: HOST_ERROR_TEXT.queued })
  assert.equal(host.calls.injected.length, 1)
  // Simulate an item removed before entering model input.
  host.agent.inbox.nextStep = []
  const resent = await host.command({ action: 'resend', opId: 'op-resend-2', baseRev: host.state.rev })
  assert.deepEqual(resent, { kind: 'success', text: 'Saved.' })
  assert.equal(host.calls.injected.length, 2)
  const second = host.calls.injected[1]
  assert.notEqual(second.id, first.id)
  assert.equal(second.source.changeId, first.source.changeId)
  assert.equal(second.source.request.action, 'resend')
  assert.equal(host.state.receipt.messageId, second.id)
  assert.equal(host.state.receipt.changeId, first.source.changeId)
  assert.equal(host.state.rev, first.source.baseRev + 1, 'resend keeps the business revision')
  // Replaying the same resend command while its new message is queued is idempotent.
  const replay = await host.command({ action: 'resend', opId: 'op-resend-2', baseRev: host.state.rev })
  assert.deepEqual(replay, { kind: 'success', text: 'Saved.' })
  assert.equal(host.calls.injected.length, 2)
  // After it enters model input, resend is blocked as in-progress; after ack, blocked too.
  host.deliver(second)
  assert.equal(host.state.receipt.phase, 'entered')
  const inProgress = await host.command({ action: 'resend', opId: 'op-resend-3', baseRev: host.state.rev })
  assert.equal(inProgress.kind, 'error')
  assert.equal(host.calls.injected.length, 2)
})

test('tool registration exposes only read/propose/ack/check with schema and guidance', () => {
  const host = createHost()
  const tool = host.toolDef
  assert.equal(tool.name, 'intent_alignment')
  assert.deepEqual(tool.parameters.properties.action.enum, ['read', 'propose', 'ack', 'check'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(tool.parameters.required.includes('action'), true)
  assert.equal(typeof tool.execute, 'function')
  assert.equal(typeof tool.output.schema, 'object')
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.output.presentationMeta, 'function')
  assert.match(tool.description, /User-only edits, confirmation, rejection, removal, undo, restart and mode switches are not available here/u)
  assert.equal(tool.guidance.order, 'TOOL_GOAL')
  assert.match(tool.guidance.text, /Skip intent_alignment for greetings/u)
  assert.match(tool.guidance.text, /Never present a guess/u)
  // Existing semantics stay while the first-draft rules are model-readable guidance.
  assert.match(tool.guidance.text, /check checkable facts first/u)
  assert.match(tool.guidance.text, /acknowledge that correction before proposing a new understanding/u)
  assert.match(tool.guidance.text, /A user edit to one item changes only that item: treat every other current item as still in force exactly as written/u)
  assert.match(tool.guidance.text, /Do not rewrite, tighten, reframe, or reformat any other item—including AI-draft boundaries or criteria—when acknowledging or applying the user's edit/u)
  assert.match(tool.guidance.text, /leave it untouched, do not call propose on it, and mention the suggestion in your reply for the user to decide/u)
  assert.match(tool.guidance.text, /Questioning modes: deep/u)
  assert.match(tool.guidance.text, /Confirming or editing items in the Intent-Router pane is not host tool approval/u)
  assert.match(tool.guidance.text, /in the same normal reply \(not a separate background turn\)/u)
  assert.match(tool.guidance.text, /call intent_alignment with action read and then call propose once\./u)
  assert.match(tool.guidance.text, /Build the first draft with exactly these separate roles: \(1\) goal = a concise name for the deliverable only/u)
  assert.match(tool.guidance.text, /never containing scope words like "只导出\.\.\.", constraints like "不含手机号" or "不写代码", format requests, or acceptance text/u)
  assert.match(tool.guidance.text, /before doing side-effectful work or giving the final deliverable/u)
  assert.match(tool.guidance.text, /\(2\) outcome = each positive scope or sub-result the deliverable covers/u)
  assert.match(tool.guidance.text, /\(3\) boundary = one item per explicit constraint, prohibition, or invariant, including prohibited data fields and actions/u)
  assert.match(tool.guidance.text, /\(4\) criterion = each acceptance check inferable from the request, phrased against "the current scope"/u)
  assert.match(tool.guidance.text, /Do not name checked\/selected rows, phone numbers, code, files, or sample counts in any criterion; use generic wording such as "the current scope", "the current field restrictions", or "the current delivery requirements"/u)
  assert.match(tool.guidance.text, /Classify by meaning: "export only checked rows" is a positive scope and therefore an outcome, not a boundary/u)
  assert.match(tool.guidance.text, /Every prohibition or exclusion—"no phone numbers", "exclude phone numbers", "omit X", "without Y", "do not include Z", "no code", "do not create files"—is always its own boundary item, never an outcome, never inside the goal, and not just mentioned in a criterion/u)
  assert.match(tool.guidance.text, /Never absorb a boundary into the goal or an outcome, never put scope inside a boundary/u)
  assert.match(tool.guidance.text, /never pack outcomes, boundaries or criteria into the goal text/u)
  assert.match(tool.guidance.text, /New items contain only kind and text—never your own id; use id only to patch an existing item from read, and patch that item instead of adding a duplicate/u)
  assert.match(tool.guidance.text, /never invent details/u)
  assert.match(tool.guidance.text, /still record a clear goal if no outcome, boundary, or criterion is known yet/u)
  assert.match(tool.guidance.text, /goal "给订单页出导出方案"/u)
  assert.match(tool.guidance.text, /two separate boundary items "不含手机号" and "不写代码"/u)
  assert.match(tool.guidance.text, /When only the scope changes later, patch just that outcome and keep the criterion phrased against the current scope/u)
  assert.match(tool.guidance.text, /background or teammate messages/u)
  assert.match(tool.guidance.text, /skip first creation/u)
  assert.match(tool.guidance.text, /explicit goal item and omit its source field/u)
  assert.match(tool.guidance.text, /ai-authored, unlocked and unconfirmed/u)
  assert.match(tool.guidance.text, /call read again only to verify that it took effect/u)
  assert.match(tool.guidance.text, /do not claim it is recorded based on the tool confirmation wording alone/u)
  assert.match(tool.guidance.text, /criterionId \(the current criterion item id from read\), result \("met", "missed", or "unverified"\), and concrete evidence/u)
  assert.match(tool.guidance.text, /do not invent other field names such as criterion, itemId, or status/u)
  assert.match(tool.guidance.text, /re-read at most once/u)
  assert.match(tool.guidance.text, /retry propose at most once only if that re-read shows no goal and the task is still the same clear one/u)
  assert.match(tool.guidance.text, /stop first creation immediately/u)
  assert.match(tool.guidance.text, /do not automatically wake the model or inject a new turn/u)
  assert.match(tool.guidance.text, /do not alter existing data/u)
  assert.match(tool.guidance.text, /not yet recorded/u)
  assert.match(tool.guidance.text, /enter it manually/u)
  assert.match(tool.guidance.text, /do not continue any action that awaits a necessary decision/u)
  // The tool surface itself stays unchanged: same parameters and no new action or fields.
  assert.deepEqual(Object.keys(tool.parameters.properties), ['action', 'baseRev', 'contentRev', 'changeId', 'impact', 'items', 'checks'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal(Object.hasOwn(tool.parameters.properties, 'opId'), false)
  // No user-only action is accepted through the tool.
  for (const action of ['edit', 'confirm', 'reject', 'accept', 'remove', 'undo', 'restart', 'mode', 'resend']) {
    assert.equal(tool.parameters.properties.action.enum.includes(action), false)
  }
})

test('tool read is side-effect-free and returns effective constraints and versions without internals', async () => {
  const host = createHost()
  host.startRequest()
  await host.command({ action: 'edit', opId: 'op-g', baseRev: host.state.rev, value: { kind: 'goal', text: '只交付方案' } })
  const before = host.state
  const seqBefore = host.seq
  const result = await host.tool({ action: 'read' })
  assert.equal(result.ok, true)
  assert.equal(result.value.meta, undefined)
  const payload = JSON.parse(result.value.message)
  assert.equal(payload.mode, 'balance')
  assert.equal(payload.rev, before.rev)
  assert.equal(payload.contentRev, before.contentRev)
  assert.equal(payload.hasRequest, true)
  assert.equal(payload.latestChangeId, before.receipt.changeId)
  assert.equal(payload.items.length, 1)
  assert.equal(payload.items[0].text, '只交付方案')
  assert.equal(payload.proposals.length, 0)
  assert.equal(payload.checks.length, 0)
  assert.equal(payload.receipt.phase, 'queued')
  assert.equal('operations' in payload, false)
  assert.equal('pendingCalls' in payload, false)
  assert.equal('history' in payload, false)
  assert.equal(payload.receipt.messageId, undefined)
  assert.equal(host.state, before, 'read does not mutate state')
  assert.equal(host.seq, seqBefore + 2, 'only the call/result log pair is appended')
})

test('tool propose writes a structured post marker and duplicate calls are idempotent', async () => {
  const host = createHost()
  host.startRequest()
  const args = {
    action: 'propose', baseRev: host.state.rev, items: [{ kind: 'goal', text: '只交付方案' }, { kind: 'boundary', text: '不含手机号' }],
  }
  const result = await host.tool(args, { callId: 'call-propose-1' })
  assert.equal(result.ok, true)
  assert.match(result.value.message, /Submitted understanding/u)
  assert.equal(result.value.meta.type, 'intent-router/post')
  assert.equal(result.value.meta.version, 1)
  assert.equal(result.value.meta.callId, 'call-propose-1')
  assert.equal(result.value.meta.action, 'propose')
  assert.equal(result.value.meta.baseRev, args.baseRev)
  assert.equal(result.value.meta.contentRev, 1)
  assert.equal(host.state.items.length, 2)
  assert.equal(host.state.items[0].source, 'ai')
  assert.equal(host.state.items[0].locked, false)
  assert.equal(host.calls.injected.length, 0)
  assert.equal(host.calls.steered.length, 0)
  const before = host.state
  const duplicate = await host.tool(args, { callId: 'call-propose-1' })
  assert.equal(duplicate.ok, true)
  assert.match(duplicate.value.message, /Submitted understanding/u)
  assert.equal(duplicate.value.meta, undefined)
  assert.equal(JSON.stringify(host.state), JSON.stringify(before))
  // Different arguments with the same call id are rejected.
  const reused = await host.tool({ ...args, items: [{ kind: 'boundary', text: '另一条' }] }, { callId: 'call-propose-1' })
  assert.equal(reused.ok, false)
  assert.match(reused.error.message, /different arguments/u)
  validate(host.state)
})

// The tests below drive the registered tool through the in-memory createHost fixture.
// They verify what the host records and returns for the call sequences the guidance
// asks the model to follow. They are not a real-model evaluation and do not prove
// that a model follows the guidance.
test('a guided first draft records separated items as ai, unlocked and unconfirmed, and a read verifies it', async () => {
  const host = createHost()
  const request = '给订单页做一份导出方案，只导出勾选行，不含手机号，不写代码'
  host.startRequest(request)
  const firstRead = await host.tool({ action: 'read' })
  assert.equal(firstRead.ok, true)
  const seen = JSON.parse(firstRead.value.message)
  assert.equal(seen.hasRequest, true)
  assert.deepEqual(seen.items, [])
  const draftItems = [
    { kind: 'goal', text: '给订单页出导出方案' },
    { kind: 'outcome', text: '只导出勾选行' },
    { kind: 'boundary', text: '不含手机号' },
    { kind: 'boundary', text: '不写代码' },
    { kind: 'criterion', text: '用样例核对当前导出范围和列是否符合要求' },
  ]
  const proposed = await host.tool({ action: 'propose', baseRev: seen.rev, items: draftItems }, { callId: 'call-first-draft' })
  assert.equal(proposed.ok, true)
  assert.equal(proposed.value.meta.type, 'intent-router/post')
  assert.equal(proposed.value.meta.action, 'propose')
  assert.equal(host.calls.injected.length, 0)
  assert.equal(host.calls.steered.length, 0)
  validate(host.state)
  const items = host.state.items
  assert.deepEqual(items.map(item => item.kind), ['goal', 'outcome', 'boundary', 'boundary', 'criterion'])
  assert.deepEqual(items.map(item => item.text), draftItems.map(item => item.text))
  assert.equal(items.filter(item => item.kind === 'goal').length, 1, 'the explicit goal is used instead of the first-message fallback')
  const goal = items.find(item => item.kind === 'goal')
  assert.notEqual(goal.text, host.state.requestRef.text)
  assert.equal(goal.parentId, undefined)
  assert.doesNotMatch(goal.text, /只导出勾选行|不含手机号|不写代码|样例核对/u)
  for (const item of items) {
    assert.equal(item.source, 'ai')
    assert.equal(item.locked, false)
    assert.equal(item.rev, 1)
    assert.equal(Object.hasOwn(item, 'ref'), false)
  }
  assert.equal(items.find(item => item.kind === 'outcome').parentId, goal.id)
  assert.equal(host.state.proposals.length, 0)
  assert.equal(host.state.checks.length, 0)
  assert.equal(host.state.receipt, undefined, 'an AI draft is neither user-confirmed nor a correction receipt')
  assert.equal(host.state.operations.length, 1)
  assert.equal(host.state.operations[0].actor, 'ai')
  assert.equal(host.state.requestRef.text, request, 'the raw first message remains only the request record')
  // Success is verified by reading again, not by the confirmation text alone.
  const stateBeforeVerify = host.state
  const verified = await host.tool({ action: 'read' })
  assert.equal(verified.ok, true)
  const payload = JSON.parse(verified.value.message)
  assert.deepEqual(payload.items.map(item => item.kind), draftItems.map(item => item.kind))
  assert.deepEqual(payload.items.map(item => item.text), draftItems.map(item => item.text))
  assert.equal(payload.items.every(item => item.source === 'ai' && item.locked === false), true)
  assert.equal(payload.proposals.length, 0)
  assert.equal(payload.checks.length, 0)
  assert.equal(payload.receipt, null)
  assert.equal(host.state, stateBeforeVerify, 'the verification read does not change state')
})

test('a clear task with no stated outcome, boundary or criterion still records a goal-only draft', async () => {
  const host = createHost()
  host.startRequest('给订单页做一份导出方案')
  const firstRead = JSON.parse((await host.tool({ action: 'read' })).value.message)
  const proposed = await host.tool({
    action: 'propose', baseRev: firstRead.rev, items: [{ kind: 'goal', text: '给订单页出导出方案' }],
  }, { callId: 'call-goal-only' })
  assert.equal(proposed.ok, true)
  validate(host.state)
  assert.equal(host.state.items.length, 1)
  assert.equal(host.state.items[0].kind, 'goal')
  assert.equal(host.state.items[0].text, '给订单页出导出方案')
  assert.equal(host.state.items[0].source, 'ai')
  assert.equal(host.state.items[0].locked, false)
  assert.equal(host.state.proposals.length, 0)
  assert.equal(host.state.receipt, undefined)
  const verified = JSON.parse((await host.tool({ action: 'read' })).value.message)
  assert.deepEqual(verified.items, host.state.items)
})

test('read detects a user-written goal, first creation is skipped, and later goal changes stay pending proposals', async () => {
  const host = createHost()
  host.startRequest('给订单页做一份导出方案，只导出勾选行，不含手机号，不写代码')
  const saved = await host.command({
    action: 'edit', opId: 'op-user-goal', baseRev: host.state.rev, value: { kind: 'goal', text: '用户先写下的目标' },
  })
  assert.equal(saved.kind, 'success')
  const beforeRead = host.state
  const firstRead = await host.tool({ action: 'read' })
  const seen = JSON.parse(firstRead.value.message)
  assert.equal(seen.items.length, 1)
  assert.equal(seen.items[0].kind, 'goal')
  assert.equal(seen.items[0].text, '用户先写下的目标')
  assert.equal(seen.items[0].source, 'confirmed')
  assert.equal(seen.items[0].locked, true)
  assert.equal(host.state, beforeRead, 'reading an existing goal neither duplicates nor rewrites it')
  // A guided model skips first creation here. A later task change remains a proposal and never overwrites the goal.
  const goalId = seen.items[0].id
  const proposed = await host.tool({
    action: 'propose', baseRev: seen.rev, items: [{ id: goalId, text: '改成导出筛选出的订单' }],
  }, { callId: 'call-goal-change' })
  assert.equal(proposed.ok, true)
  assert.equal(host.state.items.length, 1)
  assert.equal(host.state.items[0].text, '用户先写下的目标')
  assert.equal(host.state.items[0].source, 'confirmed')
  assert.equal(host.state.items[0].locked, true)
  assert.equal(host.state.proposals.length, 1)
  assert.equal(host.state.proposals[0].itemId, goalId)
  assert.equal(host.state.proposals[0].before, '用户先写下的目标')
  assert.equal(host.state.proposals[0].after, '改成导出筛选出的订单')
  const reread = JSON.parse((await host.tool({ action: 'read' })).value.message)
  assert.equal(reread.items[0].text, '用户先写下的目标')
  assert.equal(reread.proposals.length, 1)
  validate(host.state)
})

test('a non-conflict propose failure leaves the draft unrecorded without auto-waking, and manual entry still works', async () => {
  const host = createHost()
  host.startRequest('给订单页做一份导出方案，只导出勾选行，不含手机号，不写代码')
  const firstRead = JSON.parse((await host.tool({ action: 'read' })).value.message)
  const stateBeforeFailure = JSON.stringify(host.state)
  const seqBeforeFailure = host.seq
  const inboxBefore = { nextStep: host.agent.inbox.nextStep.length, nextTurn: host.agent.inbox.nextTurn.length }
  const failedItems = [
    { kind: 'goal', text: '给订单页出导出方案' },
    { kind: 'outcome', text: '只导出勾选行' },
    { kind: 'boundary', text: '不含手机号' },
    { kind: 'boundary', text: '不含手机号' },
  ]
  const failed = await host.tool({ action: 'propose', baseRev: firstRead.rev, items: failedItems }, { callId: 'call-bad-draft' })
  assert.equal(failed.ok, false)
  assert.match(failed.error.message, /An equivalent item already exists/u)
  assert.equal(JSON.stringify(host.state), stateBeforeFailure, 'the failed propose leaves intent data untouched')
  assert.equal(host.state.items.length, 0)
  assert.equal(host.state.operations.length, 0)
  assert.equal(host.calls.injected.length, 0)
  assert.equal(host.calls.steered.length, 0)
  assert.deepEqual(
    { nextStep: host.agent.inbox.nextStep.length, nextTurn: host.agent.inbox.nextTurn.length },
    inboxBefore,
    'no new turn or queued message is created',
  )
  assert.equal(host.seq, seqBeforeFailure + 2, 'only the failed call/result log pair is appended')
  // What the model should say is not observable here; the fixture proves the host keeps the draft unrecorded and quiet.
  const reread = await host.tool({ action: 'read' })
  const payload = JSON.parse(reread.value.message)
  assert.deepEqual(payload.items, [])
  assert.equal(payload.receipt, null)
  assert.equal(payload.proposals.length, 0)
  // The existing human command can still record the goal by hand.
  const manual = await host.command({
    action: 'edit', opId: 'op-manual-goal', baseRev: host.state.rev, value: { kind: 'goal', text: '手工填写的目标' },
  })
  assert.equal(manual.kind, 'success')
  assert.equal(host.state.items.length, 1)
  assert.equal(host.state.items[0].text, '手工填写的目标')
  assert.equal(host.state.items[0].source, 'confirmed')
  assert.equal(host.state.items[0].locked, true)
  validate(host.state)
})

test('a stale first draft is retried once after one re-read when no goal appeared and the task is unchanged', async () => {
  const host = createHost()
  host.startRequest('给订单页做一份导出方案，只导出勾选行，不含手机号，不写代码')
  const firstRead = JSON.parse((await host.tool({ action: 'read' })).value.message)
  assert.deepEqual(firstRead.items, [])
  // A concurrent human change bumps rev without creating a goal.
  const modeChanged = await host.command({ action: 'mode', opId: 'op-mode-race', baseRev: host.state.rev, value: 'deep' })
  assert.equal(modeChanged.kind, 'success')
  assert.equal(host.state.rev, firstRead.rev + 1)
  assert.deepEqual(host.state.items, [])
  const draftItems = [
    { kind: 'goal', text: '给订单页出导出方案' },
    { kind: 'outcome', text: '只导出勾选行' },
    { kind: 'boundary', text: '不含手机号' },
    { kind: 'boundary', text: '不写代码' },
    { kind: 'criterion', text: '用样例核对当前导出范围和列是否符合要求' },
  ]
  const stale = await host.tool({ action: 'propose', baseRev: firstRead.rev, items: draftItems }, { callId: 'call-stale-draft' })
  assert.equal(stale.ok, false)
  assert.match(stale.error.message, /Intent changed since it was read; call intent_alignment read and retry/u)
  assert.deepEqual(host.state.items, [])
  // Simulated guided sequence: one re-read confirms no goal and the same clear task, then one propose retry with the fresh rev.
  const secondRead = JSON.parse((await host.tool({ action: 'read' })).value.message)
  assert.equal(secondRead.rev, host.state.rev)
  assert.deepEqual(secondRead.items, [])
  assert.equal(secondRead.hasRequest, true)
  const retried = await host.tool({ action: 'propose', baseRev: secondRead.rev, items: draftItems }, { callId: 'call-retry-draft' })
  assert.equal(retried.ok, true)
  assert.equal(host.state.items.length, 5)
  const verified = JSON.parse((await host.tool({ action: 'read' })).value.message)
  assert.deepEqual(verified.items.map(item => item.kind), draftItems.map(item => item.kind))
  assert.deepEqual(verified.items.map(item => item.text), draftItems.map(item => item.text))
  assert.equal(verified.items.every(item => item.source === 'ai' && item.locked === false), true)
  assert.equal(verified.proposals.length, 0)
  assert.equal(verified.receipt, null)
  validate(host.state)
})

test('when a stale propose is followed by a re-read that shows a concurrent goal, first creation stops and that goal stays', async () => {
  const host = createHost()
  host.startRequest('给订单页做一份导出方案，只导出勾选行，不含手机号，不写代码')
  const firstRead = JSON.parse((await host.tool({ action: 'read' })).value.message)
  assert.deepEqual(firstRead.items, [])
  const concurrent = await host.tool({
    action: 'propose', baseRev: firstRead.rev, items: [{ kind: 'goal', text: '并发的目标' }],
  }, { callId: 'call-concurrent-draft' })
  assert.equal(concurrent.ok, true)
  const stale = await host.tool({
    action: 'propose', baseRev: firstRead.rev, items: [{ kind: 'goal', text: '迟到的目标' }],
  }, { callId: 'call-late-draft' })
  assert.equal(stale.ok, false)
  assert.match(stale.error.message, /Intent changed since it was read/u)
  // Simulated guided sequence: the single re-read now shows a goal, so no retry propose is issued.
  const reread = JSON.parse((await host.tool({ action: 'read' })).value.message)
  assert.equal(reread.items.length, 1)
  assert.equal(reread.items[0].text, '并发的目标')
  assert.equal(reread.items[0].source, 'ai')
  assert.equal(reread.items[0].locked, false)
  assert.equal(reread.proposals.length, 0)
  assert.equal(host.state.items.length, 1)
  assert.equal(host.state.items[0].text, '并发的目标')
  assert.equal(host.state.proposals.length, 0)
  assert.equal(host.calls.injected.length, 0)
  assert.equal(host.calls.steered.length, 0)
  validate(host.state)
})

test('tool ack requires entered delivery and matching changeId/contentRev, then updates only receipt', async () => {
  const host = createHost()
  host.startRequest()
  await host.command({ action: 'edit', opId: 'op-g', baseRev: host.state.rev, value: { kind: 'goal', text: '只交付方案' } })
  const message = host.calls.injected[0]
  const receipt = host.state.receipt
  const args = {
    action: 'ack', baseRev: host.state.rev, contentRev: host.state.contentRev,
    changeId: receipt.changeId, impact: 'stop implementation; keep the plan; existing draft is unaffected',
  }
  // Not yet entered: rejected and nothing changes.
  const before = host.state
  const early = await host.tool(args, { callId: 'call-ack-early' })
  assert.equal(early.ok, false)
  assert.match(early.error.message, /not entered model input/u)
  assert.equal(host.state.receipt.phase, 'queued')
  assert.equal(host.state.receipt.impact, undefined)
  assert.equal(host.state.rev, before.rev)
  // Deliver the injected message then acknowledge.
  host.deliver(message)
  assert.equal(host.state.receipt.phase, 'entered')
  const acked = await host.tool({ ...args, baseRev: host.state.rev }, { callId: 'call-ack-1' })
  assert.equal(acked.ok, true)
  assert.match(acked.value.message, /Submitted acknowledgment/u)
  assert.equal(acked.value.meta.action, 'ack')
  assert.equal(acked.value.meta.callId, 'call-ack-1')
  assert.equal(host.state.receipt.phase, 'acknowledged')
  assert.equal(host.state.receipt.impact, args.impact)
  assert.equal(host.state.contentRev, before.contentRev)
  assert.equal(host.state.rev, before.rev)
  // A late ack with the old changeId after a content edit is rejected.
  await host.command({ action: 'edit', opId: 'op-g2', baseRev: host.state.rev, itemId: host.state.items[0].id, value: '只交付方案，不写实现' })
  const changed = host.state
  const stale = await host.tool({
    ...args, baseRev: changed.rev, contentRev: changed.contentRev,
  }, { callId: 'call-ack-2' })
  assert.equal(stale.ok, false)
  assert.equal(host.state.receipt.phase, 'queued')
  assert.equal(host.state.receipt.changeId, changed.receipt.changeId)
})

test('tool check records evidence, downgrades missing evidence, and rejects old contentRev', async () => {
  const host = createHost()
  host.startRequest()
  await host.command({ action: 'edit', opId: 'op-g', baseRev: host.state.rev, value: { kind: 'goal', text: '导出方案' } })
  await host.command({ action: 'edit', opId: 'op-c', baseRev: host.state.rev, value: { kind: 'criterion', text: '导出样本不含手机号列' } })
  const criterion = host.state.items.find(item => item.kind === 'criterion')
  const checked = await host.tool({
    action: 'check', baseRev: host.state.rev, contentRev: host.state.contentRev,
    checks: [{ criterionId: criterion.id, result: 'met', evidence: 'file:export.csv column list has no phone' }],
  }, { callId: 'call-check-1' })
  assert.equal(checked.ok, true)
  assert.match(checked.value.message, /Submitted checks/u)
  assert.equal(checked.value.meta.action, 'check')
  assert.equal(host.state.checks[0].result, 'met')
  assert.equal(host.state.checks[0].revision, host.state.contentRev)
  assert.match(host.state.checks[0].evidence, /export\.csv/u)
  // Missing evidence downgrades to unverified instead of overclaiming.
  const downgraded = await host.tool({
    action: 'check', baseRev: host.state.rev, contentRev: host.state.contentRev,
    checks: [{ criterionId: criterion.id, result: 'missed' }],
  }, { callId: 'call-check-2' })
  assert.equal(downgraded.ok, true)
  assert.equal(host.state.checks[0].result, 'unverified')
  assert.equal(host.state.checks[0].evidence, undefined)
  // An old contentRev is rejected before logging a success.
  const stale = await host.tool({
    action: 'check', baseRev: host.state.rev, contentRev: host.state.contentRev - 1,
    checks: [{ criterionId: criterion.id, result: 'met', evidence: 'old' }],
  }, { callId: 'call-check-3' })
  assert.equal(stale.ok, false)
  assert.match(stale.error.message, /Content changed/u)
  assert.equal(host.state.checks[0].result, 'unverified')
})

test('tool and command authority checks reject subagents and missing root verification', async () => {
  const subHost = createHost({ rootOf: () => ({ id: 'parent-session' }) })
  subHost.startRequest()
  const read = await subHost.tool({ action: 'read' }, { log: false })
  assert.equal(read.ok, false)
  assert.match(read.error.message, /cannot change intent/u)
  const write = await subHost.tool({ action: 'propose', baseRev: subHost.state.rev, items: [{ kind: 'goal', text: 'x' }] }, { log: false })
  assert.equal(write.ok, false)
  assert.match(write.error.message, /cannot change intent/u)
  assert.equal(subHost.state.items.length, 0)
  const missing = createHost({ subagents: 'missing' })
  missing.startRequest()
  const unavailable = await missing.tool({ action: 'read' }, { log: false })
  assert.equal(unavailable.ok, false)
})

test('tool ignores signals that abort before a write and hides opId from its parameters', async () => {
  const host = createHost()
  host.startRequest()
  const controller = new AbortController()
  controller.abort()
  const result = await host.tool({
    action: 'propose', baseRev: host.state.rev, items: [{ kind: 'goal', text: 'x' }],
  }, { signal: controller.signal, log: false })
  assert.equal(result.ok, false)
  assert.match(result.error.message, /cancelled/u)
  assert.equal(host.state.items.length, 0)
  const before = JSON.stringify(host.state)
  const forbidden = await host.tool({ action: 'edit', baseRev: host.state.rev, value: 'x' }, { log: false })
  assert.equal(forbidden.ok, false)
  assert.equal(JSON.stringify(host.state), before)
  const injectedOpId = await host.tool({ action: 'propose', baseRev: host.state.rev, items: [], opId: 'forged' }, { log: false })
  assert.equal(injectedOpId.ok, false)
  assert.equal(Object.hasOwn(host.toolDef.parameters.properties, 'opId'), false)
  await assert.rejects(
    toolDefCheck(host),
    /requires a session/u,
  )
})

function toolDefCheck(host) {
  return host.toolDef.execute({ action: 'read' }, { callId: 'c', signal: new AbortController().signal })
}

test('index.apply awaits projection registration before exposing command and tool', async () => {
  assert.equal(pluginName, 'dsh-intent-router')
  assert.deepEqual(hostInject, ['sessionProjections', 'commands', 'tools'])
  const logs = []
  const makeCtx = (missing) => {
    const handle = { stateOf: () => createEmptyState() }
    const services = {
      sessionProjections: {
        async register() {
          logs.push('projection-start')
          await new Promise(resolve => setImmediate(resolve))
          logs.push('projection-done')
          return handle
        },
      },
      commands: {
        register() { logs.push('command'); return () => {} },
      },
      tools: {
        register() { logs.push('tool'); return () => {} },
      },
    }
    const commands = services.commands
    const tools = services.tools
    if (missing === 'tools') delete services.tools
    const disposers = []
    return {
      commands,
      tools,
      get(serviceName) { return services[serviceName] },
      effect(run) {
        const disposer = run()
        if (typeof disposer === 'function') disposers.push(disposer)
        return disposer
      },
      dispose() {
        for (const disposer of disposers.reverse()) disposer()
        disposers.length = 0
      },
    }
  }
  const ctx = makeCtx()
  await applyPlugin(ctx)
  assert.deepEqual(logs, ['projection-start', 'projection-done', 'command', 'tool'])
  await applyPlugin(ctx)
  assert.deepEqual(logs, ['projection-start', 'projection-done', 'command', 'tool'], 'same instance registers once')
  const other = makeCtx()
  await applyPlugin(other)
  assert.deepEqual(logs, ['projection-start', 'projection-done', 'command', 'tool', 'projection-start', 'projection-done', 'command', 'tool'])
  const beforeReload = logs.length
  ctx.dispose()
  await applyPlugin(ctx)
  assert.deepEqual(logs.slice(beforeReload), ['projection-start', 'projection-done', 'command', 'tool'], 'unload releases the lifetime guard for a clean re-register')
  const missing = makeCtx('tools')
  await assert.rejects(() => applyPlugin(missing), /requires sessionProjections, commands, and tools services/u)
  assert.deepEqual(logs.slice(beforeReload + 4), [], 'a failed registration exposes no command or tool')
})
