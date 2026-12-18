import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8')
const exists = relative => fs.existsSync(path.join(root, relative))
const plain = value => JSON.parse(JSON.stringify(value))

function loadClientModule(innerWidth = 1200, reactImpl) {
  const source = read('client.js')
  let loaded
  const sandbox = {
    window: {
      innerWidth,
      __ModuleLoader__: {
        load(definition) { loaded = definition },
      },
    },
    console,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  const React = reactImpl ?? {
    createElement() {},
    useState() {},
    useEffect() {},
    useRef() {},
    useMemo() {},
    useCallback() {},
    useId() { return ':r0:' },
    Fragment: 'Fragment',
  }
  const module = loaded.factory(name => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  return { id: loaded.id, module }
}

function observable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot() { return value },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) listener()
    },
    listeners,
  }
}

function createClientRuntime(options = {}) {
  const innerWidth = options.innerWidth ?? 1200
  const { id, module } = loadClientModule(innerWidth, options.react)
  const registrations = []
  const tabTypes = []
  const localeDictionaries = {}
  const cleanups = []
  const remoteCalls = []
  const remoteCommands = options.remote === 'missing' ? undefined : {
    async execute(sessionId, line, attachments) {
      remoteCalls.push({ sessionId, line, attachments })
      return options.remoteResponse
        ?? { ok: true, value: { commandId: 'cmd', result: { kind: 'success', text: 'Saved.' } } }
    },
  }
  const remote = remoteCommands === undefined
    ? undefined
    : (options.namespaceOnly === true ? {} : { commands: remoteCommands })
  const sidebar = {
    mounted: observable(undefined),
    openTabs: observable([]),
    expanded: false,
    fullscreen: false,
    openTabInThrows: options.openTabInThrows ?? false,
    openTabsBySession: new Map(),
    opened: [],
    isExpanded() { return this.expanded },
    isFullscreen() { return this.fullscreen },
    tabsIn(sessionId) { return this.openTabsBySession.get(sessionId) ?? [] },
    openTabIn(sessionId, kind) {
      this.opened.push({ mode: 'in', sessionId, kind })
      if (this.openTabInThrows) throw new Error('refused')
    },
    openTab(kind, opts) {
      this.opened.push({ mode: 'open', kind, opts })
      if (options.openTabThrows) throw new Error('unavailable')
    },
  }
  const faces = new Map()
  const bindings = new Map()
  const sessions = {
    list: observable({}),
    binding(sessionId) { return bindings.get(sessionId) },
  }
  function bindSession(sessionId, initialView) {
    const face = observable(initialView)
    faces.set(sessionId, face)
    bindings.set(sessionId, {
      session: {
        projections: {
          faceOf(key) {
            return key === 'intentRouter' ? faces.get(sessionId) : undefined
          },
        },
      },
    })
    sessions.list.set({ ...sessions.list.getSnapshot(), [sessionId]: true })
    return face
  }
  const slots = {
    inject(key, callback) {
      const result = callback()
      if (typeof result === 'function') cleanups.push(result)
      return result
    },
    register(definition, component) {
      const registration = { definition, component }
      registrations.push(registration)
      return () => {
        const index = registrations.indexOf(registration)
        if (index >= 0) registrations.splice(index, 1)
      }
    },
  }
  const services = {
    ...(options.noSidebar ? {} : {
      sidebarRight: sidebar,
      sidebarRightTabs: {
        register(definition) {
          tabTypes.push(definition)
          return () => {}
        },
      },
      sessions,
    }),
    ...(remote === undefined ? {} : { remote, 'remote.commands': remoteCommands }),
  }
  const locale = {
    bind() { return (key, params) => params === undefined ? key : key },
    register(namespace, dictionaries) {
      localeDictionaries[namespace] = dictionaries
      return () => {}
    },
  }
  const ctx = {
    locale,
    slots,
    get(name) { return services[name] },
    effect(run) {
      const dispose = run()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    inject(dependencies, callback) {
      if (dependencies.every(name => name === 'slots' || name === 'locale' || services[name] !== undefined)) {
        const scope = {
          get(name) { return services[name] },
          locale,
          slots,
          effect(run) {
            const dispose = run()
            if (typeof dispose === 'function') cleanups.push(dispose)
            return dispose
          },
        }
        callback(scope)
      }
    },
  }
  module.apply(ctx)
  const dock = registrations.find(entry => entry.definition.name === 'conversation.input.dock')
  const panel = registrations.find(entry => entry.definition.name === 'sidebar.right.pane.tab')
  return {
    id, module, ctx, sidebar, sessions, faces, bindSession, registrations,
    tabTypes, localeDictionaries, remoteCalls, cleanups, dock, panel,
    dockInjected: sessionId => dock.definition.inject(sessionId),
    panelInjected: sessionId => {
      if (panel === undefined) throw new Error('no sidebar panel registration')
      return panel.definition.inject(sessionId)
    },
    dispose() {
      for (const cleanup of cleanups.reverse()) {
        try { cleanup() } catch { /* disposable resources are best-effort in this test harness */ }
      }
    },
  }
}

test('manifest, patch, exports, files and icon form a local DSH bundle', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.name, 'dsh-myintent')
  assert.equal(pkg.version, '2.0.0')
  assert.equal(Object.hasOwn(pkg, 'private'), false)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.deepEqual(pkg.repository, { type: 'git', url: 'git+https://github.com/angel291592/dsh-myintent.git' })
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.2')
  assert.equal(pkg.description, 'See and correct the AI’s understanding during long conversations, then check results against the same intent.')
  assert.equal(pkg.dependencies, undefined)
  assert.equal(pkg.peerDependencies, undefined)
  assert.equal(pkg.scripts, undefined)
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.deepEqual(pkg.dsh.bundle, { patch: './cordis.patch.yml' })
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.deepEqual(pkg.dsh.client.inject, ['@deepseek-ai/dsh-client-ui-conversation'])
  const expectedFiles = ['index.js', 'client.js', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg']
  assert.deepEqual(pkg.files, expectedFiles)
  for (const entry of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'src/contract.js', 'src/projection.js', 'src/commands.js', 'src/tool.js', 'locale/en.json', 'locale/zh.json']) {
    assert.equal(exists(entry), true, entry)
  }
  assert.equal(pkg.files.some(entry => entry.startsWith('docs') || entry.startsWith('evals') || entry.startsWith('test')), false)
  const patch = read('cordis.patch.yml')
  assert.match(patch, /^\s*-\s*insert:/mu)
  assert.match(patch, /id:\s*dsh-myintent/u)
  assert.match(patch, /name:\s*dsh-myintent/u)
  const svg = read('icon.svg')
  assert.match(svg, /<svg[^>]*width="36"[^>]*height="36"[^>]*viewBox="0 0 36 36"/u)
  assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/u)
  assert.doesNotMatch(svg, /<script|<style|<image|<text|<foreignObject|on[a-z]+=|href=/iu)
  assert.ok(Buffer.byteLength(svg) < 256 * 1024)
  assert.equal(read('index.js').includes("inject = ['sessionProjections', 'commands', 'tools']"), true)
})

test('locale resources are bilingual, user-facing only, and icon/detail conventions hold', () => {
  const zh = JSON.parse(read('locale/zh.json'))
  const en = JSON.parse(read('locale/en.json'))
  assert.equal(zh.meta.title, 'dsh-myintent')
  assert.equal(zh.meta.description, '在长对话中看清并修正 AI 对任务的理解，再用同一份意图核对交付。')
  assert.equal(en.meta.title, 'dsh-myintent')
  assert.equal(en.meta.description, 'See and correct the AI’s understanding during long conversations, then check results against the same intent.')
  assert.deepEqual(Object.keys(zh.meta).sort(), ['description', 'title'])
  assert.deepEqual(Object.keys(en.meta).sort(), ['description', 'title'])
  assert.equal(zh.meta.title.includes('Intent-Router'), false)
  assert.equal(en.meta.title.includes('Intent-Router'), false)
  // The plugin-only package README is bilingual, avoids the old Skill install, and keeps the public boundary.
  assert.equal(exists('docs/npm/README.md'), true)
  const npmReadme = read('docs/npm/README.md')
  assert.match(npmReadme, /^\*\*Many turns in, do you still know what the AI thinks you want\?\*\*$/mu)
  assert.match(npmReadme, /^\*\*聊了几十轮，你还知道 AI 以为你要什么吗？\*\*$/mu)
  assert.equal(npmReadme.includes(zh.meta.description), true)
  assert.equal(npmReadme.includes(en.meta.description), true)
  assert.equal(npmReadme.includes('看见 AI 已记录的子目标、边界和完成标准。哪里理解偏了，直接改那一条；哪里想清楚了，就补进去。持续维护同一份意图，帮 AI 跟上你的决定、少猜少返工，再用它核对交付。'), true)
  assert.equal(npmReadme.includes('See the outcomes, boundaries, and definition of done the AI has recorded. Correct what it got wrong and add what you’ve figured out. Keep one intent up to date to help AI follow your decisions, reduce guesswork and rework, and check the result against it.'), true)
  assert.equal(npmReadme.includes('**AI 核对不等于你的验收：插件不替你跑测试，重要事实仍要查原始资料。**'), true)
  assert.equal(npmReadme.includes('**An AI check isn’t your acceptance: the plugin doesn’t run your tests, and important facts still need verification at the source.**'), true)
  assert.equal(npmReadme.includes('npx skills add'), false)
  assert.equal(npmReadme.includes('# dsh-myintent'), true)
  assert.equal(npmReadme.includes('dsh plugin --profile <profile> add dsh-myintent@2.0.0'), true)
  assert.equal(npmReadme.includes('dsh plugin --profile <profile> remove dsh-intent-router'), true)
  assert.equal(npmReadme.includes('dsh plugin --profile <配置名> remove dsh-intent-router'), true)
  assert.equal(npmReadme.includes('dsh plugin --profile <配置名> add dsh-myintent@2.0.0'), true)
  assert.equal(npmReadme.includes('empty.waitingBody'), false)
  assert.equal(npmReadme.includes('AI将在行动开始的数分钟内输出对你意图的理解'), true)
  assert.equal(npmReadme.includes('Within a few minutes of the action starting, the AI will output its understanding of your intent'), true)
  assert.doesNotMatch(npmReadme, /尚未记录意图|不假装正在总结|No intent recorded yet/u)
  const client = read('client.js')
  assert.doesNotMatch(client, /Intent-Router|dsh-intent-router/u)
  assert.equal((client.match(/title: 'dsh-myintent'/gu) ?? []).length, 2)
  assert.match(client, /subtitle: '看清 AI 理解的目标和边界，随时纠正并核对结果'/u)
  assert.doesNotMatch(client, /dangerouslySetInnerHTML|innerHTML\s*=|eval\(|new Function/iu)
  const requires = [...client.matchAll(/require\(([^)]+)\)/gu)].map(match => match[1].trim())
  assert.deepEqual(requires, ["'react'"], 'only React is required; no Harness package is imported')
  assert.match(client, /window\.__ModuleLoader__\.load\(\{\s*id: 'dsh-myintent'/u)
  assert.match(client, /focus-visible/u)
  assert.match(client, /prefers-reduced-motion/u)
  assert.match(client, /aria-live/u)
  assert.match(client, /role: 'radiogroup'/u)
  assert.doesNotMatch(client, /--dsw-alias-[a-z0-9-]+:\s*#/u)
})

test('client dictionaries have parity, correct labels, and no internal implementation terms', () => {
  const runtime = createClientRuntime()
  assert.equal(runtime.id, 'dsh-myintent')
  assert.deepEqual(plain(runtime.module.inject), ['slots', 'locale'])
  const dicts = runtime.localeDictionaries.intentRouter
  assert.deepEqual(Object.keys(dicts).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())
  assert.equal(dicts.zh.title, 'dsh-myintent')
  assert.equal(dicts.en.title, 'dsh-myintent')
  assert.equal(dicts.zh['mode.deep'], '深问')
  assert.equal(dicts.zh['mode.balance'], '平衡')
  assert.equal(dicts.zh['mode.low'], '少问')
  assert.equal(dicts.zh.sessionOnly, '仅本会话 · 从 AI 下一步起')
  assert.equal(dicts.zh.startAfterChat, '开始对话后可切换')
  assert.equal(dicts.zh['editor.save'], '保存并纠正')
  assert.equal(dicts.en['editor.save'], 'Save and correct')
  for (const [locale, dict] of Object.entries(dicts)) {
    for (const [key, value] of Object.entries(dict)) {
      assert.equal(typeof value, 'string', `${locale}.${key}`)
      assert.ok(value.trim().length > 0, `${locale}.${key}`)
      assert.doesNotMatch(value, /deepseek|openai|claude|anthropic|changeId|contentRev|baseRev|messageId|operations|pendingCalls|dsh-session/iu, `${locale}.${key}`)
    }
  }
  // The metadata copy and in-app title agree on the product name.
  assert.equal(JSON.parse(read('locale/zh.json')).meta.title, dicts.zh.title)
})

test('client registers dock entry at order 30, panel body keyed by tab id, and one tab type', () => {
  const runtime = createClientRuntime()
  assert.deepEqual(plain(runtime.module.inject), ['slots', 'locale'])
  assert.equal(runtime.dock.definition.name, 'conversation.input.dock')
  assert.equal(runtime.dock.definition.id, 'dsh-myintent')
  assert.equal(runtime.dock.definition.order, 30)
  assert.equal(runtime.dock.definition.locale, 'intentRouter')
  assert.equal(runtime.panel.definition.name, 'sidebar.right.pane.tab')
  assert.equal(runtime.panel.definition.key, 'dsh-myintent')
  assert.equal(runtime.panel.definition.locale, 'intentRouter')
  assert.equal(runtime.tabTypes.length, 1)
  assert.equal(runtime.tabTypes[0].id, 'dsh-myintent')
  assert.equal(runtime.tabTypes[0].kind, 'intent-router')
  assert.equal(runtime.tabTypes[0].priority, 'extension')
  assert.equal(typeof runtime.tabTypes[0].title, 'function')
  assert.equal(runtime.tabTypes[0].title(), 'title')
  // Dock and panel share one injected send that executes the host command.
  const dock = runtime.dockInjected('session-1')
  const panel = runtime.panelInjected('session-1')
  assert.equal(typeof dock.send, 'function')
  assert.equal(typeof dock.openManual, 'function')
  assert.equal(typeof dock.closeInline, 'function')
  assert.equal(typeof panel.visibility.enterPane, 'function')
  assert.equal(typeof panel.reportSidebarState, 'function')
  const visible = dock.hooks.paneVisible
  assert.equal(visible.getSnapshot(), false)
  panel.visibility.enterPane('session-1')
  assert.equal(visible.getSnapshot(), true)
  panel.visibility.leavePane('session-1')
  assert.equal(visible.getSnapshot(), false)
  const inline = dock.hooks.inlineOpen
  assert.equal(inline.getSnapshot(), false)
})

test('dock send maps success and all error categories without exposing raw host text', async () => {
  const runtime = createClientRuntime({
    remoteResponse: { ok: true, value: { commandId: 'c1', result: { kind: 'success', text: 'Saved.' } } },
  })
  const dock = runtime.dockInjected('session-1')
  const payload = { action: 'mode', opId: 'op-1', baseRev: 0, value: 'deep' }
  const ok = await dock.send(payload)
  assert.equal(ok.ok, true)
  assert.equal(runtime.remoteCalls.length, 1)
  assert.equal(runtime.remoteCalls[0].sessionId, 'session-1')
  assert.equal(runtime.remoteCalls[0].attachments.length, 0)
  assert.match(runtime.remoteCalls[0].line, /^\/ir-intent /u)
  assert.deepEqual(JSON.parse(runtime.remoteCalls[0].line.slice('/ir-intent '.length)), payload)
  const cases = [
    ['Content changed; compare and save again.', 'conflict'],
    ['This session cannot change intent right now.', 'permission'],
    ['The intent request is invalid.', 'input'],
    ['An equivalent requirement already exists; edit the existing item.', 'duplicate'],
    ['That requirement is no longer there; refresh and try again.', 'notFound'],
    ['Resolve the pending difference for this item first.', 'pending'],
    ['That operation id was already used with different content.', 'reused'],
    ['That change is still queued; it was not sent again.', 'queued'],
    ['The operation was cancelled.', 'cancelled'],
  ]
  for (const [text, category] of cases) {
    const host = createClientRuntime({
      remoteResponse: { ok: true, value: { commandId: 'c', result: { kind: 'error', text } } },
    })
    const result = await host.dockInjected('session-1').send(payload)
    assert.deepEqual(plain(result), { ok: false, category }, text)
  }
  const unauthorized = createClientRuntime({
    remoteResponse: { ok: false, error: { code: 'UNAUTHORIZED', message: 'no' } },
  })
  assert.deepEqual(plain(await unauthorized.dockInjected('session-1').send(payload)), { ok: false, category: 'permission' })
  const unavailable = createClientRuntime({
    remoteResponse: { ok: false, error: { code: 'SESSION_NOT_FOUND', message: 'gone' } },
  })
  assert.deepEqual(plain(await unavailable.dockInjected('session-1').send(payload)), { ok: false, category: 'unavailable' })
  const throwing = createClientRuntime()
  throwing.ctx.get('remote').commands.execute = async () => { throw new Error('network down') }
  assert.deepEqual(plain(await throwing.dockInjected('session-1').send(payload)), { ok: false, category: 'send' })
  const missing = createClientRuntime({ remote: 'missing' })
  assert.deepEqual(plain(await missing.dockInjected('session-1').send(payload)), { ok: false, category: 'unavailable' })
  const namespaceOnly = createClientRuntime({
    namespaceOnly: true,
    remoteResponse: { ok: true, value: { commandId: 'c2', result: { kind: 'success', text: 'Saved.' } } },
  })
  assert.deepEqual(plain(await namespaceOnly.dockInjected('session-1').send(payload)), { ok: true, text: 'Saved.' })
})

test('manual open uses the right sidebar when foreground and falls back inline when unavailable', () => {
  const runtime = createClientRuntime({ innerWidth: 1300 })
  runtime.sidebar.mounted.set('session-1')
  const dock = runtime.dockInjected('session-1')
  runtime.sidebar.openTab = (kind, opts) => runtime.sidebar.opened.push({ mode: 'open', kind, opts })
  dock.openManual()
  assert.deepEqual(plain(runtime.sidebar.opened.at(-1)), { mode: 'open', kind: 'intent-router', opts: { revealIfOpened: true } })
  assert.equal(dock.hooks.inlineOpen.getSnapshot(), false)
  // Failure or a missing service falls back to the in-place body, then closes.
  runtime.sidebar.openTab = () => { throw new Error('tab type missing') }
  dock.openManual()
  assert.equal(dock.hooks.inlineOpen.getSnapshot(), true)
  dock.closeInline()
  assert.equal(dock.hooks.inlineOpen.getSnapshot(), false)
  // Background session never opens another session's sidebar.
  runtime.sidebar.mounted.set('session-2')
  runtime.sidebar.opened.length = 0
  dock.openManual()
  assert.equal(runtime.sidebar.opened.length, 0)
  assert.equal(dock.hooks.inlineOpen.getSnapshot(), true)
  // Seeing the real body clears the fallback record for that session.
  runtime.panelInjected('session-1').visibility.enterPane('session-1')
  assert.equal(dock.hooks.inlineOpen.getSnapshot(), false)
})

test('dock still registers and falls back inline when sidebar services are absent', () => {
  const runtime = createClientRuntime({ noSidebar: true, innerWidth: 1200 })
  assert.equal(runtime.registrations.length, 1)
  assert.equal(runtime.registrations[0].definition.name, 'conversation.input.dock')
  assert.equal(runtime.tabTypes.length, 0)
  const dock = runtime.dockInjected('session-1')
  dock.openManual()
  assert.equal(dock.hooks.inlineOpen.getSnapshot(), true)
  dock.closeInline()
  assert.equal(dock.hooks.inlineOpen.getSnapshot(), false)
})

test('auto-open fires once for a live first request on wide empty foreground and never for baselines', () => {
  const runtime = createClientRuntime({ innerWidth: 1200 })
  const face = runtime.bindSession('s1', { hasRequest: false, rev: 1 })
  runtime.sidebar.mounted.set('s1')
  assert.equal(runtime.sidebar.opened.length, 0)
  face.set({ hasRequest: true, rev: 2 })
  assert.deepEqual(runtime.sidebar.opened, [{ mode: 'in', sessionId: 's1', kind: 'intent-router' }])
  // Further updates do not reopen.
  face.set({ hasRequest: true, rev: 3, mode: 'deep' })
  assert.equal(runtime.sidebar.opened.length, 1)
  runtime.dispose()
})

test('auto-open does not fire for existing content (refresh/reopen) or when wide/empty conditions fail', () => {
  // Existing content at first valid snapshot is a baseline, not a live request.
  const reopened = createClientRuntime({ innerWidth: 1200 })
  reopened.bindSession('s1', { hasRequest: true, rev: 4 })
  reopened.sidebar.mounted.set('s1')
  assert.equal(reopened.sidebar.opened.length, 0)
  // Returning to a session whose request arrived while it was background also does not auto-open.
  const returning = createClientRuntime({ innerWidth: 1200 })
  const face = returning.bindSession('s1', { hasRequest: false, rev: 1 })
  returning.sidebar.mounted.set('s1')
  returning.sidebar.mounted.set('s2')
  face.set({ hasRequest: true, rev: 2 })
  returning.sidebar.mounted.set('s1')
  assert.equal(returning.sidebar.opened.length, 0)

  // Narrow viewport consumes the attempt; widening with more events never reopens.
  const narrow = createClientRuntime({ innerWidth: 900 })
  const narrowFace = narrow.bindSession('s1', { hasRequest: false, rev: 1 })
  narrow.sidebar.mounted.set('s1')
  narrowFace.set({ hasRequest: true, rev: 2 })
  assert.equal(narrow.sidebar.opened.length, 0)
  narrowFace.set({ hasRequest: true, rev: 3 })
  assert.equal(narrow.sidebar.opened.length, 0)

  // Another open tab or an expanded sidebar blocks the attempt permanently.
  const busy = createClientRuntime({ innerWidth: 1200 })
  const busyFace = busy.bindSession('s1', { hasRequest: false, rev: 1 })
  busy.sidebar.openTabsBySession.set('s1', [{ id: 'task' }])
  busy.sidebar.mounted.set('s1')
  busyFace.set({ hasRequest: true, rev: 2 })
  assert.equal(busy.sidebar.opened.length, 0)
  busy.sidebar.openTabsBySession.set('s1', [])
  busyFace.set({ hasRequest: true, rev: 3 })
  assert.equal(busy.sidebar.opened.length, 0)

  const expanded = createClientRuntime({ innerWidth: 1200 })
  const expandedFace = expanded.bindSession('s1', { hasRequest: false, rev: 1 })
  expanded.sidebar.expanded = true
  expanded.sidebar.mounted.set('s1')
  expandedFace.set({ hasRequest: true, rev: 2 })
  assert.equal(expanded.sidebar.opened.length, 0)
  expanded.sidebar.expanded = false
  expandedFace.set({ hasRequest: true, rev: 3 })
  assert.equal(expanded.sidebar.opened.length, 0)

  const fullscreen = createClientRuntime({ innerWidth: 1200 })
  const fullscreenFace = fullscreen.bindSession('s1', { hasRequest: false, rev: 1 })
  fullscreen.sidebar.fullscreen = true
  fullscreen.sidebar.mounted.set('s1')
  fullscreenFace.set({ hasRequest: true, rev: 2 })
  assert.equal(fullscreen.sidebar.opened.length, 0)
})

test('auto-open is suppressed when the session was observed expanded then collapsed first', () => {
  const runtime = createClientRuntime({ innerWidth: 1200 })
  const face = runtime.bindSession('s1', { hasRequest: false, rev: 1 })
  runtime.sidebar.mounted.set('s1')
  runtime.sidebar.expanded = true
  runtime.sidebar.openTabs.set([{ id: 'guide' }])
  runtime.sidebar.openTabsBySession.set('s1', [{ id: 'guide' }])
  runtime.sidebar.expanded = false
  runtime.sidebar.openTabsBySession.set('s1', [])
  runtime.sidebar.openTabs.set([])
  face.set({ hasRequest: true, rev: 2 })
  assert.equal(runtime.sidebar.opened.length, 0)
  // The panel body also reports expansion changes before an attempt.
  const other = createClientRuntime({ innerWidth: 1200 })
  const otherFace = other.bindSession('s1', { hasRequest: false, rev: 1 })
  other.sidebar.mounted.set('s1')
  const panel = other.panelInjected('s1')
  panel.reportSidebarState(true)
  other.sidebar.expanded = false
  panel.reportSidebarState(false)
  otherFace.set({ hasRequest: true, rev: 2 })
  assert.equal(other.sidebar.opened.length, 0)
})

test('failed auto-open is not retried; disposing resources removes subscriptions', () => {
  const runtime = createClientRuntime({ innerWidth: 1200, openTabInThrows: true })
  const face = runtime.bindSession('s1', { hasRequest: false, rev: 1 })
  runtime.sidebar.mounted.set('s1')
  face.set({ hasRequest: true, rev: 2 })
  assert.equal(runtime.sidebar.opened.length, 1)
  runtime.sidebar.openTabInThrows = false
  face.set({ hasRequest: true, rev: 3 })
  assert.equal(runtime.sidebar.opened.length, 1)
  runtime.dispose()
  const other = createClientRuntime({ innerWidth: 1200 })
  const otherFace = other.bindSession('s1', { hasRequest: false, rev: 1 })
  other.sidebar.mounted.set('s1')
  other.dispose()
  otherFace.set({ hasRequest: true, rev: 2 })
  assert.equal(other.sidebar.opened.length, 0)
})

test('bundle documentation entry points exist', () => {
  assert.equal(exists('README.md'), true)
  assert.equal(exists('docs/index.md'), true)
})

// The helpers below render component functions with lightweight hook
// stand-ins into a plain tree. They assert text, props, handlers and CSS
// source only; they are not a browser and measure no layout or pixels.
function createHookReact(options = {}) {
  let current = null
  const persistentStates = new Map()
  const React = {
    Fragment: 'Fragment',
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const ctx = current
      const index = ctx.cursor++
      if (!(index in ctx.state)) ctx.state[index] = typeof initial === 'function' ? initial() : initial
      return [ctx.state[index], next => { ctx.state[index] = typeof next === 'function' ? next(ctx.state[index]) : next }]
    },
    useEffect() { current.cursor++ },
    useRef(initial) {
      const ctx = current
      const index = ctx.cursor++
      if (!(index in ctx.state)) ctx.state[index] = { current: initial }
      return ctx.state[index]
    },
    useMemo(factory) { current.cursor++; return factory() },
    useCallback(callback) { current.cursor++; return callback },
    useId() { current.cursor++; return ':r0:' },
  }
  const normalize = value => {
    if (value === null || value === undefined || typeof value === 'boolean') return []
    if (Array.isArray(value)) return value.flatMap(item => normalize(item))
    if (typeof value === 'string' || typeof value === 'number') return [String(value)]
    if (typeof value !== 'object' || !('type' in value)) return []
    const { type, props, children } = value
    if (type === React.Fragment) return children.flatMap(item => normalize(item))
    if (typeof type === 'function') {
      const previous = current
      if (options.persistent === true && persistentStates.has(type)) {
        current = persistentStates.get(type)
        current.cursor = 0
      } else {
        current = { cursor: 0, state: [] }
        if (options.persistent === true) persistentStates.set(type, current)
      }
      let output
      try {
        output = type({ ...props, children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children })
      } finally {
        current = previous
      }
      return normalize(output)
    }
    return [{ tag: type, props: props ?? {}, children: children.flatMap(item => normalize(item)) }]
  }
  return { React, render: component => normalize(component)[0] ?? null }
}

function nodeText(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  return node.children.map(nodeText).join('')
}

function occurrences(text, needle) {
  assert.ok(needle.length > 0)
  let count = 0
  for (let index = text.indexOf(needle); index !== -1; index = text.indexOf(needle, index + needle.length)) count += 1
  return count
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node === 'string') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children) findAll(child, predicate, out)
  return out
}

function hasClass(node, name) {
  return typeof node?.props?.className === 'string' && node.props.className.split(/\s+/u).includes(name)
}

function findByClass(node, name) {
  return findAll(node, candidate => hasClass(candidate, name))[0] ?? null
}

function byTag(node, tag) {
  return findAll(node, candidate => candidate.tag === tag)
}

function createRenderFixture(options = {}) {
  const { React, render } = createHookReact({ persistent: options.persistent === true })
  const runtime = createClientRuntime({ ...options, react: React })
  const dictionaries = runtime.localeDictionaries.intentRouter
  const locale = options.locale ?? 'zh'
  const t = (key, params) => {
    let value = dictionaries[locale][key] ?? key
    if (params !== undefined) {
      value = value.replace(/\{([a-zA-Z0-9_]+)\}/gu, (match, name) => params[name] === undefined ? match : String(params[name]))
    }
    return value
  }
  return { runtime, React, render, t, dictionaries, locale }
}

function renderDock(fixture, options = {}) {
  const sessionId = 'sessionId' in options ? options.sessionId : 'session-1'
  const injected = fixture.runtime.dockInjected(sessionId)
  const props = {
    sessionId,
    useProjection: name => name === 'inbox' ? options.inbox : options.view,
    useSession: selector => selector({ running: options.running === true }),
    usePaneVisible: selector => selector(injected.hooks.paneVisible.getSnapshot()),
    useInlineOpen: selector => selector(injected.hooks.inlineOpen.getSnapshot()),
    t: fixture.t,
    send: options.send ?? injected.send,
    openManual: options.openManual ?? injected.openManual,
    closeInline: injected.closeInline,
  }
  return fixture.render(fixture.React.createElement(fixture.runtime.dock.component, props))
}

function renderPanel(fixture, options = {}) {
  const sessionId = 'sessionId' in options ? options.sessionId : 'session-1'
  const injected = fixture.runtime.panelInjected(sessionId)
  const props = {
    sessionId,
    useProjection: name => name === 'inbox' ? options.inbox : options.view,
    useSession: selector => selector({ running: options.running === true }),
    useTabInfo: () => options.tabInfo ?? { tab: { visible: true }, sidebar: { expanded: false } },
    t: fixture.t,
    visibility: injected.visibility,
    send: options.send ?? injected.send,
    reportSidebarState: injected.reportSidebarState,
  }
  return fixture.render(fixture.React.createElement(fixture.runtime.panel.component, props))
}

function makeView(overrides = {}) {
  return {
    mode: 'balance',
    rev: 1,
    contentRev: 1,
    hasRequest: false,
    items: [],
    proposals: [],
    checks: [],
    history: [],
    ...overrides,
  }
}

function goalItem(source = 'ai', text = '给订单页做一份导出方案', overrides = {}) {
  return { id: 'goal-1', kind: 'goal', text, source, locked: false, rev: 1, ...overrides }
}

function cssText(tree) {
  const style = findAll(tree, node => node.tag === 'style')[0]
  assert.ok(style, 'rendered tree contains the stylesheet')
  return nodeText(style)
}

function cssDeclarations(css, selector) {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .filter(match => match[1].split(',').some(part => part.trim() === selector))
    .map(match => match[2])
    .join(' ')
}

function cssBlock(css, prelude) {
  const start = css.indexOf(prelude)
  if (start < 0) return ''
  const open = css.indexOf('{', start + prelude.length - 1)
  if (open < 0) return ''
  let depth = 0
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1
    else if (css[index] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, index)
    }
  }
  return ''
}

test('client dictionaries carry the exact bilingual onboarding copy and source labels', () => {
  const runtime = createClientRuntime()
  const { zh, en } = runtime.localeDictionaries.intentRouter
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  const copy = {
    'dock.refineWide': ['优化意图，少走弯路', 'Refine intent, cut rework'],
    'dock.refineShort': ['优化意图', 'Refine intent'],
    'empty.draftGuide': ['说清任务后，AI 可以先写一份草稿，你也可以自己写。', 'Once the task is clear, AI can draft a starting point. You can also write your own.'],
    'empty.waitingTitle': ['不用先填，AI 会写出对你的理解', 'No need to fill it in first. AI will write its understanding.'],
    'empty.waitingBody': [
      'AI将在行动开始的数分钟内输出对你意图的理解，并持续更新，你随时可以加入你的理解用于更好地引领AI',
      'Within a few minutes of the action starting, the AI will output its understanding of your intent and keep updating it. You can add your understanding at any time to guide the AI better.',
    ],
    'empty.unrecordedTitle': ['这一轮还没有写下意图', 'No intent recorded for this turn'],
    'empty.unrecordedBody': [
      'AI 可能还在澄清问题，或这一轮不需要单独记录。你可以直接补充自己的理解，或让它先写一份草稿。',
      'The AI may still be clarifying, or this turn may not need one. Add your understanding, or ask the AI to draft it.',
    ],
    'empty.addUnderstanding': ['补充我的理解', 'Add my understanding'],
    'dock.waitingShort': ['AI 将在数分钟内写出对你的理解', 'AI will share its understanding within minutes'],
    'dock.unrecordedShort': ['这一轮还没有写下意图', 'No intent recorded for this turn'],
    fixedSummary: ['当前理解', 'Current understanding'],
    'value.title': ['别只点「继续」。先看清 AI 理解了什么。', 'Don’t just click Continue. See what the AI understood.'],
    'value.body': [
      '看见 AI 已记录的子目标、边界和完成标准。哪里理解偏了，直接改那一条；哪里想清楚了，就补进去。持续维护同一份意图，帮 AI 跟上你的决定、少猜少返工，再用它核对交付。',
      'See the outcomes, boundaries, and definition of done the AI has recorded. Correct what it got wrong and add what you’ve figured out. Keep one intent up to date to help AI follow your decisions, reduce guesswork and rework, and check the result against it.',
    ],
  }
  for (const [key, [zhText, enText]] of Object.entries(copy)) {
    assert.equal(zh[key], zhText, `zh.${key}`)
    assert.equal(en[key], enText, `en.${key}`)
  }
  // The old waiting/gap wording is gone; the Chinese waiting sentence is exact, including its spacing and ending.
  for (const removed of ['empty.noUnderstanding', 'empty.gapHint', 'dock.notRecorded']) {
    assert.equal(Object.hasOwn(zh, removed), false, `zh.${removed}`)
    assert.equal(Object.hasOwn(en, removed), false, `en.${removed}`)
  }
  assert.equal(zh['empty.waitingBody'], 'AI将在行动开始的数分钟内输出对你意图的理解，并持续更新，你随时可以加入你的理解用于更好地引领AI')
  assert.equal(zh['empty.waitingBody'].startsWith('AI将'), true)
  assert.equal(zh['empty.waitingBody'].endsWith('引领AI'), true)
  assert.equal(zh['empty.waitingBody'].includes(' '), false)
  assert.equal(zh['empty.waitingBody'].endsWith('。'), false)
  assert.equal(zh['source.ai'], 'AI 暂定')
  assert.equal(en['source.ai'], 'AI draft')
  assert.equal(zh['source.user'], '你说过')
  assert.equal(en['source.user'], 'You said')
  assert.equal(zh['source.confirmed'], '已确认')
  assert.equal(en['source.confirmed'], 'Confirmed')
  assert.equal(zh['source.verified'], '已查到')
  assert.equal(en['source.verified'], 'Verified')
  assert.equal(zh['dock.prefix'], '意图：')
  assert.equal(en['dock.prefix'], 'Intent: ')
  assert.equal(zh['dock.noGoal'], '还没有目标')
  assert.equal(en['dock.noGoal'], 'No goal yet')
  assert.equal(zh['dock.divergence'], '有分歧')
  assert.equal(en['dock.divergence'], 'Needs review')
  assert.equal(zh['dock.loading'], '载入中…')
  assert.equal(en['dock.loading'], 'Loading…')
  assert.equal(zh['dock.start'], '开始对话后可切换')
  assert.equal(en['dock.start'], 'Start a conversation to switch modes')
  for (const [locale, dict] of Object.entries({ zh, en })) {
    for (const [key, value] of Object.entries(dict)) {
      assert.doesNotMatch(value, /正在(?:总结|生成|整理)|summari[sz]ing/iu, `${locale}.${key}`)
    }
  }
})

test('dock renders no-session, loading, unrecorded and AI draft states in both languages', () => {
  const longGoalByLocale = {
    zh: '给订单页做一份导出方案，只导出勾选行，不含手机号，不写代码，并在方案里说明字段映射、权限范围、失败重试、导出文件命名规则以及对账核验方式，同时保留现有筛选条件与分页行为的完整说明和验收步骤。',
    en: 'Draft an export plan for the orders page that exports only checked rows, excludes phone numbers, writes no code, and explains field mapping, permissions, retries, file naming, reconciliation checks, and acceptance steps.',
  }
  const longBoundaryByLocale = {
    zh: '不含手机号、不写代码、不改动现有导出模板，并在方案中逐项说明每条边界对应的验收方式和分工，避免后续执行时遗漏。',
    en: 'Exclude phone numbers, write no code, keep the existing export template unchanged, and explain how each boundary will be checked before anyone starts implementation work.',
  }
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const dict = fixture.dictionaries[locale]
    const longGoal = longGoalByLocale[locale]
    const longBoundary = longBoundaryByLocale[locale]
    assert.ok(longGoal.length > 80, 'the fixture goal is longer than the old 80-character cut')
    assert.ok(longBoundary.length > 50, 'the fixture boundary is longer than the old 50-character cut')

    // No session: the original guidance stays and nothing can be written or opened.
    const noSession = renderDock(fixture, { sessionId: undefined })
    assert.ok(hasClass(noSession, 'ir-dock-root'))
    assert.equal(nodeText(findByClass(noSession, 'ir-dock-prefix')), dict['dock.prefix'])
    assert.equal(nodeText(findByClass(noSession, 'ir-dock-text')), dict['dock.start'])
    assert.equal(findByClass(noSession, 'ir-dock-source'), null)
    assert.equal(findByClass(noSession, 'ir-dock-open').props.disabled, true)
    assert.equal(findByClass(noSession, 'ir-dock-mode').props.disabled, true)
    const entry = findByClass(noSession, 'ir-dock-open')
    assert.equal(nodeText(findByClass(entry, 'ir-dock-cta-wide')), dict['dock.refineWide'])
    assert.equal(nodeText(findByClass(entry, 'ir-dock-cta-short')), dict['dock.refineShort'])
    assert.equal(findByClass(noSession, 'ir-dock-note'), null)
    assert.equal(hasClass(noSession, 'ir-dock-waiting'), false)
    // A stale projection never turns the no-session guidance into a writable or actionable intent.
    const noSessionWithView = renderDock(fixture, {
      sessionId: undefined,
      view: makeView({
        hasRequest: true,
        items: [goalItem('ai', longGoal)],
        proposals: [{ itemId: 'goal-1', before: '旧目标', after: longGoal, why: '待决' }],
      }),
    })
    assert.equal(nodeText(findByClass(noSessionWithView, 'ir-dock-text')), dict['dock.start'])
    assert.equal(findByClass(noSessionWithView, 'ir-dock-source'), null)
    assert.equal(findByClass(noSessionWithView, 'ir-dock-pending'), null)
    assert.equal(findByClass(noSessionWithView, 'ir-dock-open').props.disabled, true)
    assert.equal(findByClass(noSessionWithView, 'ir-dock-mode').props.disabled, true)
    assert.equal(findByClass(noSessionWithView, 'ir-dock-note'), null)

    // Session without a view yet: the original loading copy stays.
    const loading = renderDock(fixture, { view: undefined })
    assert.equal(nodeText(findByClass(loading, 'ir-dock-text')), dict['dock.loading'])
    assert.equal(findByClass(loading, 'ir-dock-source'), null)
    assert.equal(findByClass(loading, 'ir-dock-open').props.disabled, false)
    assert.equal(findByClass(loading, 'ir-dock-mode').props.disabled, true)
    assert.equal(findByClass(loading, 'ir-dock-note'), null)

    // No request yet: the original no-goal copy, editable mode selector once ready.
    const idle = renderDock(fixture, { view: makeView({ hasRequest: false }) })
    assert.equal(nodeText(findByClass(idle, 'ir-dock-text')), dict['dock.noGoal'])
    assert.equal(findByClass(idle, 'ir-dock-source'), null)
    const idleSelect = findByClass(idle, 'ir-dock-mode')
    assert.equal(idleSelect.props.disabled, false)
    assert.equal(idleSelect.props.value, 'balance')
    assert.deepEqual(idleSelect.children.map(nodeText), [dict['mode.deep'], dict['mode.balance'], dict['mode.low']])
    assert.equal(findByClass(idle, 'ir-dock-note'), null)
    const idleRunning = renderDock(fixture, { view: makeView({ hasRequest: false }), running: true })
    assert.equal(nodeText(findByClass(idleRunning, 'ir-dock-text')), dict['dock.noGoal'])
    assert.equal(findByClass(idleRunning, 'ir-dock-note'), null)
    assert.equal(hasClass(idleRunning, 'ir-dock-waiting'), false)

    // First message exists and the turn is over without a goal: neutral after-turn copy, no promise.
    const requested = renderDock(fixture, { view: makeView({ hasRequest: true }) })
    assert.equal(nodeText(findByClass(requested, 'ir-dock-text')), dict['dock.unrecordedShort'])
    assert.equal(findByClass(requested, 'ir-dock-text').props.title, dict['dock.unrecordedShort'])
    assert.equal(findByClass(requested, 'ir-dock-source'), null)
    assert.equal(hasClass(requested, 'ir-dock-waiting'), false)
    const afterTurnNote = findByClass(requested, 'ir-dock-note')
    assert.ok(afterTurnNote)
    assert.ok(hasClass(afterTurnNote, 'ir-dock-note-quiet'))
    assert.equal(afterTurnNote.props.role, 'status')
    assert.equal(nodeText(afterTurnNote), dict['empty.unrecordedBody'])
    assert.equal(findAll(requested, node => hasClass(node, 'ir-dock-note')).length, 1)
    for (const forbidden of [dict['empty.waitingTitle'], dict['empty.waitingBody'], dict['dock.waitingShort'], dict['dock.unrecordedTitle']]) {
      assert.equal(nodeText(requested).includes(forbidden), false, `${locale}: ${forbidden}`)
    }
    assert.doesNotMatch(nodeText(requested), /正在(?:总结|生成|整理)|summari[sz]ing/iu)
    assert.doesNotMatch(nodeText(requested), /数分钟内|within minutes/iu)
    const requestedChildren = requested.children.map(child => child.props?.className ?? '')
    assert.ok(requestedChildren.findIndex(name => name.includes('ir-dock-note')) > requestedChildren.findIndex(name => name.includes('ir-dock')))

    // First message is running with no goal yet: the full waiting sentence appears once below the strip.
    const waitingDock = renderDock(fixture, { view: makeView({ hasRequest: true }), running: true })
    assert.ok(hasClass(waitingDock, 'ir-dock-waiting'))
    const waitingText = findByClass(waitingDock, 'ir-dock-text')
    assert.equal(nodeText(waitingText), dict['dock.waitingShort'])
    assert.equal(waitingText.props.title, dict['dock.waitingShort'])
    const waitingNote = findByClass(waitingDock, 'ir-dock-note')
    assert.ok(waitingNote)
    assert.equal(hasClass(waitingNote, 'ir-dock-note-quiet'), false)
    assert.equal(waitingNote.props.role, 'status')
    assert.equal(nodeText(waitingNote), dict['empty.waitingBody'])
    assert.equal(occurrences(nodeText(waitingDock), dict['empty.waitingBody']), 1)
    assert.equal(occurrences(nodeText(waitingDock), dict['empty.unrecordedBody']), 0)
    assert.equal(findByClass(waitingDock, 'ir-dock-source'), null)
    assert.equal(findByClass(waitingDock, 'ir-dock-open').props.disabled, false)
    assert.equal(findByClass(waitingDock, 'ir-dock-mode').props.disabled, false)

    // Goal text is kept whole in the DOM; CSS, not character slicing, truncates it visually.
    for (const source of ['user', 'confirmed', 'verified', 'ai']) {
      for (const running of [false, true]) {
        const aiGate = renderDock(fixture, { view: makeView({ hasRequest: true, items: [goalItem(source, longGoal)] }), running })
        const summary = findByClass(aiGate, 'ir-dock-text')
        assert.equal(nodeText(summary), longGoal, `${locale}/${source}/${running}`)
        assert.equal(summary.props.title, longGoal, `${locale}/${source}/${running}`)
        assert.equal(nodeText(summary).includes('…'), false, `${locale}/${source}/${running}`)
        const badge = findByClass(aiGate, 'ir-dock-source')
        assert.equal(nodeText(badge), dict[`source.${source}`], `${locale}/${source}/${running}`)
        assert.equal(hasClass(badge, `ir-source-${source}`), true, `${locale}/${source}/${running}`)
        assert.equal(findByClass(aiGate, 'ir-dock-pending'), null)
        assert.equal(findByClass(aiGate, 'ir-dock-note'), null, `${locale}/${source}/${running}`)
        assert.equal(hasClass(aiGate, 'ir-dock-waiting'), false, `${locale}/${source}/${running}`)
      }
    }
    const draft = renderDock(fixture, { view: makeView({ hasRequest: true, items: [goalItem('ai', longGoal)] }) })
    assert.equal(nodeText(findByClass(draft, 'ir-dock-source')), locale === 'zh' ? 'AI 暂定' : 'AI draft')

    // Boundaries are not cut at 50 characters either.
    const withBoundary = renderDock(fixture, {
      view: makeView({
        hasRequest: true,
        items: [
          goalItem('ai', longGoal),
          { id: 'boundary-1', kind: 'boundary', text: longBoundary, source: 'ai', locked: false, rev: 1 },
        ],
      }),
    })
    assert.equal(nodeText(findByClass(withBoundary, 'ir-dock-text')), `${longGoal} · ${longBoundary}`)

    // Pending work is its own node after the ellipsized summary, never swallowed by it.
    const proposals = [{ itemId: 'goal-1', before: '旧目标', after: longGoal, why: '用户确认修改' }]
    const pendingTree = renderDock(fixture, {
      view: makeView({ hasRequest: true, items: [goalItem('ai', longGoal)], proposals }),
    })
    const pending = findByClass(pendingTree, 'ir-dock-pending')
    assert.ok(pending)
    assert.equal(nodeText(pending), dict['dock.divergence'])
    const main = findByClass(pendingTree, 'ir-dock-main')
    const summaryNode = findByClass(pendingTree, 'ir-dock-text')
    assert.equal(nodeText(summaryNode), longGoal)
    assert.equal(nodeText(summaryNode).includes(dict['dock.divergence']), false)
    assert.ok(main.children.indexOf(pending) > main.children.indexOf(summaryNode))
    assert.equal(nodeText(main), `${dict['dock.prefix']}${dict['source.ai']}${longGoal}${dict['dock.divergence']}`)
    const freshProposals = makeView({ hasRequest: true, items: [goalItem('ai', longGoal)], proposals })

    // An already visible panel suppresses the dock so the entry is not repeated.
    fixture.runtime.panelInjected('session-1').visibility.enterPane('session-1')
    assert.equal(renderDock(fixture, { view: freshProposals }), null)
    fixture.runtime.panelInjected('session-1').visibility.leavePane('session-1')
    assert.ok(findByClass(renderDock(fixture, { view: freshProposals }), 'ir-dock'))
    fixture.runtime.dispose()
  }
})

test('dock entry button reuses openManual without sending intent and falls back inline when needed', async () => {
  const fixture = createRenderFixture({ innerWidth: 1300 })
  const runtime = fixture.runtime
  const view = makeView({ hasRequest: true, items: [goalItem('ai', '给订单页做一份导出方案')] })
  let sendCalls = 0
  const send = () => {
    sendCalls += 1
    return Promise.resolve({ ok: true })
  }
  runtime.sidebar.mounted.set('session-1')
  const tree = renderDock(fixture, { view, send })
  const button = findByClass(tree, 'ir-dock-open')
  assert.equal(typeof button.props.onClick, 'function')
  button.props.onClick()
  await Promise.resolve()
  assert.deepEqual(plain(runtime.sidebar.opened.at(-1)), { mode: 'open', kind: 'intent-router', opts: { revealIfOpened: true } })
  assert.equal(runtime.dockInjected('session-1').hooks.inlineOpen.getSnapshot(), false)
  assert.equal(sendCalls, 0)
  assert.equal(runtime.remoteCalls.length, 0)

  // A failing tab service falls back to the inline body for the same session.
  runtime.sidebar.openTab = () => { throw new Error('tab type missing') }
  const failingTree = renderDock(fixture, { view, send })
  findByClass(failingTree, 'ir-dock-open').props.onClick()
  assert.equal(runtime.dockInjected('session-1').hooks.inlineOpen.getSnapshot(), true)
  assert.equal(runtime.remoteCalls.length, 0)
  assert.equal(sendCalls, 0)
  const inlineTree = renderDock(fixture, { view, send })
  assert.ok(hasClass(inlineTree, 'ir-dock-inline'))
  assert.equal(findByClass(inlineTree, 'ir-dock'), null)
  assert.ok(findByClass(inlineTree, 'ir-inline'))
  assert.equal(sendCalls, 0)

  // Seeing the real pane clears the fallback and suppresses the dock.
  runtime.panelInjected('session-1').visibility.enterPane('session-1')
  assert.equal(runtime.dockInjected('session-1').hooks.inlineOpen.getSnapshot(), false)
  assert.equal(renderDock(fixture, { view, send }), null)
  runtime.panelInjected('session-1').visibility.leavePane('session-1')

  // Another session in the foreground never opens that session's sidebar for this one.
  runtime.sidebar.mounted.set('session-2')
  const openedBefore = runtime.sidebar.opened.length
  const backgroundTree = renderDock(fixture, { view, send })
  findByClass(backgroundTree, 'ir-dock-open').props.onClick()
  assert.equal(runtime.sidebar.opened.length, openedBefore)
  assert.equal(runtime.dockInjected('session-1').hooks.inlineOpen.getSnapshot(), true)
  assert.equal(sendCalls, 0)
  assert.equal(runtime.remoteCalls.length, 0)

  // Missing sidebar services: the dock still registers and its entry falls back inline.
  const noSidebar = createRenderFixture({ noSidebar: true })
  const noSidebarTree = renderDock(noSidebar, { view, send })
  findByClass(noSidebarTree, 'ir-dock-open').props.onClick()
  assert.equal(noSidebar.runtime.dockInjected('session-1').hooks.inlineOpen.getSnapshot(), true)
  assert.equal(noSidebar.runtime.registrations.length, 1)
  assert.equal(noSidebar.runtime.tabTypes.length, 0)
  assert.equal(sendCalls, 0)
  assert.equal(noSidebar.runtime.remoteCalls.length, 0)
  runtime.dispose()
  noSidebar.runtime.dispose()
})

test('dock keeps the existing mode selector options and sends only when a mode is selected', async () => {
  const fixture = createRenderFixture()
  const runtime = fixture.runtime
  const view = makeView({ hasRequest: true, items: [goalItem('ai', '给订单页做一份导出方案')], mode: 'balance', rev: 4 })
  const tree = renderDock(fixture, { view })
  const select = findByClass(tree, 'ir-dock-mode')
  assert.equal(select.props.disabled, false)
  assert.equal(select.props.value, 'balance')
  assert.deepEqual(select.children.map(nodeText), ['深问', '平衡', '少问'])
  assert.deepEqual(select.children.map(option => option.props.value), ['deep', 'balance', 'low'])
  assert.equal(runtime.remoteCalls.length, 0)
  select.props.onChange({ target: { value: 'deep' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runtime.remoteCalls.length, 1)
  assert.equal(runtime.remoteCalls[0].sessionId, 'session-1')
  const payload = JSON.parse(runtime.remoteCalls[0].line.slice('/ir-intent '.length))
  assert.equal(payload.action, 'mode')
  assert.equal(payload.value, 'deep')
  assert.equal(payload.baseRev, 4)
  assert.equal(typeof payload.opId, 'string')
  runtime.dispose()
})

test('dock CSS queries the actual dock container for the 3fr/2fr split, ellipsis, short label and wrapping', () => {
  const fixture = createRenderFixture()
  const tree = renderDock(fixture, { view: makeView({ hasRequest: true, items: [goalItem('ai', '给订单页做一份导出方案')] }) })
  const css = cssText(tree)
  assert.match(cssDeclarations(css, '.ir-root'), /container-type:\s*inline-size/u)
  assert.match(cssDeclarations(css, '.ir-dock-root'), /container-name:\s*ir-dock/u)
  const dock = cssDeclarations(css, '.ir-dock')
  assert.match(dock, /display:\s*grid/u)
  const tracks = dock.match(/grid-template-columns:\s*minmax\(0,\s*(\d+)fr\)\s+minmax\(0,\s*(\d+)fr\)/u)
  assert.ok(tracks, 'the wide dock uses two fr tracks with zero minimums')
  // Declared track ratio only (3fr / (3fr + 2fr) = 0.6); this test computes no rendered width.
  assert.equal(Number(tracks[1]) / (Number(tracks[1]) + Number(tracks[2])), 0.6)
  assert.match(cssDeclarations(css, '.ir-dock-main'), /min-width:\s*0/u)
  assert.match(cssDeclarations(css, '.ir-dock-prefix'), /flex:\s*0 0 auto/u)
  assert.match(cssDeclarations(css, '.ir-dock-source'), /flex:\s*0 0 auto/u)
  const summary = cssDeclarations(css, '.ir-dock-text')
  assert.match(summary, /min-width:\s*0/u)
  assert.match(summary, /overflow:\s*hidden/u)
  assert.match(summary, /white-space:\s*nowrap/u)
  assert.match(summary, /text-overflow:\s*ellipsis/u)
  assert.doesNotMatch(summary, /display:\s*-webkit-box/u)
  for (const selector of ['.ir-dock-prefix', '.ir-dock-source', '.ir-dock-pending', '.ir-dock-open', '.ir-dock-mode']) {
    assert.doesNotMatch(cssDeclarations(css, selector), /text-overflow:\s*ellipsis|overflow:\s*hidden/u, selector)
  }
  const pending = cssDeclarations(css, '.ir-dock-pending')
  assert.match(pending, /flex:\s*0 0 auto/u)
  assert.match(pending, /white-space:\s*nowrap/u)
  const side = cssDeclarations(css, '.ir-dock-side')
  assert.match(side, /flex-wrap:\s*wrap/u)
  assert.match(side, /min-width:\s*0/u)
  assert.match(cssDeclarations(css, '.ir-dock-mode'), /max-width:\s*8em/u)
  assert.match(cssDeclarations(css, '.ir-dock-mode'), /min-width:\s*0/u)
  assert.match(cssDeclarations(css, '.ir-dock-open'), /flex:\s*0 0 auto/u)
  assert.match(cssDeclarations(css, '.ir-dock-open'), /white-space:\s*nowrap/u)
  assert.match(cssDeclarations(css, '.ir-dock-cta-short'), /display:\s*none/u)

  // Narrow container: the wide label is hidden and the short label takes its place.
  const narrow = cssBlock(css, '@container ir-dock (max-width: 600px)')
  assert.notEqual(narrow, '')
  assert.match(cssDeclarations(narrow, '.ir-dock-cta-wide'), /display:\s*none/u)
  assert.match(cssDeclarations(narrow, '.ir-dock-cta-short'), /display:\s*inline/u)
  // Tightest container: one column for summary + controls, controls may wrap.
  const tight = cssBlock(css, '@container ir-dock (max-width: 520px)')
  assert.notEqual(tight, '')
  assert.match(cssDeclarations(tight, '.ir-dock'), /grid-template-columns:\s*minmax\(0,\s*1fr\)/u)
  assert.match(cssDeclarations(tight, '.ir-dock-side'), /justify-content:\s*flex-start/u)

  // The pre-existing mode switch query and focus-visible rules are still present.
  assert.notEqual(cssBlock(css, '@container (max-width: 380px)'), '')
  assert.match(css, /\.ir-root button:focus-visible/u)
  fixture.runtime.dispose()
})

test('panel empty state uses honest waiting and after-turn copy, and the value block is conditional', () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const dict = fixture.dictionaries[locale]
    const goalText = locale === 'zh' ? '给订单页做一份导出方案，只导出勾选行' : 'Draft an export plan for the orders page; export only checked rows'

    // Loading keeps its label plus an aria-hidden CSS spinner; no guide, value, waiting or history copy.
    const loadingPanel = renderPanel(fixture, { view: undefined })
    assert.equal(nodeText(findByClass(loadingPanel, 'ir-empty-title')), dict['loading'])
    const spinner = findByClass(loadingPanel, 'ir-spinner')
    assert.ok(spinner)
    assert.equal(spinner.props['aria-hidden'], true)
    assert.equal(findByClass(loadingPanel, 'ir-empty-guide'), null)
    assert.equal(findByClass(loadingPanel, 'ir-value'), null)
    assert.equal(findByClass(loadingPanel, 'ir-waiting-note'), null)
    assert.equal(findByClass(loadingPanel, 'ir-after-turn-note'), null)
    const loadingRunning = renderPanel(fixture, { view: undefined, running: true })
    assert.equal(findByClass(loadingRunning, 'ir-waiting-note'), null)
    assert.equal(nodeText(loadingRunning).includes(dict['empty.waitingBody']), false)
    // A stale projection without a session never shows either first-turn state.
    for (const running of [true, false]) {
      const noSession = renderPanel(fixture, { sessionId: undefined, view: makeView({ hasRequest: true }), running })
      assert.equal(findByClass(noSession, 'ir-waiting-note'), null)
      assert.equal(findByClass(noSession, 'ir-after-turn-note'), null)
      assert.equal(findByClass(noSession, 'ir-start').props.className.includes('ir-waiting'), false)
    }

    // Empty panel (no request yet): write-goal stays available with the draft guide; no value or empty history.
    for (const running of [false, true]) {
      const empty = renderPanel(fixture, { view: makeView({ hasRequest: false }), running })
      assert.equal(nodeText(findByClass(empty, 'ir-empty-title')), dict['empty.noGoal'])
      assert.equal(nodeText(findByClass(empty, 'ir-subtitle')), dict['subtitle'])
      assert.equal(findByClass(empty, 'ir-empty-purpose'), null)
      assert.equal(occurrences(nodeText(empty), dict['subtitle']), 1)
      assert.equal(nodeText(findByClass(empty, 'ir-empty-guide')), dict['empty.draftGuide'])
      assert.ok(nodeText(findByClass(empty, 'ir-example')).includes(dict['review.example']))
      assert.equal(findByClass(empty, 'ir-value'), null)
      assert.equal(findByClass(empty, 'ir-history-list'), null)
      assert.equal(findByClass(empty, 'ir-waiting-note'), null)
      assert.equal(findByClass(empty, 'ir-after-turn-note'), null)
      assert.equal(findByClass(empty, 'ir-loading'), null)
      const writeGoal = findAll(empty, node => node.tag === 'button' && nodeText(node) === dict['empty.writeGoal'])
      assert.equal(writeGoal.length, 1)
      assert.equal(writeGoal[0].props.disabled, false)
      assert.equal(hasClass(writeGoal[0], 'ir-btn-primary'), true)
      assert.equal(typeof writeGoal[0].props.onClick, 'function')
      assert.equal(findAll(empty, node => node.tag === 'button' && nodeText(node) === dict['empty.addUnderstanding']).length, 0)
    }

    // Running first turn with no goal: waiting card, full sentence once, secondary action, no guide/example/value/history.
    const waiting = renderPanel(fixture, { view: makeView({ hasRequest: true }), running: true })
    const waitingCard = findByClass(waiting, 'ir-start')
    assert.ok(hasClass(waitingCard, 'ir-waiting'))
    assert.equal(hasClass(waitingCard, 'ir-after-turn'), false)
    assert.equal(findByClass(waitingCard, 'ir-empty').props.role, 'status')
    assert.equal(nodeText(findByClass(waiting, 'ir-empty-title')), dict['empty.waitingTitle'])
    const waitingNote = findByClass(waiting, 'ir-waiting-note')
    assert.ok(waitingNote)
    assert.equal(nodeText(waitingNote), dict['empty.waitingBody'])
    assert.equal(waitingNote.children.length, 1)
    assert.equal(occurrences(nodeText(waiting), dict['empty.waitingBody']), 1)
    for (const absent of ['ir-empty-guide', 'ir-example', 'ir-empty-purpose', 'ir-value', 'ir-history-list', 'ir-after-turn-note', 'ir-fixed-summary']) {
      assert.equal(findByClass(waiting, absent), null, `${locale}/${absent}`)
    }
    const waitingButtons = byTag(waiting, 'button').filter(node => nodeText(node) === dict['empty.addUnderstanding'])
    assert.equal(waitingButtons.length, 1)
    assert.equal(hasClass(waitingButtons[0], 'ir-btn-secondary'), true)
    assert.equal(hasClass(waitingButtons[0], 'ir-btn-primary'), false)
    assert.equal(findAll(waiting, node => node.tag === 'button' && nodeText(node) === dict['empty.writeGoal']).length, 0)
    assert.doesNotMatch(nodeText(waiting), /正在(?:总结|生成|整理)|summari[sz]ing/iu)

    // Turn ended without a goal: neutral after-turn copy, never a minutes promise, same secondary action.
    const afterTurn = renderPanel(fixture, { view: makeView({ hasRequest: true }), running: false })
    const afterCard = findByClass(afterTurn, 'ir-start')
    assert.ok(hasClass(afterCard, 'ir-after-turn'))
    assert.equal(hasClass(afterCard, 'ir-waiting'), false)
    assert.equal(findByClass(afterCard, 'ir-empty').props.role, 'status')
    assert.equal(nodeText(findByClass(afterTurn, 'ir-empty-title')), dict['empty.unrecordedTitle'])
    const afterNote = findByClass(afterTurn, 'ir-after-turn-note')
    assert.ok(afterNote)
    assert.equal(nodeText(afterNote), dict['empty.unrecordedBody'])
    assert.equal(afterNote.children.length, 1)
    assert.equal(occurrences(nodeText(afterTurn), dict['empty.unrecordedBody']), 1)
    for (const absent of ['ir-empty-guide', 'ir-example', 'ir-empty-purpose', 'ir-value', 'ir-history-list', 'ir-waiting-note', 'ir-fixed-summary']) {
      assert.equal(findByClass(afterTurn, absent), null, `${locale}/${absent}`)
    }
    for (const forbidden of [dict['empty.waitingTitle'], dict['empty.waitingBody'], dict['dock.waitingShort']]) {
      assert.equal(nodeText(afterTurn).includes(forbidden), false, `${locale}: ${forbidden}`)
    }
    assert.doesNotMatch(nodeText(afterTurn), /数分钟内|within minutes/iu)
    const afterButtons = byTag(afterTurn, 'button').filter(node => nodeText(node) === dict['empty.addUnderstanding'])
    assert.equal(afterButtons.length, 1)
    assert.equal(hasClass(afterButtons[0], 'ir-btn-secondary'), true)
    assert.equal(hasClass(afterButtons[0], 'ir-btn-primary'), false)
    assert.equal(findAll(afterTurn, node => node.tag === 'button' && nodeText(node) === dict['empty.writeGoal']).length, 0)
    const afterRestart = renderPanel(fixture, {
      view: makeView({
        hasRequest: true,
        history: [{ actor: 'user', action: 'restart', changeId: 'restart', revision: 1, itemId: 'goal-1', before: goalItem('user', goalText), after: null }],
      }),
    })
    assert.equal(findByClass(afterRestart, 'ir-after-turn-note') !== null, true)
    assert.equal(findByClass(afterRestart, 'ir-history-list'), null)

    // Goal present: the goal card is the single large focus; the value block is conditional and follows editing controls.
    const view = makeView({ hasRequest: true, items: [goalItem('ai', goalText)], proposals: [] })
    for (const running of [false, true]) {
      const panel = renderPanel(fixture, { view, running })
      assert.equal(nodeText(findByClass(panel, 'ir-title')), dict.title)
      const subtitle = findByClass(panel, 'ir-subtitle')
      assert.ok(subtitle)
      assert.equal(nodeText(subtitle), dict.subtitle)
      const sticky = findByClass(panel, 'ir-sticky-head')
      assert.ok(hasClass(sticky.children[0], 'ir-titlebar'))
      assert.ok(hasClass(sticky.children[1], 'ir-top'))
      assert.ok(hasClass(sticky.children[2], 'ir-fixed-summary'))
      assert.equal(findByClass(panel, 'ir-waiting-note'), null)
      assert.equal(findByClass(panel, 'ir-after-turn-note'), null)
      assert.equal(findByClass(panel, 'ir-start'), null)
      const scroll = findByClass(panel, 'ir-scroll')
      const keys = scroll.children.map(child => child.props?.key)
      assert.ok(keys.indexOf('value') > keys.indexOf('goal-section'))
      assert.ok(keys.indexOf('value') > keys.indexOf('add-actions'), 'the value block stays below editing controls')
      assert.equal(keys.includes('history'), false, 'empty history is not rendered')
      assert.equal(findByClass(panel, 'ir-history-list'), null)
      assert.equal(nodeText(panel).includes(dict['history.empty']), false)
      const goalSection = findByClass(panel, 'ir-goal-section')
      assert.ok(goalSection)
      assert.ok(hasClass(goalSection, 'ir-section'))
      const goalNode = findByClass(panel, 'ir-item-goal')
      assert.ok(goalNode)
      const badge = findByClass(goalNode, 'ir-source')
      assert.equal(nodeText(badge), dict['source.ai'])
      assert.ok(hasClass(badge, 'ir-source-ai'))
    }

    const panel = renderPanel(fixture, { view })
    const fixed = findByClass(panel, 'ir-fixed-summary')
    assert.ok(fixed)
    assert.deepEqual(findAll(fixed, node => hasClass(node, 'ir-fixed-label')).map(nodeText), [dict.fixedSummary, dict['sections.boundaries']])
    assert.equal(nodeText(findByClass(fixed, 'ir-source')), dict['source.ai'])
    const fixedLines = findAll(fixed, node => hasClass(node, 'ir-fixed-text'))
    assert.equal(fixedLines.length, 2)
    assert.equal(nodeText(fixedLines[0]), goalText)
    assert.equal(fixedLines[0].props.title, goalText)
    assert.equal(nodeText(fixedLines[1]), dict.fixedNoBoundaries)
    assert.equal(nodeText(findByClass(findByClass(panel, 'ir-item-goal'), 'ir-item-text')), goalText)
    const css = cssText(panel)
    const stickyRule = cssDeclarations(css, '.ir-sticky-head')
    assert.doesNotMatch(stickyRule, /max-height|overflow/u)
    assert.match(cssDeclarations(css, '.ir-goal-section'), /border-radius:\s*18px/u)
    assert.match(cssDeclarations(css, '.ir-item-goal .ir-item-text'), /font-size:\s*var\(--ir-text-xl\)/u)
    assert.match(cssDeclarations(css, '.ir-fixed-text'), /white-space:\s*nowrap/u)
    assert.match(cssDeclarations(css, '.ir-fixed-text'), /text-overflow:\s*ellipsis/u)

    // The value block is a compact, non-interactive, in-flow sibling: title + one paragraph only.
    const value = findByClass(panel, 'ir-value')
    assert.ok(value)
    assert.equal(nodeText(findByClass(value, 'ir-value-title')), dict['value.title'])
    assert.equal(nodeText(findByClass(value, 'ir-value-body')), dict['value.body'])
    assert.equal(value.children.length, 2)
    assert.equal(byTag(value, 'a').length + byTag(value, 'button').length + byTag(value, 'textarea').length, 0)
    const valueRule = cssDeclarations(css, '.ir-value')
    assert.notEqual(valueRule, '')
    assert.doesNotMatch(valueRule, /position:\s*(?:fixed|absolute|sticky)|z-index/u)
    assert.equal(findAll(panel, node => hasClass(node, 'ir-value')).length, 1)

    // Existing three-way mode radios and per-item controls still render alongside it.
    const radios = findAll(findByClass(panel, 'ir-modes-wide'), node => node.tag === 'input')
    assert.deepEqual(radios.map(radio => radio.props.value), ['deep', 'balance', 'low'])
    assert.equal(findAll(findByClass(panel, 'ir-item-goal'), node => node.tag === 'button').length >= 2, true)

    // AI-only history keeps the value note; once the user has a history entry it hides, while history stays available.
    const draftHistory = [{ actor: 'ai', action: 'propose', changeId: 'draft', revision: 1, itemId: 'goal-1', before: null, after: goalItem('ai', goalText) }]
    const aiHistoryPanel = renderPanel(fixture, { view: makeView({ hasRequest: true, items: [goalItem('ai', goalText)], history: draftHistory }) })
    assert.ok(findByClass(aiHistoryPanel, 'ir-value'))
    assert.ok(findByClass(aiHistoryPanel, 'ir-history-list'))
    const userHistory = [{ actor: 'user', action: 'edit', changeId: 'c1', revision: 2, itemId: 'goal-1', before: goalItem('ai', goalText), after: goalItem('confirmed', goalText) }]
    const userHistoryPanel = renderPanel(fixture, { view: makeView({ hasRequest: true, items: [goalItem('confirmed', goalText)], history: userHistory }) })
    assert.equal(findByClass(userHistoryPanel, 'ir-value'), null)
    assert.ok(findByClass(userHistoryPanel, 'ir-history-list'))
    fixture.runtime.dispose()
  }
})

test('waiting and after-turn actions are secondary and open the goal editor in place', () => {
  for (const locale of ['zh', 'en']) {
    for (const running of [true, false]) {
      const fixture = createRenderFixture({ locale, persistent: true })
      const dict = fixture.dictionaries[locale]
      const view = makeView({ hasRequest: true })
      const tree = renderPanel(fixture, { view, running })
      const action = byTag(tree, 'button').filter(node => nodeText(node) === dict['empty.addUnderstanding'])
      assert.equal(action.length, 1)
      assert.equal(hasClass(action[0], 'ir-btn-secondary'), true)
      assert.equal(hasClass(action[0], 'ir-btn-primary'), false)
      action[0].props.onClick()
      const edited = renderPanel(fixture, { view, running })
      const editor = findByClass(edited, 'ir-editor')
      assert.ok(editor, `${locale}/${running}`)
      const textarea = byTag(editor, 'textarea')[0]
      assert.ok(textarea)
      assert.equal(textarea.props['aria-label'], dict['empty.writeGoal'])
      assert.equal(textarea.props.placeholder, dict['editor.goalPlaceholder'])
      assert.equal(findByClass(edited, 'ir-waiting-note') !== null, running)
      assert.equal(findByClass(edited, 'ir-after-turn-note') !== null, !running)
      assert.equal(findByClass(edited, 'ir-btn-accent'), null)
      assert.equal(findAll(edited, node => node.tag === 'button' && nodeText(node) === dict['editor.saveAdd']).length, 1)
      fixture.runtime.dispose()
    }
  }
})

test('the inline fallback reuses the same states and does not show waiting copy over a goal or before a request', () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale, noSidebar: true })
    const dict = fixture.dictionaries[locale]
    fixture.runtime.dockInjected('session-1').openManual()
    const goalText = locale === 'zh' ? '给订单页做一份导出方案，只导出勾选行' : 'Draft an export plan for the orders page; export only checked rows'
    const withGoal = renderDock(fixture, { view: makeView({ hasRequest: true, items: [goalItem('ai', goalText)] }), running: true })
    assert.ok(findByClass(withGoal, 'ir-inline'))
    assert.equal(findByClass(withGoal, 'ir-dock-note'), null)
    assert.equal(findByClass(withGoal, 'ir-waiting-note'), null)
    assert.equal(findByClass(withGoal, 'ir-after-turn-note'), null)
    assert.ok(findByClass(withGoal, 'ir-fixed-summary'))
    assert.equal(findByClass(withGoal, 'ir-subtitle') !== null, true)
    const idle = renderDock(fixture, { view: makeView({ hasRequest: false }), running: true })
    assert.ok(findByClass(idle, 'ir-inline'))
    assert.equal(findByClass(idle, 'ir-waiting-note'), null)
    assert.equal(findByClass(idle, 'ir-after-turn-note'), null)
    assert.ok(findByClass(idle, 'ir-empty-guide'))
    const waiting = renderDock(fixture, { view: makeView({ hasRequest: true }), running: true })
    assert.ok(findByClass(waiting, 'ir-inline'))
    assert.equal(nodeText(findByClass(waiting, 'ir-waiting-note')), dict['empty.waitingBody'])
    assert.equal(findByClass(waiting, 'ir-dock-note'), null)
    assert.equal(findAll(waiting, node => node.tag === 'button' && nodeText(node) === dict['empty.addUnderstanding']).length, 1)
    const afterTurn = renderDock(fixture, { view: makeView({ hasRequest: true }), running: false })
    assert.ok(findByClass(afterTurn, 'ir-inline'))
    assert.equal(nodeText(findByClass(afterTurn, 'ir-after-turn-note')), dict['empty.unrecordedBody'])
    assert.equal(findByClass(afterTurn, 'ir-waiting-note'), null)
    fixture.runtime.dispose()
  }
})

test('review leads with the source-aware comparison and keeps the three choices distinct', async () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const { t, runtime } = fixture
    const goal = goalItem('confirmed', 'Export selected orders', { locked: true })
    const view = makeView({
      rev: 9, contentRev: 4, hasRequest: true, requestRef: { text: 'Export orders' },
      items: [goal], receipt: { revision: 3 },
      proposals: [{ itemId: goal.id, before: goal.text, after: 'Export filtered orders', why: 'proposed-change' }],
    })
    const pane = renderPanel(fixture, { view })
    const scroll = findByClass(pane, 'ir-scroll')
    assert.equal(scroll.children[0].props.key, 'proposals')
    const sections = scroll.children.map(child => child.props.key)
    assert.ok(sections.indexOf('request') > 0 && sections.indexOf('request') < sections.indexOf('goal-section'))
    const proposal = findByClass(scroll, 'ir-proposal')
    assert.equal(nodeText(findByClass(proposal, 'ir-before')), t('proposal.confirmedBefore') + goal.text)
    assert.equal(nodeText(findByClass(proposal, 'ir-after')), t('proposal.willDo') + view.proposals[0].after)
    assert.equal(byTag(proposal, 'del').length, 1)
    assert.equal(byTag(proposal, 'ins').length, 1)
    assert.equal(findByClass(pane, 'ir-said').tag, 'details')
    assert.equal(findByClass(pane, 'ir-overview'), null)
    const buttons = byTag(proposal, 'button')
    assert.deepEqual(buttons.map(nodeText), ['keepOriginal', 'acceptChange', 'editOwn'].map(key => t(key)))
    buttons[2].props.onClick()
    assert.equal(runtime.remoteCalls.length, 0, 'editing alone cannot accept or reject')
    for (const [index, action] of ['reject', 'accept'].entries()) {
      const fresh = renderPanel(fixture, { view })
      byTag(findByClass(fresh, 'ir-proposal'), 'button')[index].props.onClick()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(runtime.remoteCalls.length, index + 1)
      const payload = JSON.parse(runtime.remoteCalls[index].line.slice('/ir-intent '.length))
      assert.equal(payload.action, action)
      assert.equal(payload.itemId, goal.id)
      assert.equal(payload.baseRev, 9)
      assert.notEqual(payload.wake, true)
    }
    runtime.dispose()
  }
})

test('check breakdown uses only current criteria and evidence, never counts an old or unrelated success', () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const { t } = fixture
    const criteria = ['Scope', 'Privacy', 'Format', 'Totals'].map(text => ({
      id: text, text, source: 'ai', kind: 'criterion', rev: 1, locked: false,
    }))
    const view = makeView({
      items: [goalItem(), ...criteria], contentRev: 2, rev: 7,
      checks: [
        { criterionId: 'Scope', result: 'met', revision: 2, evidence: 'Only selected orders.' },
        { criterionId: 'Privacy', result: 'missed', revision: 2, evidence: 'Extra column.' },
        { criterionId: 'Format', result: 'met', revision: 1, evidence: 'Old format' },
        { criterionId: 'Other', result: 'met', revision: 2, evidence: 'Unrelated' },
      ],
    })
    const panel = renderPanel(fixture, { view })
    const summary = findByClass(panel, 'ir-overview')
    assert.equal(nodeText(findByClass(summary, 'ir-first-miss')), t('review.firstMiss', { text: 'Privacy' }))
    assert.deepEqual(findByClass(summary, 'ir-scale').children.map(node => node.props.style.flex), [1, 1, 2])
    assert.deepEqual(findByClass(summary, 'ir-legend').children.map(nodeText), [
      t('review.met', { count: 1 }), t('review.missed', { count: 1 }), t('review.unverified', { count: 2 }),
    ])
    assert.ok(nodeText(summary).includes(t('checks.notAcceptance')))
    assert.deepEqual(byTag(panel, 'pre').map(nodeText), ['Only selected orders.', 'Extra column.'])
    const expired = renderPanel(fixture, { view: { ...view, contentRev: 3 } })
    assert.equal(nodeText(findByClass(expired, 'ir-legend')), t('review.unverified', { count: 4 }))
    assert.equal(byTag(expired, 'pre').length, 0)
    assert.equal(findByClass(expired, 'ir-first-miss'), null)
    assert.equal(fixture.runtime.remoteCalls.length, 0)
    fixture.runtime.dispose()
  }
})

test('first-use examples stay out of real requests, and destructive controls sit under More', () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const { t } = fixture
    const empty = renderPanel(fixture, { view: makeView() })
    assert.ok(nodeText(findByClass(empty, 'ir-example')).includes(t('review.example')))
    assert.equal(findByClass(empty, 'ir-empty-purpose'), null)
    assert.equal(occurrences(nodeText(empty), t('subtitle')), 1)
    assert.equal(findByClass(empty, 'ir-fixed-summary'), null)
    const waiting = renderPanel(fixture, { view: makeView({ hasRequest: true }) })
    assert.equal(findByClass(waiting, 'ir-example'), null)
    const pane = renderPanel(fixture, { view: makeView({ items: [goalItem()] }) })
    const row = findByClass(pane, 'ir-item-goal')
    const more = findByClass(row, 'ir-more')
    assert.equal(more.tag, 'details')
    assert.equal(more.props.open, undefined)
    assert.equal(nodeText(byTag(more, 'summary')[0]), t('review.more'))
    assert.equal(byTag(more, 'button').filter(node => nodeText(node) === t('remove')).length, 1)
    assert.equal(nodeText(findByClass(row, 'ir-btn-accent')), t('confirm'))
    assert.equal(nodeText(findByClass(row, 'ir-btn-secondary')), t('edit'))
    assert.ok(nodeText(pane).includes(t('review.mode.balance')))
    assert.ok(byTag(pane, 'svg').every(icon => icon.props['aria-hidden'] === true))
    assert.equal(fixture.runtime.remoteCalls.length, 0)
    fixture.runtime.dispose()
  }
})

test('a parent draft previews every affected item before rejection and explains blocked undo', () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const { t } = fixture
    const goal = goalItem('ai', 'Order export plan')
    const child = { ...goal, id: 'scope', parentId: goal.id, kind: 'outcome', text: 'Selected orders' }
    const locked = { ...child, id: 'limit', parentId: child.id, kind: 'boundary', source: 'confirmed', locked: true, text: 'Exclude contact details' }
    const items = [goal, child, locked]
    const view = makeView({
      items, history: items.map(item => ({
        actor: 'ai', action: 'propose', changeId: 'draft', revision: 1, itemId: item.id, before: null, after: item,
      })),
    })
    const pane = renderPanel(fixture, { view })
    for (const [index, kind] of ['goal', 'outcome'].entries()) {
      const row = findByClass(pane, `ir-item-${kind}`)
      const preview = findByClass(row, 'ir-reject')
      assert.equal(preview.tag, 'details')
      assert.equal(preview.props.open, undefined)
      assert.deepEqual(byTag(preview, 'li').map(nodeText), items.slice(index).map(item => item.text))
      assert.equal(nodeText(byTag(preview, 'button')[0]), t('review.rejectGroup'))
      assert.ok(nodeText(findByClass(row, 'ir-more')).includes(t('review.undoBlocked')))
      assert.equal(byTag(row, 'button').some(button => nodeText(button) === t('undo')), false)
    }
    const leaf = findByClass(pane, 'ir-item-boundary')
    assert.equal(findByClass(leaf, 'ir-reject'), null)
    assert.equal(byTag(leaf, 'button').some(button => nodeText(button) === t('undo')), true)
    assert.equal(fixture.runtime.remoteCalls.length, 0)
    fixture.runtime.dispose()
  }
})

test('only the latest single rejected draft has an undo offer, never a kept proposal or an entire group', () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const goal = goalItem('confirmed', 'Weekly report')
    const removed = { ...goal, id: 'limit', kind: 'boundary', source: 'ai', locked: false, text: 'Local settings stay unchanged' }
    const first = { action: 'reject', itemId: 'other', revision: 1, changeId: 'old', before: { ...removed, id: 'other', text: 'Another draft' }, after: null, actor: 'user' }
    const last = { ...first, itemId: removed.id, revision: 2, changeId: 'last', before: removed }
    const receipt = { changeId: 'last', revision: 2, phase: 'acknowledged', messageId: 'sample' }
    const show = (history, contentRev = 2) => findByClass(renderPanel(fixture, {
      view: makeView({ items: [goal], history, receipt, contentRev }),
    }), 'ir-rejected')
    const offer = show([first, last])
    assert.equal(nodeText(offer), fixture.t('review.rejected', { text: removed.text }) + fixture.t('undo'))
    byTag(offer, 'button')[0].props.onClick()
    assert.equal(fixture.runtime.remoteCalls.length, 0, 'undo needs explicit confirmation')
    assert.equal(show([first, last], 3), null)
    assert.equal(show([first, { ...last, after: removed }]), null)
    assert.equal(show([{ ...first, changeId: 'last', revision: 2 }, last]), null)
    fixture.runtime.dispose()
  }
})

test('receipts share one container and status-dot treatment for every phase, including superseded', () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const dict = fixture.dictionaries[locale]
    const goal = goalItem('confirmed', 'Weekly report')
    const history = [{ actor: 'user', action: 'edit', changeId: 'c1', revision: 3, itemId: goal.id, before: null, after: goal }]
    const base = makeView({ hasRequest: true, items: [goal], history, contentRev: 3, rev: 3 })
    const cases = [
      ['acknowledged', 'ir-receipt-ack', undefined],
      ['undelivered', 'ir-receipt-warn', undefined],
      ['queued', 'ir-receipt-pending', { 'next-step': [{ id: 'm1' }] }],
      ['entered', 'ir-receipt-pending', undefined],
      ['unanswered', 'ir-receipt-pending', undefined],
    ]
    for (const [phase, statusClass, inbox] of cases) {
      const panel = renderPanel(fixture, {
        view: { ...base, receipt: { changeId: 'c1', revision: 3, phase, messageId: 'm1' } },
        inbox,
      })
      const receipt = findByClass(panel, 'ir-receipt')
      assert.ok(receipt, `${locale}/${phase}`)
      assert.equal(hasClass(receipt, 'ir-section'), false)
      const heading = byTag(findByClass(receipt, 'ir-section-head'), 'h3')[0]
      assert.equal(nodeText(heading), dict['sections.receipt'])
      assert.equal(heading.props.className, undefined)
      assert.equal(heading.props.style, undefined)
      assert.equal(findByClass(receipt, 'ir-section-head-h3'), null)
      const status = findByClass(receipt, 'ir-receipt-status')
      assert.ok(status)
      assert.equal(nodeText(status), dict[`receipt.${phase}`])
      assert.equal(hasClass(status, statusClass), true, `${locale}/${phase}`)
      assert.equal(hasClass(status, 'ir-receipt-ack') && phase !== 'acknowledged', false)
      assert.equal(hasClass(status, 'ir-receipt-warn') && phase !== 'undelivered', false)
      assert.equal(findAll(panel, node => node.props?.style !== undefined && JSON.stringify(node.props.style).includes('dsw-alias')).length, 0)
    }
    // Superseded keeps the same container and heading, with neutral pending status copy and no legacy class.
    const superseded = renderPanel(fixture, {
      view: { ...base, contentRev: 4, receipt: { changeId: 'c1', revision: 3, phase: 'acknowledged', messageId: 'm1' } },
    })
    const box = findByClass(superseded, 'ir-receipt')
    assert.ok(box)
    assert.ok(hasClass(box, 'ir-receipt-pending'))
    assert.equal(nodeText(byTag(findByClass(box, 'ir-section-head'), 'h3')[0]), dict['sections.receipt'])
    assert.equal(nodeText(findByClass(box, 'ir-receipt-status')), dict['receipt.superseded'])
    assert.ok(hasClass(findByClass(box, 'ir-receipt-status'), 'ir-receipt-pending'))
    assert.equal(findByClass(superseded, 'ir-section-head-h3'), null)
    const css = cssText(superseded)
    const receiptRule = cssDeclarations(css, '.ir-receipt')
    assert.match(receiptRule, /background:\s*var\(--ir-raised\)/u)
    assert.match(receiptRule, /border-inline-start:\s*3px solid var\(--ir-muted\)/u)
    assert.match(receiptRule, /border-radius:\s*12px/u)
    assert.match(cssDeclarations(css, '.ir-receipt-ack'), /--ir-signal:\s*var\(--ir-accepted\)/u)
    assert.match(cssDeclarations(css, '.ir-receipt-warn'), /--ir-signal:\s*var\(--ir-review\)/u)
    assert.match(cssDeclarations(css, '.ir-receipt-pending'), /--ir-signal:\s*var\(--ir-muted\)/u)
    assert.match(cssDeclarations(css, '.ir-receipt-status'), /color:\s*var\(--ir-ink\)/u)
    assert.match(cssDeclarations(css, '.ir-receipt-status::before'), /background:\s*var\(--ir-signal/u)
    assert.match(css, /\.ir-receipt:has\(\.ir-receipt-ack\)\s*\{\s*border-inline-start-color:\s*var\(--ir-accepted\)/u)
    fixture.runtime.dispose()
  }
})

test('unverified criteria explain missing evidence once in the overview instead of under every row', () => {
  for (const locale of ['zh', 'en']) {
    const fixture = createRenderFixture({ locale })
    const { t } = fixture
    const criteria = ['Scope', 'Privacy', 'Format'].map(text => ({
      id: text, text, source: 'ai', kind: 'criterion', rev: 1, locked: false,
    }))
    const view = makeView({ contentRev: 1, hasRequest: true, items: [goalItem(), ...criteria], checks: [] })
    const panel = renderPanel(fixture, { view })
    assert.equal(findAll(panel, node => hasClass(node, 'ir-check-note')).length, 0)
    assert.equal(nodeText(panel).includes(t('checks.unverifiedNote')), false)
    assert.equal(occurrences(nodeText(panel), t('review.waiting')), 1)
    const overview = findByClass(panel, 'ir-overview')
    assert.ok(overview)
    assert.ok(nodeText(overview).includes(t('review.waiting')))
    assert.equal(findAll(panel, node => hasClass(node, 'ir-check-row')).length, criteria.length)
    assert.equal(findAll(panel, node => node.tag === 'pre').length, 0)
    // The dictionary key itself stays available for future copy without being repeated per row.
    assert.equal(typeof fixture.dictionaries[locale]['checks.unverifiedNote'], 'string')
    assert.match(cssDeclarations(cssText(panel), '.ir-overview'), /border-radius:\s*14px/u)
    fixture.runtime.dispose()
  }
})

test('CSS uses only whitelisted host tokens, the four-step type scale, and required state styles', () => {
  const fixture = createRenderFixture()
  const css = cssText(renderPanel(fixture, { view: makeView({ hasRequest: true, items: [goalItem('ai', '给订单页做一份导出方案')] }) }))
  const allowed = new Set([
    '--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary', '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary', '--dsw-alias-state-idle-primary', '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary',
    '--dsw-alias-specific-sidebar-fill',
  ])
  const referenced = [...new Set([...css.matchAll(/var\(\s*(--[a-z0-9-]+)/gu)].map(match => match[1]))]
  const external = referenced.filter(token => !token.startsWith('--ir-') && token !== '--dsh-content-font-size')
  assert.ok(external.length > 0)
  for (const token of external) assert.equal(allowed.has(token), true, `not in host whitelist: ${token}`)
  // No literal colors anywhere: only var(...), color-mix(in srgb, ...), transparent and currentColor are used.
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/u)
  assert.doesNotMatch(css, /\b(?:rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\s*\(/iu)
  assert.doesNotMatch(css, /(?:^|[;{\s])(?:color|background(?:-color)?|border(?:-[a-z]+)?-color|outline):\s*[^;]*\b(?:white|black|red|green|blue|yellow|orange|purple|gray|grey)\b/imu)
  // Root tokens and the four-step scale.
  assert.match(css, /--ir-raised:\s*color-mix\(in srgb, var\(--ir-ink\) 4%, var\(--ir-paper\)\)/u)
  assert.match(css, /--ir-line:\s*var\(--dsw-alias-border-l2\)/u)
  assert.match(css, /--ir-rule:\s*var\(--dsw-alias-border-l1\)/u)
  assert.match(css, /--ir-text-sm:\s*\.875em/u)
  assert.match(css, /--ir-text-md:\s*1em/u)
  assert.match(css, /--ir-text-lg:\s*1\.15em/u)
  assert.match(css, /--ir-text-xl:\s*1\.3em/u)
  assert.doesNotMatch(css, /font-size:\s*\.(?:78|82|84|86|88|9|92|93|96)em/u)
  const sizes = [...css.matchAll(/font-size:\s*([^;}]+)/gu)].map(match => match[1].trim())
  const allowedSizes = new Set(['var(--dsh-content-font-size, 14px)', '14px', '12px', '1em', 'var(--ir-text-sm)', 'var(--ir-text-md)', 'var(--ir-text-lg)', 'var(--ir-text-xl)'])
  for (const size of sizes) assert.equal(allowedSizes.has(size), true, `unexpected font-size: ${size}`)
  // Structural and visual rules called out by the plan.
  const inlineRule = cssDeclarations(css, '.ir-inline')
  assert.match(inlineRule, /background:\s*var\(--ir-raised\)/u)
  assert.match(inlineRule, /border:\s*1px solid var\(--ir-line\)/u)
  assert.match(inlineRule, /border-radius:\s*16px/u)
  assert.match(inlineRule, /max-height:\s*min\(74vh, 780px\)/u)
  const scrollRule = cssDeclarations(css, '.ir-scroll')
  assert.match(scrollRule, /padding:\s*20px/u)
  assert.match(scrollRule, /gap:\s*20px/u)
  const narrow = cssBlock(css, '@container (max-width: 380px)')
  assert.notEqual(narrow, '')
  assert.match(cssDeclarations(narrow, '.ir-scroll'), /padding:\s*14px/u)
  assert.match(cssDeclarations(narrow, '.ir-scroll'), /gap:\s*16px/u)
  assert.match(cssDeclarations(narrow, '.ir-subtitle'), /display:\s*none/u)
  const headRule = cssDeclarations(css, '.ir-sticky-head')
  assert.match(headRule, /padding:\s*14px 20px 12px/u)
  assert.match(headRule, /gap:\s*10px/u)
  assert.doesNotMatch(headRule, /max-height|overflow/u)
  const fixedRule = cssDeclarations(css, '.ir-fixed-summary')
  assert.match(fixedRule, /background:\s*var\(--ir-raised\)/u)
  assert.match(fixedRule, /border-radius:\s*10px/u)
  assert.match(fixedRule, /padding:\s*8px 10px/u)
  assert.match(fixedRule, /border-inline-start:\s*2px solid var\(--ir-pen\)/u)
  assert.match(cssDeclarations(css, '.ir-mode.is-active'), /background:\s*var\(--dsw-alias-bg-layer-1\)/u)
  assert.match(cssDeclarations(css, '.ir-item'), /padding:\s*10px 0/u)
  assert.match(cssDeclarations(css, '.ir-item'), /border-inline-start:\s*0/u)
  assert.match(cssDeclarations(css, '.ir-goal-section'), /border-radius:\s*18px/u)
  assert.match(cssDeclarations(css, '.ir-goal-section'), /padding:\s*18px/u)
  assert.match(cssDeclarations(css, '.ir-goal-section'), /box-shadow:\s*0 1px 2px color-mix\(in srgb, var\(--ir-ink\) 6%, transparent\)/u)
  assert.match(cssDeclarations(css, '.ir-item-goal .ir-item-text'), /font-size:\s*var\(--ir-text-xl\)/u)
  assert.match(cssDeclarations(css, '.ir-item-goal .ir-item-text'), /font-weight:\s*650/u)
  // Actions: base size, inline size, primary/accent/secondary/danger colors, focus and motion preferences.
  const baseButton = cssDeclarations(css, '.ir-root button')
  assert.match(baseButton, /min-height:\s*36px/u)
  assert.match(baseButton, /border-radius:\s*12px/u)
  assert.match(baseButton, /padding:\s*0 12px/u)
  assert.match(baseButton, /font-size:\s*1em/u)
  assert.match(baseButton, /transition:\s*transform 120ms[^;]*background-color 120ms[^;]*border-color 120ms[^;]*color 120ms/u)
  const inlineButtons = '.ir-root .ir-row-actions button'
  const inlineDecl = cssDeclarations(css, inlineButtons)
  assert.match(inlineDecl, /min-height:\s*30px/u)
  assert.match(inlineDecl, /border-radius:\s*8px/u)
  assert.match(inlineDecl, /padding:\s*0 10px/u)
  assert.match(inlineDecl, /font-size:\s*var\(--ir-text-sm\)/u)
  const primary = cssDeclarations(css, '.ir-root .ir-btn-primary')
  assert.match(primary, /background:\s*var\(--ir-pen\)/u)
  assert.match(primary, /color:\s*var\(--ir-paper\)/u)
  assert.match(primary, /font-weight:\s*650/u)
  const accent = cssDeclarations(css, '.ir-root .ir-btn-accent')
  assert.match(accent, /--ir-wash/u)
  assert.match(accent, /--ir-line/u)
  assert.match(accent, /color:\s*var\(--ir-ink\)/u)
  assert.match(cssDeclarations(css, '.ir-root .ir-btn-secondary'), /background:\s*var\(--ir-raised\)/u)
  assert.match(cssDeclarations(css, '.ir-root .ir-btn-secondary'), /border-color:\s*var\(--ir-line\)/u)
  const ghost = cssDeclarations(css, '.ir-root .ir-btn-ghost')
  assert.match(ghost, /background:\s*transparent/u)
  assert.match(cssDeclarations(css, '.ir-root .ir-btn-link'), /background:\s*transparent/u)
  const danger = cssDeclarations(css, '.ir-root .ir-btn-danger')
  assert.match(danger, /background:\s*transparent/u)
  assert.match(danger, /color:\s*color-mix\(in srgb, var\(--ir-missed\)/u)
  assert.match(css, /\.ir-root button\.ir-btn-danger:enabled:hover[^{]*\{[^}]*color-mix\(in srgb, var\(--ir-missed\) 10%, transparent\)/u)
  assert.match(cssDeclarations(css, '.ir-root button:disabled'), /opacity:\s*\.45/u)
  assert.match(css, /transform:\s*scale\(\.97\)/u)
  assert.match(cssDeclarations(css, '.ir-root button:focus-visible'), /outline:\s*2px solid var\(--ir-pen\)/u)
  assert.match(cssDeclarations(css, '.ir-root button:focus-visible'), /outline-offset:\s*2px/u)
  const coarse = cssBlock(css, '@media (pointer: coarse)')
  assert.match(coarse, /min-height:\s*44px/u)
  assert.match(coarse, /\.ir-root \.ir-row-actions button/u)
  assert.match(coarse, /\.ir-root \.ir-btn-link/u)
  const reduced = cssBlock(css, '@media (prefers-reduced-motion: reduce)')
  assert.match(reduced, /animation:\s*none !important/u)
  assert.match(reduced, /transition:\s*none !important/u)
  assert.match(reduced, /transform:\s*none/u)
  // Waiting / after-turn styles and the restrained warm indicator.
  const titleIcon = cssDeclarations(css, '.ir-title .ir-icon')
  assert.match(titleIcon, /width:\s*32px/u)
  assert.match(titleIcon, /height:\s*32px/u)
  assert.match(titleIcon, /padding:\s*6px/u)
  assert.match(cssDeclarations(css, '.ir-start'), /background:\s*var\(--ir-raised\)/u)
  assert.match(cssDeclarations(css, '.ir-start'), /border-radius:\s*16px/u)
  assert.match(cssDeclarations(css, '.ir-start'), /padding:\s*20px/u)
  assert.match(cssDeclarations(css, '.ir-waiting'), /border-inline-start:\s*3px solid var\(--ir-review\)/u)
  assert.match(cssDeclarations(css, '.ir-after-turn'), /border-inline-start:\s*3px solid var\(--ir-line\)/u)
  const waitingNote = cssDeclarations(css, '.ir-waiting-note')
  assert.match(waitingNote, /font-weight:\s*500/u)
  assert.match(waitingNote, /line-height:\s*1\.65/u)
  assert.match(waitingNote, /max-width:\s*44em/u)
  assert.match(waitingNote, /text-wrap:\s*pretty/u)
  const afterNote = cssDeclarations(css, '.ir-after-turn-note')
  assert.match(afterNote, /line-height:\s*1\.65/u)
  const breathe = cssBlock(css, '@keyframes ir-breathe')
  assert.match(breathe, /opacity:\s*\.55/u)
  assert.doesNotMatch(breathe, /transform/u)
  assert.match(cssDeclarations(css, '.ir-empty-title'), /font-size:\s*var\(--ir-text-lg\)/u)
  // Dock note: wraps the whole sentence at every width and has warm and quiet variants.
  const dockNote = cssDeclarations(css, '.ir-dock-note')
  assert.match(dockNote, /display:\s*flex/u)
  assert.match(dockNote, /gap:\s*8px/u)
  assert.match(dockNote, /font-size:\s*var\(--ir-text-md\)/u)
  assert.match(dockNote, /line-height:\s*1\.5/u)
  assert.match(dockNote, /overflow-wrap:\s*anywhere/u)
  assert.match(dockNote, /border-inline-start:\s*2px solid var\(--ir-review\)/u)
  assert.match(dockNote, /background:\s*color-mix\(in srgb, var\(--ir-review\) 6%, var\(--ir-paper\)\)/u)
  assert.match(dockNote, /border-radius:\s*10px/u)
  assert.match(dockNote, /padding:\s*8px 12px/u)
  const quietNote = cssDeclarations(css, '.ir-dock-note-quiet')
  assert.match(quietNote, /border-inline-start-color:\s*var\(--ir-line\)/u)
  assert.match(quietNote, /background:\s*var\(--ir-raised\)/u)
  assert.match(cssDeclarations(css, '.ir-dock-root'), /gap:\s*6px/u)
  assert.match(cssDeclarations(css, '.ir-dock'), /border-radius:\s*14px/u)
  assert.match(cssDeclarations(css, '.ir-dock'), /padding:\s*6px 8px 6px 12px/u)
  assert.match(cssDeclarations(css, '.ir-root .ir-dock-open'), /background:\s*var\(--ir-pen\)/u)
  assert.match(cssDeclarations(css, '.ir-root .ir-dock-open'), /color:\s*var\(--ir-paper\)/u)
  assert.match(cssDeclarations(css, '.ir-root .ir-dock-mode'), /background:\s*transparent/u)
  assert.equal((css.match(/@container ir-dock \(max-width: 380px\)/gu) ?? []).length, 1)
  assert.match(cssDeclarations(css, '.ir-spinner'), /animation:\s*ir-spin/u)
  fixture.runtime.dispose()
})

test('host entry, src brand copy and release workflow share the public identity while internal kinds stay', () => {
  const index = read('index.js')
  assert.match(index, /export const name = 'dsh-myintent'/u)
  assert.match(index, /throw new Error\('dsh-myintent requires sessionProjections, commands, and tools services'\)/u)
  const commands = read('src/commands.js')
  assert.equal(commands.includes('Intent-Router'), false)
  assert.equal((commands.match(/\[dsh-myintent\]/gu) ?? []).length, 3)
  assert.equal(commands.includes("kind: 'intent-router'"), true)
  assert.equal(commands.includes("type: 'intent-router/change'"), true)
  assert.equal(commands.includes("name: 'ir-intent'"), true)
  assert.match(commands, /Read or update the dsh-myintent state for this session\./u)
  const tool = read('src/tool.js')
  assert.equal(tool.includes('Intent-Router'), false)
  assert.match(tool, /in the dsh-myintent pane is not host tool approval/u)
  assert.match(tool, /throw new Error\('dsh-myintent requires a session\.'\)/u)
  assert.equal(tool.includes('intent_alignment'), true)
  assert.equal(read('src/contract.js').includes('dsh-myintent'), true)
  assert.equal(read('src/projection.js').includes('dsh-myintent'), true)
  const helper = read('scripts/release.mjs')
  assert.match(helper, /export const PACKAGE_NAME = 'dsh-myintent'/u)
  const workflow = read('.github/workflows/release.yml')
  assert.equal(workflow.includes('dsh-intent-router'), false)
  assert.equal(workflow.includes("- 'dsh-myintent@*'"), true)
  assert.equal(workflow.includes('Existing annotated tag (for example dsh-myintent@2.0.0)'), true)
  assert.equal(workflow.includes('^dsh-myintent@([0-9]+\\.[0-9]+\\.[0-9]+)$'), true)
  assert.equal((workflow.match(/--name dsh-myintent/gu) ?? []).length, 2)
  assert.match(workflow, /id-token: write/u)
  assert.ok(workflow.indexOf('Stage the GitHub Release draft') < workflow.indexOf('Publish the built tarball through npm Trusted Publishing'))
  assert.ok(workflow.indexOf('Publish the built tarball through npm Trusted Publishing') < workflow.indexOf('Publish the staged GitHub Release'))
})

test('shortText stays only on the non-dock summaries; dock sources its copy from the dictionaries', () => {
  const client = read('client.js')
  const calls = [...client.matchAll(/(?<!function )shortText\(([^)]*)\)/gu)].map(match => match[1]).sort()
  assert.deepEqual(calls, ['item.text, 100', 'outcome.text, 60', 'parentTitle, 60'])
  const dockSource = client.slice(client.indexOf('function IntentDock'), client.indexOf("inject: ['slots', 'locale']"))
  assert.ok(dockSource.length > 0)
  assert.doesNotMatch(dockSource, /shortText\(/u)
  assert.doesNotMatch(client, /正在总结|正在生成|AI is summarizing/iu)
})
