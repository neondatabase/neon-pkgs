let firstDelayedPoll;

export default function (req, res) {
  const { start_time, body_contains, service_name, sort_order, limit } = req.body;
  if (service_name === 'stalled') {
    const timer = setTimeout(() => res.status(500).json({ message: 'mock fallback' }), 8000);
    res.on('close', () => clearTimeout(timer));
    return;
  }

  const now = Date.now();
  const record = (message, timestamp, overrides = {}) => ({
    timestamp: new Date(timestamp).toISOString(),
    message,
    source: 'function',
    service_name,
    severity_text: 'INFO',
    attributes: {},
    ...overrides,
  });
  const ready = 'ready [v1].* "quoted" \\path';
  const candidates = [record(`old ${ready}`, now - 60_000)];
  if (service_name === 'immediate') {
    candidates.push(
      record(`first ${ready}`, now - 3),
      record(`second ${ready}`, now - 2),
      record('request started', now - 6),
      record(`other source ${ready}`, now - 4, { source: 'storage' }),
      record(`other severity ${ready}`, now - 5, { severity_text: 'ERROR' }),
    );
  }
  if (service_name === 'delayed') {
    if (firstDelayedPoll === start_time) {
      candidates.push(record('later ready', Date.parse(start_time) + 1));
    }
    firstDelayedPoll = start_time;
  }

  // The real endpoint applies time and content filters before the page limit.
  const matching = candidates
    .filter((line) =>
      (!start_time || line.timestamp >= start_time) &&
      (!body_contains || line.message.includes(body_contains)) &&
      (!req.body.source || line.source === req.body.source) &&
      (!req.body.severity_text || line.severity_text === req.body.severity_text),
    )
    .sort((a, b) =>
      sort_order === 'asc' ? a.timestamp.localeCompare(b.timestamp) : b.timestamp.localeCompare(a.timestamp),
    );
  const is_truncated = matching.length > limit;
  res.status(200).json({
    logs: matching.slice(0, limit),
    next_cursor: is_truncated ? 'matching-logs-next-page' : '',
    is_truncated,
  });
}
