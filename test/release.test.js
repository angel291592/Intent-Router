import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildPackage,
  compareSemver,
  contentDigest,
  registryCheck,
  registryVerify,
  selectPackageFiles,
} from '../scripts/release.mjs'

const TREE = [
  'package.json',
  'LICENSE',
  'docs/npm/README.md',
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'src/commands.js',
  'src/contract.js',
  'src/projection.js',
  'src/tool.js',
  'docs/plans/private.md',
  'test/release.test.js',
]

function manifest(files) {
  return { name: 'dsh-myintent', version: '2.0.0', files }
}

function sri(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

test('package selection maps the plugin-only README and rejects private paths', () => {
  const selected = selectPackageFiles(manifest(['index.js', 'client.js', 'src', 'cordis.patch.yml', 'locale/*.json', 'icon.svg']), TREE)
  assert.equal(selected.length, 13)
  assert.deepEqual(selected.find(entry => entry.destination === 'README.md'), { source: 'docs/npm/README.md', destination: 'README.md' })
  assert.ok(selected.every(entry => !entry.source.startsWith('docs/plans/') && !entry.source.startsWith('test/')))
  assert.throws(
    () => selectPackageFiles(manifest(['index.js', 'test']), TREE),
    /destination not allowed: test\/release\.test\.js/,
  )
  assert.throws(
    () => selectPackageFiles({ ...manifest(['index.js']), name: 'other-package' }, TREE),
    /unexpected package name/,
  )
})

test('content digest is order-independent and changes with file bytes or path', () => {
  const a = { path: 'a.txt', bytes: Buffer.from('a') }
  const b = { path: 'b.txt', bytes: Buffer.from('b') }
  assert.equal(contentDigest([a, b]), contentDigest([b, a]))
  assert.notEqual(contentDigest([a, b]), contentDigest([{ ...a, bytes: Buffer.from('A') }, b]))
  assert.notEqual(contentDigest([a, b]), contentDigest([{ ...a, path: 'c.txt' }, b]))
  assert.match(contentDigest([a, b]), /^[0-9a-f]{64}$/)
})

test('buildPackage packs committed raw blobs and refuses a digest mismatch', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ir-release-test-'))
  try {
    const out = path.join(temp, 'build')
    const result = buildPackage({ ref: 'HEAD', outDir: out })
    assert.equal(result.name, 'dsh-myintent')
    assert.equal(result.version, '2.0.0')
    assert.equal(result.files.length, 13)
    assert.deepEqual(result.files, [...result.files].sort())
    assert.match(result.sha256, /^[0-9a-f]{64}$/)
    assert.match(result.contentSha256, /^[0-9a-f]{64}$/)
    assert.equal(result.size, fs.statSync(result.tarball).size)
    const stagedReadme = fs.readFileSync(path.join(out, 'stage', 'README.md'))
    const committedReadme = execFileSync('git', ['cat-file', 'blob', 'HEAD:docs/npm/README.md'], { maxBuffer: 1024 * 1024 })
    assert.deepEqual(stagedReadme, committedReadme)
    assert.deepEqual(
      execFileSync('tar', ['-tzf', result.tarball], { encoding: 'utf8' }).trim().split(/\r?\n/).sort(),
      result.files.map(file => `package/${file}`).sort(),
    )
    assert.throws(() => buildPackage({ ref: 'HEAD', outDir: out }), /output directory must be empty/)
    assert.throws(
      () => buildPackage({ ref: 'HEAD', outDir: path.join(temp, 'mismatch'), expectedContentSha256: '0'.repeat(64) }),
      /tag content digest mismatch/,
    )
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test('registryCheck stops on occupied versions and latest rollback', async () => {
  const target = '2.0.0'
  const existing = { 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': {} } }
  await assert.rejects(
    () => registryCheck({ name: 'dsh-myintent', version: target, fetchImpl: async () => jsonResponse(existing) }),
    /already exists; refusing to overwrite/,
  )
  const newerLatest = { 'dist-tags': { latest: '3.0.0' }, versions: { '3.0.0': {} } }
  await assert.rejects(
    () => registryCheck({ name: 'dsh-myintent', version: target, fetchImpl: async () => jsonResponse(newerLatest) }),
    /refusing to publish 2.0.0 over latest 3.0.0/,
  )
  const available = await registryCheck({
    name: 'dsh-myintent',
    version: target,
    fetchImpl: async () => jsonResponse({ 'dist-tags': { latest: '1.1.0' }, versions: { '1.1.0': {} } }),
  })
  assert.equal(available.status, 'available')
  assert.equal(available.latest, '1.1.0')
  assert.equal(compareSemver('2.0.0', '1.1.0'), 1)
  assert.equal(compareSemver('2.0.0-rc.1', '2.0.0'), -1)
  assert.equal(compareSemver('2.0.0', '2.0.0'), 0)
})

test('registryVerify waits for the version and checks downloaded bytes', async () => {
  const bytes = Buffer.from('deterministic tarball fixture')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const integrity = sri(bytes)
  let packumentCalls = 0
  let sleeps = 0
  const fetchImpl = async (url) => {
    if (url === 'https://registry.example/pkg.tgz') return new Response(bytes, { status: 200 })
    packumentCalls += 1
    if (packumentCalls === 1) return jsonResponse({ 'dist-tags': { latest: '1.1.0' }, versions: { '1.1.0': {} } })
    return jsonResponse({
      'dist-tags': { latest: '2.0.0' },
      versions: {
        '2.0.0': {
          dist: {
            integrity,
            tarball: 'https://registry.example/pkg.tgz',
            attestations: { url: 'https://registry.example/attestation' },
          },
        },
      },
    })
  }
  const verified = await registryVerify({
    name: 'dsh-myintent',
    version: '2.0.0',
    sha256,
    integrity,
    registry: 'https://registry.example',
    timeoutMs: 1000,
    intervalMs: 10,
    fetchImpl,
    sleepImpl: async () => { sleeps += 1 },
  })
  assert.equal(verified.status, 'verified')
  assert.equal(verified.sha256, sha256)
  assert.equal(verified.attestationUrl, 'https://registry.example/attestation')
  assert.equal(packumentCalls, 2)
  assert.equal(sleeps, 1)

  const wrongFetch = async (url) => {
    if (url === 'https://registry.example/pkg.tgz') return new Response(Buffer.from('different'), { status: 200 })
    return jsonResponse({ 'dist-tags': { latest: '2.0.0' }, versions: { '2.0.0': { dist: { integrity, tarball: url } } } })
  }
  await assert.rejects(
    () => registryVerify({
      name: 'dsh-myintent', version: '2.0.0', sha256, integrity, registry: 'https://registry.example',
      timeoutMs: 0, intervalMs: 1, fetchImpl: wrongFetch, sleepImpl: async () => {},
    }),
    /does not match the locally built bytes/,
  )
})
