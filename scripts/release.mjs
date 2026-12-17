#!/usr/bin/env node
// Build and verify the plugin-only release artifact without writing npm tokens.
// Usage:
//   node scripts/release.mjs build --rev <commit> --out <fresh-dir> [--expected-content-sha256 <hex>]
//   node scripts/release.mjs registry-check --name <package> --version <version> [--registry <url>]
//   node scripts/release.mjs registry-verify --name <package> --version <version> --sha256 <hex> --integrity <sha512> [--registry <url>]

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export const PACKAGE_NAME = 'dsh-intent-router'
export const REGISTRY = 'https://registry.npmjs.org'

const ALLOWED_DESTINATIONS = [
  /^README\.md$/,
  /^LICENSE$/,
  /^package\.json$/,
  /^index\.js$/,
  /^client\.js$/,
  /^cordis\.patch\.yml$/,
  /^icon\.svg$/,
  /^src\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.js$/,
  /^locale\/[A-Za-z0-9_.-]+\.json$/,
]

const PRIVATE_CONTENT = [
  ['local-absolute-path', /[A-Za-z]:[\\/]Users[\\/]|\/Users\/[A-Za-z0-9._-]+\/|\/home\/[a-z][a-z0-9._-]*\//],
  ['private-host', /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/],
  ['credential', /\bsk-[A-Za-z0-9]{20,}|\bghp_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bnpm_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bBearer\s+[A-Za-z0-9._-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/],
]

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export class ReleaseError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ReleaseError'
  }
}

function requireValue(condition, message) {
  if (!condition) throw new ReleaseError(message)
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function sha1Hex(value) {
  return createHash('sha1').update(value).digest('hex')
}

function integrity(value) {
  return `sha512-${createHash('sha512').update(value).digest('base64')}`
}

function byPath(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function git(args, options = {}) {
  try {
    return execFileSync('git', args, { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options })
  } catch (error) {
    const detail = error?.stderr ? String(error.stderr).trim() : ''
    throw new ReleaseError(`git ${args[0]} failed${detail ? `: ${detail}` : ''}`)
  }
}

function globToRegExp(pattern) {
  let source = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (char === '?') {
      source += '[^/]'
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
    }
  }
  return new RegExp(`${source}$`)
}

function matchesPattern(file, pattern) {
  if (pattern.includes('*') || pattern.includes('?')) return globToRegExp(pattern).test(file)
  return file === pattern || file.startsWith(`${pattern}/`)
}

/**
 * Select only the package's public files from the committed tree and map the
 * plugin-only README into the staged package root. Throws on ambiguous paths.
 */
export function selectPackageFiles(packageJson, treePaths) {
  requireValue(packageJson?.name === PACKAGE_NAME, `unexpected package name: ${String(packageJson?.name)}`)
  requireValue(Array.isArray(packageJson.files) && packageJson.files.length > 0, 'package.json has no files allowlist')
  const tree = new Set(treePaths)
  requireValue(tree.has('package.json'), 'committed tree has no package.json')
  requireValue(tree.has('LICENSE'), 'committed tree has no LICENSE')
  requireValue(tree.has('docs/npm/README.md'), 'committed tree has no plugin-only README')

  const files = []
  for (const rawPattern of packageJson.files) {
    requireValue(typeof rawPattern === 'string' && rawPattern.length > 0, 'invalid package files entry')
    const pattern = rawPattern.replace(/^\.\//, '')
    requireValue(!path.isAbsolute(pattern) && !pattern.includes('\\'), `unsafe package files entry: ${rawPattern}`)
    requireValue(!pattern.split('/').includes('..'), `unsafe package files entry: ${rawPattern}`)
    for (const file of tree) {
      if (file === 'README.md') continue
      if (!file.includes('/') && (file === 'LICENSE' || file === 'README.md')) continue
      if (matchesPattern(file, pattern) && !files.includes(file)) files.push(file)
    }
  }
  for (const required of ['package.json', 'LICENSE']) {
    if (!files.includes(required)) files.push(required)
  }
  if (!files.includes('docs/npm/README.md')) files.push('docs/npm/README.md')

  const mapped = files
    .map(source => ({ source, destination: source === 'docs/npm/README.md' ? 'README.md' : source }))
    .sort((a, b) => byPath(a.destination, b.destination))
  const destinations = new Set()
  for (const entry of mapped) {
    requireValue(!path.isAbsolute(entry.destination) && !entry.destination.includes('\\'), 'unsafe destination path')
    requireValue(!entry.destination.split('/').includes('..'), 'unsafe destination path')
    requireValue(ALLOWED_DESTINATIONS.some(pattern => pattern.test(entry.destination)), `destination not allowed: ${entry.destination}`)
    requireValue(!destinations.has(entry.destination), `duplicate destination: ${entry.destination}`)
    requireValue(tree.has(entry.source), `missing committed source: ${entry.source}`)
    destinations.add(entry.destination)
  }
  requireValue(mapped.length >= 13, `package unexpectedly small: ${mapped.length} files`)
  return mapped
}

/**
 * Stable digest of the package payload, independent of tar/gzip wrappers:
 * SHA256 over sorted "<relative-path>\\n<file-sha256>\\n" lines.
 */
export function contentDigest(entries) {
  const sorted = [...entries].sort((a, b) => byPath(a.path, b.path))
  let material = ''
  for (const entry of sorted) material += `${entry.path}\n${sha256Hex(entry.bytes)}\n`
  return sha256Hex(Buffer.from(material, 'utf8'))
}

function sanitizeErrorDetail(error) {
  if (error?.stderr) {
    const lines = String(error.stderr).split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    return lines.slice(-4).map(line => line.replace(/\/\/[^\s/@]+:[^\s/@]+@/g, '//[REDACTED]@')).join(' | ')
  }
  return error instanceof Error ? error.message : String(error)
}

function runNpm(args, cwd) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  try {
    return execFileSync(npm, args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    })
  } catch (error) {
    throw new ReleaseError(`npm ${args[0]} failed: ${sanitizeErrorDetail(error)}`)
  }
}

export function buildPackage({ ref = 'HEAD', outDir, expectedContentSha256 } = {}) {
  requireValue(typeof outDir === 'string' && outDir.length > 0, '--out is required')
  const absoluteOut = path.resolve(outDir)
  if (fs.existsSync(absoluteOut)) {
    requireValue(fs.statSync(absoluteOut).isDirectory(), `output path is not a directory: ${absoluteOut}`)
    requireValue(fs.readdirSync(absoluteOut).length === 0, `output directory must be empty: ${absoluteOut}`)
  }
  const commitRaw = git(['rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).trim()
  requireValue(/^[0-9a-f]{40}$/.test(commitRaw), 'could not resolve commit')
  const packageJson = JSON.parse(git(['cat-file', 'blob', `${commitRaw}:package.json`], { encoding: 'utf8' }))
  requireValue(typeof packageJson.version === 'string' && SEMVER.test(packageJson.version), 'invalid package version')
  const treePaths = git(['ls-tree', '-r', '-z', '--name-only', commitRaw], { encoding: 'utf8' }).split('\0').filter(Boolean)
  const selected = selectPackageFiles(packageJson, treePaths)
  const entries = selected.map(({ source, destination }) => {
    const bytes = git(['cat-file', 'blob', `${commitRaw}:${source}`])
    requireValue(Buffer.isBuffer(bytes), `git object was not binary: ${source}`)
    const text = bytes.toString('utf8')
    for (const [category, pattern] of PRIVATE_CONTENT) {
      requireValue(!pattern.test(text), `privacy check blocked a ${category} pattern in ${source}`)
    }
    return { path: destination, source, bytes }
  })
  const digest = contentDigest(entries)
  if (expectedContentSha256 !== undefined) {
    requireValue(/^[0-9a-f]{64}$/.test(expectedContentSha256), 'invalid expected content digest')
    requireValue(digest === expectedContentSha256, `tag content digest mismatch: expected ${expectedContentSha256}, built ${digest}`)
  }
  const stage = path.join(absoluteOut, 'stage')
  fs.mkdirSync(stage, { recursive: true })
  for (const entry of entries) {
    const destination = path.join(stage, ...entry.path.split('/'))
    requireValue(path.resolve(destination).startsWith(`${path.resolve(stage)}${path.sep}`), `destination escapes stage: ${entry.path}`)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.writeFileSync(destination, entry.bytes)
  }
  const packOutput = runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', absoluteOut], stage)
  let packed
  try {
    const parsed = JSON.parse(packOutput)
    packed = Array.isArray(parsed) ? parsed[0] : parsed
  } catch {
    throw new ReleaseError('npm pack did not return JSON')
  }
  requireValue(packed?.name === packageJson.name && packed?.version === packageJson.version, 'packed identity differs from package.json')
  const expectedPaths = entries.map(entry => entry.path).sort(byPath)
  const packedPaths = (packed.files ?? []).map(file => file.path).sort(byPath)
  requireValue(JSON.stringify(packedPaths) === JSON.stringify(expectedPaths), `packed file list differs from staged allowlist (${packedPaths.length} vs ${expectedPaths.length})`)
  requireValue(typeof packed.filename === 'string' && path.basename(packed.filename) === packed.filename, 'unexpected tarball filename')
  const tarball = path.join(absoluteOut, packed.filename)
  const archive = fs.readFileSync(tarball)
  const tarList = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' }).split(/\r?\n/).filter(line => line && !line.endsWith('/')).sort()
  const expectedTarPaths = entries.map(entry => `package/${entry.path}`).sort(byPath)
  requireValue(JSON.stringify(tarList) === JSON.stringify(expectedTarPaths), 'tarball entries differ from the staged allowlist')
  const result = {
    name: packageJson.name,
    version: packageJson.version,
    commit: commitRaw,
    filename: packed.filename,
    tarball,
    size: archive.length,
    files: expectedPaths,
    sha256: sha256Hex(archive),
    shasum: sha1Hex(archive),
    integrity: integrity(archive),
    contentSha256: digest,
  }
  fs.writeFileSync(path.join(absoluteOut, 'release.json'), JSON.stringify(result, null, 2) + '\n')
  return result
}

function splitSemver(version) {
  const match = SEMVER.exec(version)
  if (!match) throw new ReleaseError(`invalid semantic version: ${version}`)
  return { numbers: match.slice(1, 4).map(Number), prerelease: match[4] ? match[4].split('.') : [] }
}

export function compareSemver(left, right) {
  const a = splitSemver(left)
  const b = splitSemver(right)
  for (let i = 0; i < 3; i += 1) {
    if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] < b.numbers[i] ? -1 : 1
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0
  if (!a.prerelease.length) return 1
  if (!b.prerelease.length) return -1
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i += 1) {
    const x = a.prerelease[i]
    const y = b.prerelease[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

function packageUrl(registry, name) {
  const base = registry.replace(/\/+$/, '')
  const encoded = name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name)
  return `${base}/${encoded}`
}

export async function fetchPackument({ name, registry = REGISTRY, fetchImpl = fetch } = {}) {
  requireValue(typeof name === 'string' && name.length > 0, '--name is required')
  const response = await fetchImpl(packageUrl(registry, name), { headers: { accept: 'application/json', 'cache-control': 'no-cache' } })
  if (response.status === 404) return null
  if (!response.ok) throw new ReleaseError(`registry lookup returned HTTP ${response.status}`)
  return response.json()
}

export async function registryCheck({ name, version, registry = REGISTRY, fetchImpl = fetch } = {}) {
  requireValue(typeof name === 'string' && name.length > 0, '--name is required')
  requireValue(typeof version === 'string' && SEMVER.test(version), '--version must be a semantic version')
  const packument = await fetchPackument({ name, registry, fetchImpl })
  if (packument && packument.versions && Object.prototype.hasOwnProperty.call(packument.versions, version)) {
    throw new ReleaseError(`${name}@${version} already exists; refusing to overwrite`)
  }
  const latest = packument?.['dist-tags']?.latest
  if (latest !== undefined) {
    requireValue(SEMVER.test(latest), 'registry latest is not a semantic version')
    if (compareSemver(version, latest) <= 0) {
      throw new ReleaseError(`refusing to publish ${version} over latest ${latest}`)
    }
  }
  return { name, version, latest: latest ?? null, status: 'available' }
}

export async function registryVerify({
  name,
  version,
  sha256,
  integrity: expectedIntegrity,
  registry = REGISTRY,
  timeoutMs = 600_000,
  intervalMs = 20_000,
  fetchImpl = fetch,
  sleepImpl = sleep,
} = {}) {
  requireValue(typeof name === 'string' && name.length > 0, '--name is required')
  requireValue(typeof version === 'string' && SEMVER.test(version), '--version must be a semantic version')
  requireValue(/^[0-9a-f]{64}$/.test(String(sha256)), '--sha256 must be a 64-character digest')
  requireValue(/^sha512-[A-Za-z0-9+/]+=*$/.test(String(expectedIntegrity)), '--integrity must be a sha512 SRI value')
  requireValue(Number.isFinite(timeoutMs) && timeoutMs >= 0 && Number.isFinite(intervalMs) && intervalMs > 0, 'invalid polling interval')
  const deadline = Date.now() + timeoutMs
  let lastState = 'registry has not exposed the version yet'
  for (;;) {
    try {
      const packument = await fetchPackument({ name, registry, fetchImpl })
      const metadata = packument?.versions?.[version]
      if (metadata) {
        const latest = packument?.['dist-tags']?.latest
        if (latest !== version) {
          lastState = `latest is ${String(latest)} instead of ${version}`
        } else if (metadata.dist?.integrity !== expectedIntegrity) {
          throw new ReleaseError('registry integrity does not match the locally built tarball')
        } else if (!metadata.dist?.tarball) {
          lastState = 'registry metadata has no tarball URL yet'
        } else {
          const tarballResponse = await fetchImpl(metadata.dist.tarball, { headers: { 'cache-control': 'no-cache' } })
          if (!tarballResponse.ok) {
            lastState = `tarball download returned HTTP ${tarballResponse.status}`
          } else {
            const bytes = Buffer.from(await tarballResponse.arrayBuffer())
            if (sha256Hex(bytes) !== sha256 || integrity(bytes) !== expectedIntegrity) {
              throw new ReleaseError('downloaded registry tarball does not match the locally built bytes')
            }
            return {
              name,
              version,
              status: 'verified',
              latest,
              sha256: sha256Hex(bytes),
              integrity: integrity(bytes),
              size: bytes.length,
              tarball: metadata.dist.tarball,
              attestationUrl: metadata.dist.attestations?.url ?? null,
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof ReleaseError) throw error
      lastState = `registry request failed: ${error instanceof Error ? error.message : String(error)}`
    }
    if (Date.now() >= deadline) throw new ReleaseError(`timed out verifying ${name}@${version}: ${lastState}`)
    await sleepImpl(Math.min(intervalMs, Math.max(0, deadline - Date.now())))
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv
  const options = {}
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i]
    requireValue(key.startsWith('--'), `unexpected argument: ${key}`)
    const value = rest[i + 1]
    requireValue(value !== undefined && !value.startsWith('--'), `missing value for ${key}`)
    options[key.slice(2)] = value
    i += 1
  }
  return { command, options }
}

function numberOption(raw, fallback, name) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  requireValue(Number.isFinite(value) && value >= 0, `invalid --${name}`)
  return value
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2))
  if (command === 'build') {
    return buildPackage({ ref: options.rev ?? 'HEAD', outDir: options.out, expectedContentSha256: options['expected-content-sha256'] })
  }
  if (command === 'registry-check') {
    return registryCheck({ name: options.name, version: options.version, registry: options.registry ?? REGISTRY })
  }
  if (command === 'registry-verify') {
    return registryVerify({
      name: options.name,
      version: options.version,
      sha256: options.sha256,
      integrity: options.integrity,
      registry: options.registry ?? REGISTRY,
      timeoutMs: (numberOption(options['timeout-seconds'], 600, 'timeout-seconds')) * 1000,
      intervalMs: numberOption(options['interval-milliseconds'], 20_000, 'interval-milliseconds'),
    })
  }
  throw new ReleaseError('command must be build, registry-check, or registry-verify')
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().then(result => {
    console.log(JSON.stringify(result))
  }).catch(error => {
    console.error(`release: ${error instanceof ReleaseError ? error.message : sanitizeErrorDetail(error)}`)
    process.exitCode = 1
  })
}
