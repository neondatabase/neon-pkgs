import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runQualificationCleanup } from './neon-test-qualification-cleanup.mjs'
import { cleanupQualification, publicTestReport, QualificationCleanupRefusal } from './qualification-tools.mjs'

const name = 'neon-ts-e2e-0123abcd-durable-streams'
const owned = { name, projectId: 'owned', ownedProject: true }
const noApi = {
  list: async () => { assert.fail('must not list') },
  delete: async () => { assert.fail('must not delete') },
}

async function ledger(t, state) {
  const directory = await mkdtemp(join(tmpdir(), 'durable-streams-cleanup-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const packageDirectory = join(directory, 'packages/durable-streams')
  await mkdir(packageDirectory, { recursive: true })
  const file = join(packageDirectory, '.neon-test-state-qualification.json')
  if (state !== undefined) await writeFile(file, JSON.stringify(state))
  const events = []
  return { directory, file, events, log: event => events.push(event) }
}

test('public artifacts omit failure messages, stacks and output for every profile', () => {
  const report = publicTestReport({ numTotalTests: 1, numPassedTests: 0, numFailedTests: 1, numPendingTests: 0,
    testResults: [{ name: '/tmp/source/test/conformance/server.test.ts', status: 'failed', message: 'secret-1',
      assertionResults: [{ fullName: 'protocol case', status: 'failed', failureMessages: ['secret-2'], stack: 'secret-3' }], stdout: 'secret-4' }] })
  assert.ok(!JSON.stringify(report).includes('secret-'))
  assert.equal(report.files[0].name, 'conformance/server.test.ts')
  assert.equal(report.files[0].tests[0].name, 'protocol case')
})

test('cleanup returns only the exact deleted project name and ID', async () => {
  const removed = []
  const outcome = await cleanupQualification(owned, {
    list: async () => ({ projects: [
      { id: 'other', name: `${name}-other` },
      { id: 'owned', name, connectionString: 'secret-response' },
    ] }),
    delete: async id => removed.push(id),
  })
  assert.deepEqual(removed, ['owned'])
  assert.deepEqual(outcome, { status: 'deleted', projects: [{ name, id: 'owned' }] })
})

test('cleanup recovers a lost project-create response using the exact name across all pages', async () => {
  const removed = []
  const cursors = []
  const pages = [
    { projects: [{ id: 'other', name: `${name}-other` }], pagination: { next: 'page2' } },
    { projects: [], pagination: { next: 'page3' } },
    { projects: [{ id: 'owned', name }] },
  ]
  const outcome = await cleanupQualification({ name, ownedProject: true }, {
    list: async cursor => { cursors.push(cursor); return pages.shift() },
    delete: async id => removed.push(id),
  })
  assert.deepEqual(cursors, [undefined, 'page2', 'page3'])
  assert.deepEqual(removed, ['owned'])
  assert.deepEqual(outcome, { status: 'deleted', projects: [{ name, id: 'owned' }] })
})

test('cleanup reports an already-gone project only after every page, without inventing a lost ID', async () => {
  for (const projectId of ['owned', undefined]) {
    const cursors = []
    const outcome = await cleanupQualification({ name, projectId, ownedProject: true }, {
      ...noApi,
      list: async cursor => {
        cursors.push(cursor)
        return cursor
          ? { projects: [{ name: `${name}-other`, id: 'other' }] }
          : { projects: [], pagination: { next: 'page2' } }
      },
    })
    assert.deepEqual(cursors, [undefined, 'page2'])
    assert.deepEqual(outcome, { status: 'already-gone', name, id: projectId ?? null })
  }
})

test('cleanup preserves nonowned projects without any API calls', async () => {
  for (const ownedProject of [false, undefined, 'true', 1]) {
    assert.deepEqual(await cleanupQualification({ existingProjectId: 'application', ownedProject }, noApi), {
      status: 'preserved', id: 'application',
    })
  }
  assert.deepEqual(await cleanupQualification({ projectId: 'application', ownedProject: false }, noApi), {
    status: 'preserved', id: 'application',
  })
})

test('cleanup refuses contradictory ownership, mismatched names and mismatched identities', async () => {
  for (const state of [
    { ...owned, existingProjectId: 'application' },
    { ...owned, name: 'application' },
    { ...owned, name: `${name}-other` },
  ]) {
    await assert.rejects(cleanupQualification(state, noApi), error => {
      assert.ok(error instanceof QualificationCleanupRefusal)
      assert.equal(error.reason, 'ownership')
      return true
    })
  }
  await assert.rejects(cleanupQualification(owned, {
    ...noApi, list: async () => ({ projects: [{ id: 'different', name }] }),
  }), error => {
    assert.ok(error instanceof QualificationCleanupRefusal)
    assert.equal(error.reason, 'identity')
    return true
  })
})

test('CLI logs an absent ledger without loading credentials or the API', async t => {
  const fixture = await ledger(t)
  assert.deepEqual(await runQualificationCleanup({
    ...fixture, loadApi: async () => { assert.fail('must not load credentials') },
  }), { status: 'absent' })
  assert.deepEqual(fixture.events, [{ event: 'qualification-ledger', status: 'absent' }])
})

test('CLI logs and preserves a nonowned existing project and its ledger without credentials', async t => {
  for (const state of [
    { name, existingProjectId: 'application', ownedProject: false, apiKey: 'secret-ledger' },
    { name, projectId: 'application', ownedProject: false, apiKey: 'secret-ledger' },
  ]) {
    const fixture = await ledger(t, state)
    const before = await readFile(fixture.file, 'utf8')
    await runQualificationCleanup({ ...fixture, loadApi: async () => { assert.fail('must not load credentials') } })
    assert.deepEqual(fixture.events, [
      { event: 'qualification-ledger', status: 'found' },
      { event: 'qualification-project', status: 'preserved', id: 'application' },
    ])
    assert.equal(await readFile(fixture.file, 'utf8'), before)
  }
})

test('CLI preserves ledgers without affirmative ownership, including null state', async t => {
  for (const state of [null, {}]) {
    const fixture = await ledger(t, state)
    const before = await readFile(fixture.file, 'utf8')
    await runQualificationCleanup({ ...fixture, loadApi: async () => { assert.fail('must not load credentials') } })
    assert.deepEqual(fixture.events, [
      { event: 'qualification-ledger', status: 'found' },
      { event: 'qualification-project', status: 'preserved', id: null },
    ])
    assert.equal(await readFile(fixture.file, 'utf8'), before)
  }
})

test('CLI audits exact deletion before removing the found ledger, including a lost create response', async t => {
  for (const projectId of ['owned', undefined]) {
    const fixture = await ledger(t, { name, projectId, ownedProject: true, apiKey: 'secret-ledger' })
    const cursors = []
    const removed = []
    const outcome = await runQualificationCleanup({ ...fixture, loadApi: async () => ({
      list: async cursor => {
        cursors.push(cursor)
        return cursor ? { projects: [{ name, id: 'owned', password: 'secret-response' }] }
          : { projects: [{ name: `${name}-other`, id: 'other' }], pagination: { next: 'page2' } }
      },
      delete: async id => {
        assert.ok(await readFile(fixture.file, 'utf8'), 'ledger must still exist during deletion')
        removed.push(id)
      },
    }) })
    assert.deepEqual(outcome, { status: 'deleted', projects: [{ name, id: 'owned' }] })
    assert.deepEqual(cursors, [undefined, 'page2'])
    assert.deepEqual(removed, ['owned'])
    assert.deepEqual(fixture.events, [
      { event: 'qualification-ledger', status: 'found' },
      { event: 'qualification-project', status: 'deleted', name, id: 'owned' },
      { event: 'qualification-ledger', status: 'removed' },
    ])
    await assert.rejects(readFile(fixture.file), { code: 'ENOENT' })
  }
})

test('CLI audits already-gone projects with the recorded name and known or unknown ID', async t => {
  for (const projectId of ['owned', undefined]) {
    const fixture = await ledger(t, { name, projectId, ownedProject: true })
    await runQualificationCleanup({ ...fixture, loadApi: async () => ({ ...noApi, list: async () => ({ projects: [] }) }) })
    assert.deepEqual(fixture.events, [
      { event: 'qualification-ledger', status: 'found' },
      { event: 'qualification-project', status: 'already-gone', name, id: projectId ?? null },
      { event: 'qualification-ledger', status: 'removed' },
    ])
    await assert.rejects(readFile(fixture.file), { code: 'ENOENT' })
  }
})

test('CLI logs safe refusal reasons and retains ownership ledgers unchanged', async t => {
  for (const [state, reason] of [
    [{ ...owned, existingProjectId: 'application' }, 'ownership'],
    [{ ...owned, name: 'secret-invalid-name' }, 'ownership'],
    [owned, 'identity'],
  ]) {
    const fixture = await ledger(t, state)
    const before = await readFile(fixture.file, 'utf8')
    await assert.rejects(runQualificationCleanup({ ...fixture, loadApi: async () => ({
      ...noApi,
      list: async () => ({ projects: [{ name, id: 'secret-mismatched-id' }] }),
    }) }), QualificationCleanupRefusal)
    assert.deepEqual(fixture.events, [
      { event: 'qualification-ledger', status: 'found' },
      { event: 'qualification-cleanup', status: 'refused', reason },
    ])
    assert.equal(await readFile(fixture.file, 'utf8'), before)
  }
})

test('CLI keeps failed list/delete ledgers for retry and never logs free-form errors', async t => {
  for (const operation of ['list', 'delete']) {
    const fixture = await ledger(t, owned)
    const before = await readFile(fixture.file, 'utf8')
    const error = Object.assign(new Error('secret-error-message'), { body: 'secret-error-body', stack: 'secret-error-stack' })
    const api = { list: async () => ({ projects: [{ name, id: 'owned' }] }), delete: async () => {} }
    await assert.rejects(runQualificationCleanup({ ...fixture, loadApi: async () => ({
      ...api, [operation]: async () => { throw error },
    }) }), actual => actual === error)
    assert.equal(await readFile(fixture.file, 'utf8'), before)
    assert.deepEqual(fixture.events, [
      { event: 'qualification-ledger', status: 'found' },
      { event: 'qualification-cleanup', status: 'failed', phase: 'project-cleanup' },
    ])
    await runQualificationCleanup({ ...fixture, loadApi: async () => api })
    await assert.rejects(readFile(fixture.file), { code: 'ENOENT' })
    assert.ok(!JSON.stringify(fixture.events).includes('secret-'))
  }
})

test('CLI retains a partial paginated cleanup ledger and audits deletion before a later page fails', async t => {
  const fixture = await ledger(t, owned)
  const before = await readFile(fixture.file, 'utf8')
  const error = new Error('secret-page-failure')
  const removed = []
  await assert.rejects(runQualificationCleanup({ ...fixture, loadApi: async () => ({
    list: async cursor => {
      if (cursor) throw error
      return { projects: [{ name, id: 'owned' }], pagination: { next: 'page2' } }
    },
    delete: async id => removed.push(id),
  }) }), actual => actual === error)
  assert.deepEqual(removed, ['owned'])
  assert.equal(await readFile(fixture.file, 'utf8'), before)
  assert.deepEqual(fixture.events, [
    { event: 'qualification-ledger', status: 'found' },
    { event: 'qualification-project', status: 'deleted', name, id: 'owned' },
    { event: 'qualification-cleanup', status: 'failed', phase: 'project-cleanup' },
  ])
  const outcome = await runQualificationCleanup({ ...fixture, loadApi: async () => ({ ...noApi, list: async () => ({ projects: [] }) }) })
  assert.deepEqual(outcome, { status: 'already-gone', name, id: 'owned' })
  await assert.rejects(readFile(fixture.file), { code: 'ENOENT' })
})

test('CLI logs startup orphan sweep outcomes, including an empty sweep, without reading the ledger', async t => {
  const fixture = await ledger(t, owned)
  const before = await readFile(fixture.file, 'utf8')
  for (const swept of [[], ['old-project-1', 'old-project-2']]) {
    const events = []
    let calls = 0
    const outcome = await runQualificationCleanup({ ...fixture, sweep: true, log: event => events.push(event), loadApi: async () => ({
      ...noApi, sweep: async () => { calls++; return { swept, apiKey: 'secret-response' } },
    }) })
    assert.equal(calls, 1)
    assert.deepEqual(outcome, { status: 'complete', count: swept.length, projectIds: swept })
    assert.deepEqual(events, [
      { event: 'qualification-orphan-sweep', status: 'started' },
      { event: 'qualification-orphan-sweep', status: 'complete', count: swept.length, projectIds: swept },
    ])
    assert.equal(await readFile(fixture.file, 'utf8'), before)
  }
})

test('CLI logs safe startup sweep failure without claiming completion or erasing a ledger', async t => {
  const fixture = await ledger(t, owned)
  const before = await readFile(fixture.file, 'utf8')
  const error = new Error('secret-sweep-failure')
  await assert.rejects(runQualificationCleanup({ ...fixture, sweep: true, loadApi: async () => ({
    sweep: async () => { throw error },
  }) }), actual => actual === error)
  assert.deepEqual(fixture.events, [
    { event: 'qualification-orphan-sweep', status: 'started' },
    { event: 'qualification-cleanup', status: 'failed', phase: 'orphan-sweep' },
  ])
  assert.equal(await readFile(fixture.file, 'utf8'), before)
})

test('CLI process exits unsuccessfully with sanitized output for an unreadable ledger', async t => {
  const fixture = await ledger(t)
  const before = '{"apiKey":"secret-malformed-ledger",'
  await writeFile(fixture.file, before)
  const script = fileURLToPath(new URL('./neon-test-qualification-cleanup.mjs', import.meta.url))
  const child = spawnSync(process.execPath, [script], { cwd: fixture.directory, encoding: 'utf8', env: {} })
  assert.ifError(child.error)
  assert.equal(child.status, 1)
  assert.equal(child.stderr, '')
  assert.deepEqual(child.stdout.trim().split('\n').map(line => JSON.parse(line)), [
    { event: 'qualification-ledger', status: 'found' },
    { event: 'qualification-cleanup', status: 'failed', phase: 'ledger-read' },
  ])
  assert.equal(await readFile(fixture.file, 'utf8'), before)
})

test('CLI runs through a symlink and explicitly reports an absent ledger', async t => {
  const fixture = await ledger(t)
  const script = fileURLToPath(new URL('./neon-test-qualification-cleanup.mjs', import.meta.url))
  const alias = join(fixture.directory, 'cleanup-alias.mjs')
  await symlink(script, alias)
  const child = spawnSync(process.execPath, [alias], { cwd: fixture.directory, encoding: 'utf8', env: {} })
  assert.ifError(child.error)
  assert.equal(child.status, 0)
  assert.equal(child.stderr, '')
  assert.deepEqual(JSON.parse(child.stdout), { event: 'qualification-ledger', status: 'absent' })
})
