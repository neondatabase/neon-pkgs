import { readFile, realpath, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cleanupQualification, QualificationCleanupRefusal } from './qualification-tools.mjs'

async function qualificationApi() {
  const [{ apiRequest }, { configuredOrgId, requireApiKey }, { deleteProject, sweepOrphans }] = await Promise.all([
    import('@neon/e2e-harness/api'),
    import('@neon/e2e-harness/env'),
    import('@neon/e2e-harness/projects'),
  ])
  requireApiKey()
  if (!configuredOrgId()) throw new Error('An explicit test organization is required for cleanup')
  return {
    list: cursor => apiRequest('/projects', { query: { org_id: configuredOrgId(), limit: 100, ...(cursor ? { cursor } : {}) } }),
    delete: deleteProject,
    sweep: sweepOrphans,
  }
}

// Keep logging at the CLI boundary: select audit fields, never serialize a
// ledger, API response, or free-form error (which can contain credentials).
export async function runQualificationCleanup({
  sweep = false,
  file = resolve('packages/durable-streams/.neon-test-state-qualification.json'),
  loadApi = qualificationApi,
  log = event => console.log(JSON.stringify(event)),
} = {}) {
  let phase = sweep ? 'orphan-sweep' : 'ledger-read'
  try {
    if (sweep) {
      log({ event: 'qualification-orphan-sweep', status: 'started' })
      const api = await loadApi()
      const { swept } = await api.sweep()
      const outcome = { status: 'complete', count: swept.length, projectIds: swept }
      log({ event: 'qualification-orphan-sweep', ...outcome })
      return outcome
    }

    let contents
    try { contents = await readFile(file, 'utf8') }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      log({ event: 'qualification-ledger', status: 'absent' })
      return { status: 'absent' }
    }
    log({ event: 'qualification-ledger', status: 'found' })
    const state = JSON.parse(contents)
    phase = 'project-cleanup'
    if (state?.ownedProject !== true) {
      const outcome = await cleanupQualification(state ?? {})
      log({ event: 'qualification-project', ...outcome })
      return outcome
    }

    const api = await loadApi()
    const outcome = await cleanupQualification(state, {
      list: cursor => api.list(cursor),
      delete: async id => {
        await api.delete(id)
        // Record each completed deletion even if a later page fails. The shared
        // delete helper is idempotent if the project disappeared after listing.
        log({ event: 'qualification-project', status: 'deleted', name: state.name, id })
      },
    })
    if (outcome.status === 'already-gone') log({ event: 'qualification-project', ...outcome })
    phase = 'ledger-remove'
    await rm(file)
    log({ event: 'qualification-ledger', status: 'removed' })
    return outcome
  } catch (error) {
    if (error instanceof QualificationCleanupRefusal)
      log({ event: 'qualification-cleanup', status: 'refused', reason: error.reason })
    else
      log({ event: 'qualification-cleanup', status: 'failed', phase })
    throw error
  }
}

const entrypoint = process.argv[1] && await realpath(process.argv[1]).catch(() => undefined)
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  await runQualificationCleanup({ sweep: process.argv[2] === '--sweep' }).catch(() => {
    process.exitCode = 1
  })
}
