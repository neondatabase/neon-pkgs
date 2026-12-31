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
    id: 'fn-noload',
    slug: 'noload',
    name: 'Noload',
    invocation_url: `http://${req.headers.host}/function-hosts/noload/`,
    created_at: '2026-06-03T00:00:00Z',
    current_deployment,
  },
});

export default function (req, res) {
  calls += 1;
  // call 1 = pre-deploy snapshot; then version 2 is built, and rejected two reads later.
  if (calls === 1) return res.send(fn(req, version(1, 'completed')));
  if (calls < 4) return res.send(fn(req, version(2, 'completed')));
  return res.send(
    fn(req, {
      ...version(2, 'failed'),
      error: 'deployed bundle failed to load: FEED_KEY is not set.',
    }),
  );
}
