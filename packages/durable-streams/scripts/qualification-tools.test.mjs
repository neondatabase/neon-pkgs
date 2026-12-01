import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanupQualification, publicTestReport } from './qualification-tools.mjs'

test('public artifacts omit failure messages, stacks and output for every profile', () => {
  const report = publicTestReport({ numTotalTests: 1, numPassedTests: 0, numFailedTests: 1, numPendingTests: 0,
    testResults: [{ name: '/tmp/source/test/conformance/server.test.ts', status: 'failed', message: 'secret-1',
      assertionResults: [{ fullName: 'protocol case', status: 'failed', failureMessages: ['secret-2'], stack: 'secret-3' }], stdout: 'secret-4' }] })
  assert.ok(!JSON.stringify(report).includes('secret-'))
  assert.equal(report.files[0].name, 'conformance/server.test.ts')
  assert.equal(report.files[0].tests[0].name, 'protocol case')
})

test('cleanup recovers a lost project-create response using the exact name across pages', async () => {
  const removed = []
  const name = 'neon-ts-e2e-0123abcd-durable-streams'
  await cleanupQualification({ name, ownedProject: true }, {
    list: async cursor => cursor ? { projects: [{ id: 'owned', name }] } : { projects: [{ id: 'other', name: `${name}-other` }], pagination: { next: 'page2' } },
    delete: async id => removed.push(id),
  })
  assert.deepEqual(removed, ['owned'])
})

test('cleanup refuses existing projects, mismatched names and mismatched identities', async () => {
  const api = { list: async () => { throw new Error('must not list') }, delete: async () => { throw new Error('must not delete') } }
  assert.equal(await cleanupQualification({ existingProjectId: 'application', ownedProject: false }, api), false)
  await assert.rejects(cleanupQualification({ name: 'application', ownedProject: true }, api), /ownership/)
  await assert.rejects(cleanupQualification({ name: 'neon-ts-e2e-0123abcd-durable-streams', projectId: 'expected', ownedProject: true }, {
    ...api, list: async () => ({ projects: [{ id: 'different', name: 'neon-ts-e2e-0123abcd-durable-streams' }] }),
  }), /identity/)
})
