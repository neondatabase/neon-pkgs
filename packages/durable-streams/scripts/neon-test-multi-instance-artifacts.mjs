import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { command, consumerOverrides, packRuntime, packageRoot, workspaceRoot } from './workspace-artifacts.mjs'

if (process.argv[2]) throw new Error('Only the current workspace build is supported')
const stateFile = join(packageRoot, '.neon-test-state-multi-instance-artifacts.json')
const directory = await mkdtemp(join(tmpdir(), 'durable-streams-multi-instance-'))
try { await writeFile(stateFile, JSON.stringify({ directory }), { mode: 0o600, flag: 'wx' }) }
catch (error) { await rm(directory, { recursive: true, force: true }); throw error }
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
try {
  const commit = (await command('git', ['rev-parse', 'HEAD'], workspaceRoot)).trim()
  const sourceDirty = Boolean((await command('git', ['status', '--porcelain', '--untracked-files=all', '--', 'packages/durable-streams', 'packages/realtime', 'pnpm-lock.yaml'], workspaceRoot)).trim())
  const consumer = join(directory, 'current')
  await mkdir(consumer)
  const packed = await packRuntime(consumer)
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies: {
    ...packed, pg: '8.23.1',
  }, pnpm: { overrides: await consumerOverrides(packed) } }))
  await command('pnpm', ['install', '--prefer-offline', '--ignore-scripts'], consumer)
  const hash = createHash('sha256')
  async function include(path) {
    const absolute = join(workspaceRoot, path)
    let entries
    try { entries = await readdir(absolute) } catch (error) { if (error.code !== 'ENOTDIR') throw error }
    if (entries) { for (const child of entries.sort()) await include(join(path, child)); return }
    hash.update(path).update('\0').update(await readFile(absolute)).update('\0')
  }
  for (const path of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'packages/durable-streams/package.json', 'packages/durable-streams/src', 'packages/durable-streams/migrations', 'packages/realtime/package.json', 'packages/realtime/src']) await include(path)
  const artifacts = { current: { commit, sourceDirty, sourceSnapshotSha256: hash.digest('hex'),
    packageRoot: join(consumer, 'node_modules/@neon/durable-streams'), consumer,
    tarballSha256: digest(await readFile(join(consumer, packed['@neon/durable-streams'].slice(7)))),
    sourceLockSha256: digest(await readFile(join(workspaceRoot, 'pnpm-lock.yaml'))),
    consumerLockSha256: digest(await readFile(join(consumer, 'pnpm-lock.yaml'))) } }
  await writeFile(stateFile, JSON.stringify({ directory, artifacts }), { mode: 0o600 })
  console.log('Prepared independently installed packed workspace consumers.')
} catch (error) {
  await rm(directory, { recursive: true, force: true })
  await rm(stateFile, { force: true })
  throw error
}
