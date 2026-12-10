import { validateEndpoint } from './session-input.js';

export const storageKey = 'deskport.profiles.v1';
export const deviceIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLocalTest(page, endpoint) {
  return page.protocol === 'http:' && loopbackHosts.has(page.hostname) && loopbackHosts.has(endpoint.hostname);
}

export function suggestedEndpoint(page) {
  if (page.protocol === 'https:') return 'wss://' + page.host + '/screen';
  if (isLocalTest(page, page)) return 'ws://' + page.host + '/screen';
  return '';
}

export function localCheckEndpoint(page) {
  return loopbackHosts.has(page.hostname) ? suggestedEndpoint(page) : '';
}

// Accept an address copied from the launch window or the browser address bar.
// The saved profile still uses the original, version-1 WebSocket format.
export function endpointFromInput(value, page) {
  const raw = String(value ?? '').trim();
  if (!/^https?:\/\//i.test(raw)) return raw;
  try {
    const origin = endpoint(raw, 'relay', page);
    return suggestedEndpoint(new URL(origin));
  } catch {
    throw new ProfileError('url', 'Вставьте HTTPS-ссылку на главную DeskPort без пути и параметров или полный WSS-адрес экрана.');
  }
}

class ProfileError extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

function endpoint(value, field, page) {
  const raw = value.trim();
  const isDesktop = field === 'url';
  const example = isDesktop ? 'wss://pc.example.net/screen' : 'https://relay.example.net';
  let url;
  try {
    if (!/^[a-z]+:\/\//i.test(raw) || /[\s\\]/u.test(raw) || raw.length > 2048) throw new Error();
    url = new URL(raw);
  } catch {
    throw new ProfileError(field, 'Введите полный адрес, например ' + example + '.');
  }
  if (url.username || url.password || raw.split('/')[2].includes('@') || raw.includes('?') || raw.includes('#')) {
    throw new ProfileError(field, 'Укажите адрес без учётных данных, параметров и фрагмента.');
  }
  if (isDesktop) {
    try { return validateEndpoint(raw, page); }
    catch (error) { throw new ProfileError(field, error.message); }
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalTest(page, url))) {
    throw new ProfileError(field, 'Для сервера пробуждения требуется HTTPS.');
  }
  if (url.pathname !== '/') {
    throw new ProfileError(field, 'Для сервера пробуждения укажите только протокол, имя и при необходимости порт.');
  }
  return url.origin;
}

export function validateProfile(data, page) {
  const label = String(data.label ?? '').trim();
  if (!label || label.length > 80) throw new ProfileError('label', 'Введите название длиной от 1 до 80 символов.');
  const url = endpoint(String(data.url ?? ''), 'url', page);
  const deviceId = String(data.deviceId ?? '').trim();
  const relayInput = String(data.relay ?? '').trim();
  if (deviceId && !deviceIdPattern.test(deviceId)) {
    throw new ProfileError('deviceId', 'Начните идентификатор с латинской буквы или цифры. Допустимы также дефис и нижнее подчёркивание, всего до 64 символов.');
  }
  if (relayInput && !deviceId) throw new ProfileError('deviceId', 'Укажите идентификатор компьютера на сервере пробуждения.');
  const relay = relayInput ? endpoint(relayInput, 'relay', page) : '';
  return { label, url, deviceId, relay };
}

export function parseProfiles(raw, page) {
  if (raw === null) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('Неверный формат хранилища.');
  const ids = new Set();
  return parsed.map(item => {
    if (!item || typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(item.id) || ids.has(item.id)) {
      throw new Error('Неверный идентификатор профиля.');
    }
    ids.add(item.id);
    return { id: item.id, ...validateProfile(item, page) };
  });
}

export function wakeAddress(profile, page) {
  if (page.protocol !== 'https:' && !isLocalTest(page, page)) {
    throw new ProfileError('relay', 'Откройте DeskPort по HTTPS для отправки токена пробуждения.');
  }
  const origin = endpoint(profile.relay || page.origin, 'relay', page);
  return new URL('/api/wake', origin);
}

export function newProfileId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
