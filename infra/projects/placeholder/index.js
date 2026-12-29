// What a new Lambda app answers until its first release (D43).
const [host, port] = process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(':');
require('node:http')
  .createServer((_req, res) => res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '60' }).end('Not released yet\n'))
  .listen(Number(port), host);
