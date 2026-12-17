// Deployed as Node: deploying it as python314 must be refused before anything is packaged.
export default function (req, res) {
  return res.send({
    function: {
      id: 'fn-nodeapi',
      slug: 'nodeapi',
      name: 'Nodeapi',
      invocation_url: 'https://nodeapi.functions.neon.tech',
      created_at: '2026-06-03T00:00:00Z',
      current_deployment: {
        id: 3,
        status: 'completed',
        memory_mib: 256,
        runtime: 'nodejs24',
        created_at: '2026-06-03T00:00:00Z',
      },
    },
  });
}
