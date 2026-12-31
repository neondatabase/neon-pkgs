export default function (req, res) {
  res
    .status(502)
    .send({ code: 'function_load_failed', message: 'FEED_KEY is not set.' });
}
