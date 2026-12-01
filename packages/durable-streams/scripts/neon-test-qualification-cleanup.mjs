import { readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { apiRequest } from '@neon/e2e-harness/api'
import { configuredOrgId, requireApiKey } from '@neon/e2e-harness/env'
import { deleteProject, sweepOrphans } from '@neon/e2e-harness/projects'
import { cleanupQualification } from './qualification-tools.mjs'

if (process.argv[2] === '--sweep') {
  requireApiKey()
  if (!configuredOrgId()) throw new Error('An explicit test organization is required for sweeping')
  await sweepOrphans()
} else {
  const file = fileURLToPath(new URL('../.neon-test-state-qualification.json', import.meta.url))
  let state
  try { state = JSON.parse(await readFile(file, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  if (state?.ownedProject === true) {
    requireApiKey()
    if (!configuredOrgId()) throw new Error('An explicit test organization is required for project cleanup')
    await cleanupQualification(state, {
      list: cursor => apiRequest('/projects', { query: { org_id: configuredOrgId(), limit: 100, ...(cursor ? { cursor } : {}) } }),
      delete: deleteProject,
    })
    await rm(file)
  }
}
