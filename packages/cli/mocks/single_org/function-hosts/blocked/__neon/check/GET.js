// A firewall between the CLI and the function.
export default function (req, res) {
  res.status(403).send('<html>Blocked</html>');
}
