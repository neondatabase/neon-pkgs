// Its own function, so the deploy next to a throwing neon.ts starts with no deployment
// whatever other tests have already deployed (each mock keeps its call count per worker).
let calls = 0;

const fn = () => ({
  function: {
    id: 'fn-neontsfunc',
    slug: 'neontsfunc',
    name: 'Neontsfunc',
    invocation_url: 'https://neontsfunc.functions.neon.tech',
    created_at: '2026-06-03T00:00:00Z',
    current_deployment: {
      id: 1,
      status: 'building',
      memory_mib: 256,
      runtime: 'nodejs24',
      created_at: '2026-06-03T00:00:00Z',
    },
  },
});

export default function (req, res) {
  calls += 1;
  if (calls === 1) return res.status(404).send({ message: 'Not Found' });
  return res.send(fn());
}
