import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';

function isLocalDestination(address) {
  if (typeof address !== 'string' || !isIPv4(address)) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127) || address === '255.255.255.255';
}

export function createMagicPacket(mac) {
  if (typeof mac !== 'string' || !/^[0-9a-f]{2}([:-])(?:[0-9a-f]{2}\1){4}[0-9a-f]{2}$/i.test(mac)) {
    throw new Error('Для MAC нужен формат 02:00:00:00:00:01 или 02-00-00-00-00-01.');
  }
  const bytes = Buffer.from(mac.replace(/[:-]/g, ''), 'hex');
  if ((bytes[0] & 1) !== 0 || bytes.every(byte => byte === 0)) {
    throw new Error('Укажите индивидуальный MAC сетевого адаптера.');
  }
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)]);
}

export function parseDevice(device) {
  if (!device || typeof device.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(device.id)) {
    throw new Error('ID устройства должен содержать от 1 до 64 латинских букв, цифр, дефисов или подчёркиваний и начинаться с буквы или цифры.');
  }
  if (!isLocalDestination(device.address)) {
    throw new Error('Для устройства требуется локальный IPv4-адрес назначения.');
  }
  const port = device.port ?? 9;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Некорректный UDP-порт.');
  return { id: device.id, packet: createMagicPacket(device.mac), address: device.address, port };
}

export function sendMagicPacket(device) {
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    let finished = false;
    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* Сокет мог не привязаться. */ }
      if (error) reject(error);
      else resolve();
    }
    const timer = setTimeout(() => finish(new Error('Истёк срок отправки UDP.')), 3000);
    socket.on('error', finish);
    socket.bind(0, () => {
      if (finished) return;
      try {
        socket.setBroadcast(true);
        socket.send(device.packet, device.port, device.address, finish);
      } catch (error) { finish(error); }
    });
  });
}
