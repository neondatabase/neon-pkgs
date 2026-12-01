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

// The name is persisted before createProject, so even a lost create response can
// be cleaned up without touching any other concurrent test run.
export async function cleanupQualification(state, api) {
  if (state.ownedProject !== true) return false
  if (state.existingProjectId || !/^neon-ts-e2e-[a-f0-9]{8}-durable-streams$/.test(state.name))
    throw new Error('Unrecognized qualification project ownership')
  let cursor
  do {
    const page = await api.list(cursor)
    for (const project of page.projects) {
      if (project.name !== state.name) continue
      if (state.projectId && project.id !== state.projectId)
        throw new Error('Qualification project identity changed')
      await api.delete(project.id)
    }
    cursor = page.pagination?.next
  } while (cursor)
  return true
}
