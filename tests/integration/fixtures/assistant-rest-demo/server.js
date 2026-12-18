const http = require('node:http');

const server = http.createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (request.method !== 'GET') {
    response.writeHead(405, { Allow: 'GET' });
    return response.end(JSON.stringify({ error: 'Method not allowed' }));
  }
  if (path === '/' || path === '/health') {
    return response.end(JSON.stringify({ status: 'ok', message: 'Hello from SaaShup!' }));
  }
  if (path === '/api/greeting') {
    return response.end(JSON.stringify({ greeting: 'Hello from your REST application!' }));
  }
  if (path === '/api/version') {
    return response.end(JSON.stringify({ version: '1.0.0' }));
  }
  response.writeHead(404);
  return response.end(JSON.stringify({ error: 'Not found' }));
});
server.listen(Number(process.env.PORT) || 3000, '0.0.0.0');
