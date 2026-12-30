export default function (_req, res) {
  res.status(422).json({
    request_id: 'req-1',
    code: 'ROOT_BRANCHES_LIMIT_EXCEEDED',
    message: 'root branches limit exceeded',
  });
}
