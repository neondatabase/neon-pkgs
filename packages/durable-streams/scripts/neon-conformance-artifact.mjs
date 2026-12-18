import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { zipSync } from 'fflate'
import { command, snapshotWorkspace, workspaceRoot } from './workspace-artifacts.mjs'

// Build without management or data credentials. Ship the actual unchanged
// Vitest fixture, upstream package, and frozen dependency graph to Node 24.
export async function buildConformanceArtifact(profile = 'conformance') {
  if (!['conformance', 'neon', 'integration'].includes(profile)) throw new Error('Unknown colocated qualification profile')
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'ds-conformance-build-')))
  const run = promisify(execFile)
  const buildEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/SECRET|TOKEN|PASSWORD|KEY|DATABASE|^NEON_|^AWS_|^TEST_|^DURABLE_|^NODE_OPTIONS$/.test(key)))
  const packagePrefix = 'packages/durable-streams/'
  // Direct invocations must never package stale dist output.
  await command('pnpm', ['--filter', '@neon/durable-streams...', '--filter', '@neon/sdk', '--filter', '@neon/functions', 'build'], workspaceRoot)
  try {
    const subject = await snapshotWorkspace(directory, { linux: true })
    const sourcePaths = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'LICENSE',
      ...['package.json', 'src', 'test', 'migrations', 'dist', 'tsconfig.json', 'tsconfig.test.json', 'vitest.config.ts', 'vitest.neon.config.ts', 'NOTICE'].map(path => packagePrefix + path)]
    const files = {}, links = {}, executable = [], included = new Set()
    async function include(path) {
      const absolute = join(directory, path), stat = await lstat(absolute)
      if (stat.isSymbolicLink()) {
        const target = relative(directory, await realpath(absolute))
        if (target.startsWith(`..${sep}`) || target === '..') throw new Error('Dependency symlink escaped artifact')
        links[path] = relative(dirname(path), target)
        await include(target)
      } else if (stat.isDirectory()) {
        for (const entry of (await readdir(absolute)).sort()) if (entry !== 'node_modules') await include(join(path, entry))
      } else if (stat.isFile()) { files[path] = new Uint8Array(await readFile(absolute)); if (stat.mode & 0o111) executable.push(path) }
    }
    async function dependency(name, from, optional = false) {
      // The native Rolldown addon exceeds the executable source-size budget.
      // Its locked WASI variant changes only the compiler, never test clocks.
      if (name.startsWith('@rolldown/binding-') && name !== '@rolldown/binding-wasm32-wasi') return
      if (name.endsWith('-musl')) return
      let parent = from
      for (;;) {
        const candidate = join(parent, 'node_modules', name)
        let actual
        try { actual = await realpath(candidate) } catch (error) { if (error.code !== 'ENOENT') throw error }
        if (actual) {
          if (candidate !== actual) links[relative(directory, candidate)] = relative(dirname(candidate), actual)
          if (included.has(actual)) return
          included.add(actual)
          await include(relative(directory, actual))
          const pkg = JSON.parse(await readFile(join(actual, 'package.json'), 'utf8'))
          for (const child of Object.keys(pkg.dependencies ?? {})) await dependency(child, actual)
          for (const child of Object.keys(pkg.optionalDependencies ?? {})) await dependency(child, actual, true)
          // Optional test environments/compilers (jsdom, tsx, lightningcss, etc.)
          // are not used by these Node fixtures. Pulling every hoisted peer into
          // the Function would exceed its source-image budget.
          for (const child of Object.keys(pkg.peerDependencies ?? {})) if (child === 'vite' || child === 'ws' || !pkg.peerDependenciesMeta?.[child]?.optional) await dependency(child, actual)
          return
        }
        const next = dirname(parent)
        if (parent === directory || next === parent || !parent.startsWith(directory)) break
        parent = next
      }
      if (!optional) throw new Error(`Missing frozen dependency ${name}`)
    }
    for (const path of sourcePaths) await include(path)
    for (const name of ['vitest', 'pg', '@durable-streams/server-conformance-tests', '@aws-sdk/client-s3', '@neon/realtime', 'ws', 'ipaddr.js', ...(profile !== 'conformance' ? ['fast-check'] : [])]) await dependency(name, subject)
    const testCompiler = 'rolldown-wasi'
    if (![...included].some(path => path.endsWith('/@rolldown/binding-wasm32-wasi'))) throw new Error('Frozen WASI test compiler missing')
    const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
    const native = {}, nativeFiles = {}
    // /tmp is writable but noexec on Functions. ELF executables and native
    // addons must be deployed on the executable code mount, not unpacked there.
    for (const [path, bytes] of Object.entries(files)) if (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) {
      const name = `native/${sha256(bytes)}.${path.endsWith('.node') ? 'node' : 'bin'}`
      native[path] = name; nativeFiles[name] = [bytes, { os: 3, attrs: 0o100755 << 16 }]; delete files[path]
    }
    files['.artifact-links.json'] = new TextEncoder().encode(JSON.stringify(links))
    files['.artifact-executable.json'] = new TextEncoder().encode(JSON.stringify(executable.filter((path) => !native[path])))
    files['.artifact-native.json'] = new TextEncoder().encode(JSON.stringify(native))
    const payload = zipSync(files, { level: 6 })
    const sourceHash = createHash('sha256')
    for (const path of Object.keys(files).filter((path) => !path.startsWith('node_modules/')).sort()) sourceHash.update(path).update('\0').update(files[path]).update('\0')
    const { stdout: commit } = await run('git', ['rev-parse', 'HEAD'], { cwd: workspaceRoot, env: buildEnv })
    const { stdout: dirty } = await run('git', ['status', '--porcelain', '--untracked-files=all', '--', 'packages/durable-streams', 'packages/realtime', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json'], { cwd: workspaceRoot, env: buildEnv })
    const upstream = await readFile(join(subject, 'node_modules/@durable-streams/server-conformance-tests/dist/index.js'))
    return { payload, nativeFiles, manifest: { target: 'linux/arm64/glibc', testCompiler, nativeFiles: Object.keys(nativeFiles), sourceCommit: commit.trim(), sourceDirty: Boolean(dirty.trim()), sourceSnapshotSha256: sourceHash.digest('hex'),
      payloadSha256: sha256(payload), payloadBytes: payload.length, expandedBytes: Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0),
      lockSha256: sha256(files['pnpm-lock.yaml']), fixtureSha256: profile === 'conformance' ? sha256(files[packagePrefix + 'test/conformance/server.test.ts']) : undefined,
      upstreamVersion: '0.3.7', upstreamSha256: sha256(upstream), subscriptions: true,
      reclamation: { enabled: true, recovery: 'provider-owned' }, profile, expectedTests: profile === 'conformance' ? 338 : undefined,
      expectedFiles: Object.keys(files).filter(path => path.startsWith(packagePrefix)).map(path => path.slice(packagePrefix.length)).filter((path) => path.startsWith(`test/${profile}/`) && path.endsWith('.test.ts') && (profile !== 'neon' || path !== 'test/neon/multi-instance.test.ts')).sort(),
      separatelyQualified: profile === 'neon' ? ['test/neon/multi-instance.test.ts'] : [] } }
  } finally { await rm(directory, { recursive: true, force: true }) }
}
