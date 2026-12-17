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

function loadClientModule(innerWidth = 1200) {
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
  const React = {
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
  const { id, module } = loadClientModule(innerWidth)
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
  assert.equal(pkg.name, 'dsh-intent-router')
  assert.equal(pkg.version, '0.1.0')
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'MIT')
  assert.equal(pkg.engines.dsh, '^0.3.0-rc.2')
  assert.equal(pkg.description.length > 20, true)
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
  assert.match(patch, /id:\s*dsh-intent-router/u)
  assert.match(patch, /name:\s*dsh-intent-router/u)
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
  assert.equal(zh.meta.title, 'Intent-Router · 意图')
  assert.equal(zh.meta.description, '看清 AI 理解的目标和边界，随时纠正并核对结果。')
  assert.equal(en.meta.title, 'Intent-Router · Intent')
  assert.equal(en.meta.description.length > 20, true)
  assert.deepEqual(Object.keys(zh.meta).sort(), ['description', 'title'])
  assert.deepEqual(Object.keys(en.meta).sort(), ['description', 'title'])
  assert.equal(zh.meta.title.includes('Intent-Router'), true)
  assert.equal(en.meta.title.includes('Intent-Router'), true)
  const client = read('client.js')
  assert.match(client, /title: 'Intent-Router · 意图'/u)
  assert.match(client, /subtitle: '看清 AI 理解的目标和边界，随时纠正并核对结果'/u)
  assert.doesNotMatch(client, /dangerouslySetInnerHTML|innerHTML\s*=|eval\(|new Function/iu)
  const requires = [...client.matchAll(/require\(([^)]+)\)/gu)].map(match => match[1].trim())
  assert.deepEqual(requires, ["'react'"], 'only React is required; no Harness package is imported')
  assert.match(client, /window\.__ModuleLoader__\.load\(\{\s*id: 'dsh-intent-router'/u)
  assert.match(client, /focus-visible/u)
  assert.match(client, /prefers-reduced-motion/u)
  assert.match(client, /aria-live/u)
  assert.match(client, /role: 'radiogroup'/u)
  assert.doesNotMatch(client, /--dsw-alias-[a-z0-9-]+:\s*#/u)
})

test('client dictionaries have parity, correct labels, and no internal implementation terms', () => {
  const runtime = createClientRuntime()
  assert.equal(runtime.id, 'dsh-intent-router')
  assert.deepEqual(plain(runtime.module.inject), ['slots', 'locale'])
  const dicts = runtime.localeDictionaries.intentRouter
  assert.deepEqual(Object.keys(dicts).sort(), ['en', 'zh'])
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())
  assert.equal(dicts.zh.title, 'Intent-Router · 意图')
  assert.equal(dicts.en.title, 'Intent-Router · Intent')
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
  assert.equal(runtime.dock.definition.id, 'dsh-intent-router')
  assert.equal(runtime.dock.definition.order, 30)
  assert.equal(runtime.dock.definition.locale, 'intentRouter')
  assert.equal(runtime.panel.definition.name, 'sidebar.right.pane.tab')
  assert.equal(runtime.panel.definition.key, 'dsh-intent-router')
  assert.equal(runtime.panel.definition.locale, 'intentRouter')
  assert.equal(runtime.tabTypes.length, 1)
  assert.equal(runtime.tabTypes[0].id, 'dsh-intent-router')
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
