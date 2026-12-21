export default function (req, res) {
  return res.status(404).send({ message: 'Not Found' });
}
