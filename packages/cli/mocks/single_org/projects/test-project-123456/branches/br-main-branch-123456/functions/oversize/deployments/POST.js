export default function (req, res) {
  return res.status(413).send({ message: 'compressed ZIP exceeds the 32 MiB limit' });
}
