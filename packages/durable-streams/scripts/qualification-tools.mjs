// Public artifacts deliberately omit free-form messages, stacks, and stdout.
export function publicTestReport(report) {
  return {
    total: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    skipped: report.numPendingTests,
    files: report.testResults.map(file => ({
      name: file.name.split('/test/').at(-1),
      status: file.status,
      tests: (file.assertionResults ?? []).map(test => ({ name: test.fullName, status: test.status })),
    })),
  }
}

export class QualificationCleanupRefusal extends Error {
  constructor(reason) {
    super(reason === 'ownership'
      ? 'Unrecognized qualification project ownership'
      : 'Qualification project identity changed')
    this.reason = reason
  }
}

// The name is persisted before createProject, so even a lost create response can
// be cleaned up without touching any other concurrent test run.
export async function cleanupQualification(state, api) {
  if (state.ownedProject !== true)
    return { status: 'preserved', id: state.existingProjectId ?? state.projectId ?? null }
  if (state.existingProjectId || !/^neon-ts-e2e-[a-f0-9]{8}-durable-streams$/.test(state.name))
    throw new QualificationCleanupRefusal('ownership')
  const projects = []
  let cursor
  do {
    const page = await api.list(cursor)
    for (const project of page.projects) {
      if (project.name !== state.name) continue
      if (state.projectId && project.id !== state.projectId)
        throw new QualificationCleanupRefusal('identity')
      await api.delete(project.id)
      projects.push({ name: project.name, id: project.id })
    }
    cursor = page.pagination?.next
  } while (cursor)
  return projects.length
    ? { status: 'deleted', projects }
    : { status: 'already-gone', name: state.name, id: state.projectId ?? null }
}
