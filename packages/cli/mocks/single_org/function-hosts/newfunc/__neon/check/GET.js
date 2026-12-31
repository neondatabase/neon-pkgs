// Neon's own answer once the function has loaded.
export default function (req, res) {
  res.status(404).send({ code: 'not_found' });
}
