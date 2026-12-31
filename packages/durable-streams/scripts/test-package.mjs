import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { consumerOverrides, packRuntime } from './workspace-artifacts.mjs'

const root = resolve(import.meta.dirname, '..')
const temporary = await mkdtemp(join(tmpdir(), 'durable-streams-package-'))
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', env: process.env })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed\n${result.stdout}\n${result.stderr}`)
  return result.stdout
}
try {
  run('pnpm', ['build'], root)
  const packed = await packRuntime(temporary)
  const tarball = (await readdir(temporary)).find((f) => f.endsWith('.tgz'))
  if (!tarball) throw new Error('No package tarball was produced')
  await writeFile(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module',
    dependencies: { ...packed, pg: '8.23.1' },
    pnpm: { overrides: await consumerOverrides(packed) },
    devDependencies: { '@types/pg': '8.20.0', '@types/node': '24.10.1' },
  }))
  run('pnpm', ['install', '--prefer-offline', '--ignore-scripts'], temporary)
  const installed = join(temporary, 'node_modules/@neon/durable-streams')
  const metadata = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  if (metadata.license !== 'Apache-2.0' || (await readFile(join(installed, 'LICENSE'), 'utf8')) !== await readFile(resolve(root, '../../LICENSE'), 'utf8')
    || !(await readFile(join(installed, 'NOTICE'), 'utf8')).includes('Copyright 2026 Databricks, Inc.')) throw new Error('Packaged license/notice missing')
  await writeFile(join(temporary, 'consumer.ts'), `
import { createDurableStreams, type Principal } from '@neon/durable-streams'
import { migrationPlan } from '@neon/durable-streams/migrations'
import { createNeonRealtimeNotifier } from '@neon/durable-streams/neon'
import { createS3ChunkStorage } from '@neon/durable-streams/s3'
import { parseSubscriptionKeyring } from '@neon/durable-streams/subscriptions'
import { inspectInstallation, beginRecovery, verifyRecovery, finishRecovery, inspectReclamation, configureReclamation } from '@neon/durable-streams/operations'
import pg from 'pg'
import { createRequire } from 'node:module'
const fromLibrary = createRequire(import.meta.resolve('@neon/durable-streams/neon'))
const fromRealtime = createRequire(fromLibrary.resolve('@neon/realtime/server'))
fromRealtime.resolve('ws')
if ([inspectInstallation, beginRecovery, verifyRecovery, finishRecovery, inspectReclamation, configureReclamation].some((fn) => typeof fn !== 'function')) throw new Error('Operations entrypoint missing')
if (typeof createNeonRealtimeNotifier !== 'function') throw new Error('Realtime entrypoint missing')
const storage = createS3ChunkStorage({ endpoint: 'https://storage.example.test', region: 'eu-central-1', bucket: 'consumer-tests' })
storage.close()
parseSubscriptionKeyring(JSON.stringify({ currentKeyId: 'consumer', keys: { consumer: Buffer.alloc(32).toString('base64') } }))
const pool = new pg.Pool()
const server = createDurableStreams({ postgres: { pool }, auth: {
  authenticate: (): Principal | null => null, authorize: () => false,
} })
const result = await server.fetch(new Request('https://example.test/v1/stream/test'))
if (result.status !== 401) throw new Error('Unexpected unauthenticated behavior')
const plan = await migrationPlan('consumer_schema')
if (plan.length !== 4 || !plan[0]!.sql.includes('"consumer_schema".installation') || !plan[1]!.sql.includes('fork_source_fk') || !plan[2]!.sql.includes('block_directory') || !plan[3]!.sql.includes('webhook_signing_keys')) throw new Error('Packaged SQL migrations missing')
await server.close()
const denied = createDurableStreams({ postgres: { pool }, auth: {
  authenticate: () => ({tenantId: 'consumer', subject: 'consumer'}), authorize: () => false,
} })
if ((await denied.fetch(new Request('https://example.test/v1/stream/test'))).status !== 403) throw new Error('Minimum-runtime authenticated request failed')
await denied.close()
await pool.end()
`)
  run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--strict', '--skipLibCheck', '--target', 'ES2024',
    '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--outDir', 'compiled', 'consumer.ts'], temporary)
  run(process.env.DURABLE_STREAMS_TEST_RUNTIME ?? process.execPath, ['compiled/consumer.js'], temporary)
  console.log('Packed consumer: install, public declarations, runtime exports, SQL assets, and licensing passed.')
} finally {
  await rm(temporary, { recursive: true, force: true })
}
