import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { attachScreenBridge } from '../server/screen-bridge.mjs';

const origin = 'https://desk.example.test';
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('фиксированный мост передаёт бинарные данные в обе стороны', async (t) => {
  const backend = tcpServer((peer) => {
    peer.write('RFB 003.008\n');
    peer.pipe(peer);
  });
  const targetPort = await listen(backend);
  const server = createServer();
  attachScreenBridge(server, { targetPort, allowedOrigins: [origin] });
  const port = await listen(server);
  t.after(() => { server.close(); backend.close(); });
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/screen', { origin });
  t.after(() => ws.terminate());
  const [greeting] = await once(ws, 'message');
  assert.equal(greeting.toString(), 'RFB 003.008\n');
  const echo = once(ws, 'message');
  ws.send(Buffer.from([0, 127, 128, 255]));
  assert.deepEqual((await echo)[0], Buffer.from([0, 127, 128, 255]));
});

test('отклоняет посторонние origin, произвольные адреса и пустой Origin', async () => {
  const server = createServer();
  attachScreenBridge(server, { allowedOrigins: [origin] });
  const port = await listen(server);
  try {
    for (const [path, from, expected] of [['/screen', 'https://other.example', 403], ['/screen', undefined, 403], ['/screen?target=localhost', origin, 404]]) {
      const ws = new WebSocket('ws://127.0.0.1:' + port + path, { origin: from });
      const [, response] = await once(ws, 'unexpected-response');
      assert.equal(response.statusCode, expected);
      response.resume();
      ws.on('error', () => {});
      ws.terminate();
    }
  } finally { server.close(); }
});

test('конфигурация отклоняет незашифрованный внешний origin', () => {
  assert.throws(() => attachScreenBridge(createServer(), { allowedOrigins: ['http://example.test'] }));
});
