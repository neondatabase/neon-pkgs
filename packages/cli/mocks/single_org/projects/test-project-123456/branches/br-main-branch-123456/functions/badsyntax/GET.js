let calls = 0;

export default function (req, res) {
  calls += 1;
  const active = {
    id: 1, status: 'completed', runtime: 'nodejs24', memory_mib: 256,
    created_at: '2026-06-03T00:00:00Z',
  };
  const candidate = { ...active, id: 2, status: 'building' };
  if (calls >= 3) {
    candidate.status = 'failed';
    candidate.error = 'function failed to load: Unexpected end of input';
  }
  res.send({ function: {
    id: 'fn-badsyntax', slug: 'badsyntax', name: 'badsyntax',
    invocation_url: 'https://badsyntax.functions.neon.tech',
    created_at: active.created_at, active_deployment: active,
    current_deployment: calls === 1 ? active : candidate,
  } });
}
