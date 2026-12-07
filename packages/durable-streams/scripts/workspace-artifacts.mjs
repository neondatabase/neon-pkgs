import { execFile } from 'node:child_process'
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

export const packageRoot = resolve(import.meta.dirname, '..')
export const workspaceRoot = resolve(packageRoot, '../..')
export const run = promisify(execFile)
export const buildEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/SECRET|TOKEN|PASSWORD|KEY|DATABASE|^NEON_|^AWS_|^TEST_|^DURABLE_|^NODE_OPTIONS$/.test(key)))
buildEnv.GIT_TERMINAL_PROMPT = '0'
export async function command(cmd, args, cwd = packageRoot) {
  return (await run(cmd, args, { cwd, env: buildEnv, timeout: 240_000, maxBuffer: 16 * 1024 * 1024 })).stdout
}

// Independent consumers must use the same transitive dependency constraints as
// the workspace, as well as the actual sibling package being qualified.
export async function consumerOverrides(packed) {
  const manifest = JSON.parse(await readFile(join(workspaceRoot, 'package.json'), 'utf8'))
  return { ...manifest.pnpm?.overrides, '@neon/realtime': packed['@neon/realtime'] }
}

// Snapshot only explicit source/build inputs: never credentials, local ledgers,
// unrelated packages, or ignored qualification output. Retain the workspace lock
// and sibling manifests/outputs so workspace:* resolves to the code under review.
export async function snapshotWorkspace(directory, { linux = false } = {}) {
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'LICENSE']) await cp(join(workspaceRoot, file), join(directory, file))
  if (linux) {
    const file = join(directory, 'pnpm-workspace.yaml')
    await writeFile(file, await readFile(file, 'utf8') + '\nsupportedArchitectures:\n  os: [linux]\n  cpu: [arm64, wasm32]\n  libc: [glibc]\n')
  }
  for (const name of ['durable-streams', 'realtime', 'functions', 'sdk']) {
    const source = join(workspaceRoot, 'packages', name), target = join(directory, 'packages', name)
    await mkdir(target, { recursive: true })
    for (const file of ['package.json', 'dist', ...(name === 'durable-streams' ? ['src', 'test', 'migrations', 'README.md', 'NOTICE', 'scripts', 'tsconfig.json', 'tsconfig.test.json', 'tsdown.config.ts', 'vitest.config.ts', 'vitest.neon.config.ts'] : [])]) await cp(join(source, file), join(target, file), { recursive: true })
  }
  const harness = join(directory, 'tests/e2e-harness')
  await mkdir(harness, { recursive: true })
  for (const file of ['package.json', 'src']) await cp(join(workspaceRoot, 'tests/e2e-harness', file), join(harness, file), { recursive: true })
  await command('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline'], directory)
  return join(directory, 'packages/durable-streams')
}

// Package the real workspace sibling rather than fetching a same-version npm
// package that may have different code. Used by independent packed consumers.
export async function packRuntime(directory) {
  const packed = {}
  for (const name of ['realtime', 'durable-streams']) {
    const cwd = join(workspaceRoot, 'packages', name)
    const before = new Set(await readdir(directory))
    await command('pnpm', ['pack', '--pack-destination', directory], cwd)
    const file = (await readdir(directory)).find(file => file.endsWith('.tgz') && !before.has(file))
    if (!file) throw new Error(`No tarball produced for ${name}`)
    packed[`@neon/${name}`] = `file:./${file}`
  }
  return packed
}
