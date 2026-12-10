import { createCipheriv, randomBytes } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { once } from 'node:events';
import { attachScreenBridge } from '../../server/screen-bridge.mjs';

// A synthetic loopback desktop for testing the production WS bridge and
// noVNC together. No OS input, screen capture, or real credentials are used.
const width = 64;
const height = 32;
const pixel = [35, 177, 103];
const password = 'desk-test';
const pixelFormat = Buffer.from([32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 16, 8, 0, 0, 0, 0]);

function authResponse(challenge) {
  const key = Buffer.alloc(8);
  for (const [i, byte] of Buffer.from(password).subarray(0, 8).entries()) {
    let reversed = 0;
    for (let bit = 0; bit < 8; bit++) reversed |= ((byte >> bit) & 1) << (7 - bit);
    key[i] = reversed;
  }
  // Three equal EDE keys implement the single DES expected by RFB VNC auth.
  const des = createCipheriv('des-ede3-ecb', Buffer.concat([key, key, key]), null);
  des.setAutoPadding(false);
  return Buffer.concat([des.update(challenge), des.final()]);
}

function serverInit() {
  const name = Buffer.from('DeskPort fixture');
  const init = Buffer.alloc(24 + name.length);
  init.writeUInt16BE(width, 0);
  init.writeUInt16BE(height, 2);
  pixelFormat.copy(init, 4);
  init.writeUInt32BE(name.length, 20);
  name.copy(init, 24);
  return init;
}

function rawUpdate(format) {
  if (format[0] !== 32) throw new Error('Expected a 32-bit RFB pixel format');
  const frame = Buffer.alloc(16 + width * height * 4);
  frame.writeUInt16BE(1, 2); // one rectangle, RAW encoding
  frame.writeUInt16BE(width, 8);
  frame.writeUInt16BE(height, 10);
  const value = (pixel[0] << format[10]) | (pixel[1] << format[11]) | (pixel[2] << format[12]);
  for (let i = 16; i < frame.length; i += 4) {
    if (format[2]) frame.writeUInt32BE(value >>> 0, i);
    else frame.writeUInt32LE(value >>> 0, i);
  }
  return frame;
}

function handleDesktop(socket, fixture) {
  let buffer = Buffer.alloc(0);
  let state = 'version';
  let format = pixelFormat;
  let sentFrame = false;
  const challenge = randomBytes(16);
  socket.write('RFB 003.008\n');

  function consume(length) {
    const data = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return data;
  }

  function processOne() {
    if (state === 'version' && buffer.length >= 12) {
      if (consume(12).toString() !== 'RFB 003.008\n') throw new Error('Unexpected RFB version');
      socket.write(Buffer.from([1, 2])); // one supported type, VNC authentication
      state = 'auth-type';
    } else if (state === 'auth-type' && buffer.length >= 1) {
      if (consume(1)[0] !== 2) throw new Error('Unexpected RFB security type');
      socket.write(challenge);
      state = 'challenge';
    } else if (state === 'challenge' && buffer.length >= 16) {
      if (!consume(16).equals(authResponse(challenge))) {
        const reason = Buffer.from('Credentials rejected');
        const failure = Buffer.alloc(8);
        failure.writeUInt32BE(1, 0);
        failure.writeUInt32BE(reason.length, 4);
        socket.end(Buffer.concat([failure, reason]));
        state = 'closed';
        return false;
      }
      socket.write(Buffer.alloc(4));
      state = 'shared';
    } else if (state === 'shared' && buffer.length >= 1) {
      consume(1);
      socket.write(serverInit());
      state = 'desktop';
    } else if (state === 'desktop' && buffer.length) {
      const type = buffer[0];
      if (type === 2 && buffer.length < 4) return false;
      const lengths = { 0: 20, 2: type === 2 ? 4 + 4 * buffer.readUInt16BE(2) : 0, 3: 10, 4: 8, 5: 6 };
      const length = lengths[type];
      if (!length) throw new Error('Unexpected RFB client message ' + type);
      if (buffer.length < length) return false;
      const message = consume(length);
      if (type === 0) format = message.subarray(4);
      if (type === 3 && !sentFrame) {
        socket.write(rawUpdate(format));
        sentFrame = true;
      }
      if (type === 4) fixture.keys.push({ down: Boolean(message[1]), keysym: message.readUInt32BE(4) });
      if (type === 5) fixture.pointer.push({ buttons: message[1], x: message.readUInt16BE(2), y: message.readUInt16BE(4) });
    } else {
      return false;
    }
    return true;
  }
  socket.on('data', (data) => {
    try {
      buffer = Buffer.concat([buffer, data]);
      while (processOne()) { /* drain complete protocol messages */ }
    } catch (error) {
      fixture.errors.push(error.message);
      socket.destroy();
    }
  });
  socket.on('error', () => socket.destroy());
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

export async function syntheticTcpDesktop() {
  const fixture = { keys: [], pointer: [], errors: [], pixel, password };
  const sockets = new Set();
  const desktop = createTcpServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    handleDesktop(socket, fixture);
  });
  const targetPort = await listen(desktop);
  return {
    ...fixture, targetPort,
    async close() {
      const closed = once(desktop, 'close');
      for (const socket of sockets) socket.destroy();
      desktop.close();
      await closed;
    },
  };
}

export async function syntheticDesktop(origin) {
  const fixture = await syntheticTcpDesktop();
  const http = createHttpServer();
  attachScreenBridge(http, { targetPort: fixture.targetPort, allowedOrigins: [origin] });
  const port = await listen(http);
  return {
    ...fixture,
    url: 'ws://127.0.0.1:' + port + '/screen',
    async close() {
      const closed = once(http, 'close');
      http.close();
      await Promise.all([fixture.close(), closed]);
    },
  };
}
