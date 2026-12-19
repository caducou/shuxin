/* 本地 E2E 用的 Turnstile siteverify 模拟服务（只监听 127.0.0.1:8788）。
   Worker 测试环境通过 TURNSTILE_VERIFY_URL 指向这里，验证“先验证后生成”链路。 */
import http from 'node:http';

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (req.url === '/siteverify' && req.method === 'POST') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const ok = body.includes('mock-pass-token') && body.includes('test-secret');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok
        ? { success: true, action: 'create_letter', 'error-codes': [] }
        : { success: false, action: 'create_letter', 'error-codes': ['invalid-input-response'] }));
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});
server.listen(8788, '127.0.0.1', () => console.log('turnstile mock on 8788'));
