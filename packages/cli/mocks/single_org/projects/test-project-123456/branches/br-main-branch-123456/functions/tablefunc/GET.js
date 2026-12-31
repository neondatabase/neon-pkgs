let calls = 0;

const version = (id, status) => ({
  id,
  status,
  memory_mib: 256,
  runtime: 'nodejs24',
  created_at: '2026-06-03T00:00:00Z',
});

const fn = (req, current_deployment) => ({
  function: {
    id: 'fn-tablefunc',
    slug: 'tablefunc',
    name: 'Tablefunc',
    invocation_url: `http://${req.headers.host}/function-hosts/tablefunc/`,
    created_at: '2026-06-03T00:00:00Z',
    current_deployment,
  },
});

export default function (req, res) {
  calls += 1;
  // call 1 = pre-deploy snapshot (prior version 1); call 2 = new version 2
  // still building; call 3+ = version 2 completed — so --wait genuinely
  // iterates the poll loop from building to completed.
  if (calls === 1) return res.send(fn(req, version(1, 'completed')));
  if (calls === 2) return res.send(fn(req, version(2, 'building')));
  return res.send(fn(req, version(2, 'completed')));
}
