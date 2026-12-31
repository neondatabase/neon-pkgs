export default function (req, res) {
  res.json({
    project: {
      id: 'new-project-orgkey',
      name: req.body.project.name,
      region_id: req.body.project.region_id,
      created_at: '2026-01-01T00:00:00.000Z',
    },
    connection_uris: [],
    branch: {
      id: 'br-main-orgkey-123456',
      name: 'main',
      created_at: '2026-01-01T00:00:00.000Z',
    },
  });
}
