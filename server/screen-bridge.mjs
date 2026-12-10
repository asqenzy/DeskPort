import { createConnection, isIP } from 'node:net';
import { createWebSocketStream, WebSocketServer } from 'ws';

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

function permittedOrigin(value) {
  const url = new URL(value);
  if (value !== url.origin || !(url.protocol === 'https:' ||
      (url.protocol === 'http:' && loopback.has(url.hostname)))) {
    throw new Error('Для экрана укажите точный HTTPS origin приложения без пути.');
  }
  return value;
}

// Upgrades can reach only the single VNC host chosen by the local operator.
export function attachScreenBridge(server, { targetHost = '127.0.0.1', targetPort = 5900, allowedOrigins }) {
  const origins = new Set(allowedOrigins.map(permittedOrigin));
  if (!origins.size || !Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535 ||
      (!isIP(targetHost) && !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(targetHost))) {
    throw new Error('Проверьте адрес VNC, порт и разрешённый origin.');
  }
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024 });
  const reject = (socket, status) => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');

  function upgrade(req, socket, head) {
    if (req.url !== '/screen') return reject(socket, '404 Not Found');
    if (!origins.has(req.headers.origin)) return reject(socket, '403 Forbidden');
    if (sockets.clients.size >= 8) return reject(socket, '503 Service Unavailable');
    sockets.handleUpgrade(req, socket, head, (ws) => {
      const peer = createConnection({ host: targetHost, port: targetPort });
      peer.setNoDelay(true);
      const deadline = setTimeout(() => peer.destroy(new Error('VNC connect timeout')), 10_000);
      const finish = () => { clearTimeout(deadline); peer.destroy(); };
      ws.once('close', finish);
      ws.on('error', finish);
      peer.once('error', () => { clearTimeout(deadline); ws.close(1011, 'VNC unavailable'); });
      peer.once('connect', () => {
        clearTimeout(deadline);
        if (ws.readyState !== ws.OPEN) return finish();
        const stream = createWebSocketStream(ws);
        stream.on('error', finish);
        peer.pipe(stream).pipe(peer);
      });
    });
  }

  server.on('upgrade', upgrade);
  const httpClose = server.close;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    server.off('upgrade', upgrade);
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    server.close = httpClose;
  }
  // An HTTP server waits for upgraded sockets before emitting 'close'.
  // Release those sockets first, including connections still waiting for VNC.
  server.close = function closeWithScreenSessions(callback) {
    close();
    return httpClose.call(this, callback);
  };
  return { close };
}
