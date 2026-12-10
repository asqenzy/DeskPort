// RFB uses X11 keysyms. Latin-1 is directly encoded, other printable
// Unicode code points use the X11 Unicode range.
export function sendText(rfb, value) {
  for (const character of value.replace(/\r\n?/g, '\n')) {
    if (character === '\n') {
      rfb.sendKey(0xff0d, 'Enter');
    } else if (character === '\t') {
      rfb.sendKey(0xff09, 'Tab');
    } else {
      const codePoint = character.codePointAt(0);
      if (codePoint >= 0x20 && (codePoint < 0x7f || codePoint >= 0xa0)) {
        rfb.sendKey(codePoint <= 0xff ? codePoint : 0x01000000 + codePoint);
      }
    }
  }
}

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function validateEndpoint(value, page = globalThis.location) {
  const error = 'Укажите полный адрес шлюза в формате wss:// без логина, пароля и фрагмента.';
  if (typeof value !== 'string' || !/^wss?:\/\//i.test(value)) throw new Error(error);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(error);
  }
  const localHttp = page?.protocol === 'http:' && loopback.has(page.hostname) && loopback.has(url.hostname);
  if (!url.hostname || url.username || url.password || url.hash || (url.protocol === 'ws:' && !localHttp)) {
    throw new Error(error);
  }
  return url.href;
}
