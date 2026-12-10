import test from 'node:test';
import assert from 'node:assert/strict';
import { endpointFromInput, localCheckEndpoint, parseProfiles, suggestedEndpoint, validateProfile, wakeAddress } from '../web/ui-profiles.js';

const page = new URL('https://desk.example.test');
const local = new URL('http://127.0.0.1:4173');
const raw = { label: ' Дом ', url: 'wss://desk.example.test/screen', deviceId: ' HOME_1 ', relay: '' };

test('предлагает разовый локальный сеанс только на компьютере, где открыт loopback-шлюз', () => {
  assert.equal(localCheckEndpoint(local), 'ws://127.0.0.1:4173/screen');
  assert.equal(localCheckEndpoint(new URL('https://localhost:8443')), 'wss://localhost:8443/screen');
  assert.equal(localCheckEndpoint(page), '');
  assert.equal(localCheckEndpoint(new URL('https://localhost.example.test')), '');
});

test('при добавлении профиля превращает ссылку на приложение в совместимый адрес экрана', () => {
  assert.equal(endpointFromInput(' https://desk.example.test:8443/ ', page), 'wss://desk.example.test:8443/screen');
  assert.equal(endpointFromInput('http://127.0.0.1:4173', local), 'ws://127.0.0.1:4173/screen');
  assert.equal(endpointFromInput(raw.url, page), raw.url);
  for (const address of ['http://192.168.3.2', 'https://bob@desk.example.test', 'https://desk.example.test/?token=hello', 'https://desk.example.test/other']) {
    assert.throws(() => endpointFromInput(address, page), { field: 'url' });
  }
  assert.throws(() => endpointFromInput('http://127.0.0.1', page), { field: 'url' });
});

test('предлагает шлюз по адресу установленного приложения', () => {
  assert.equal(suggestedEndpoint(page), 'wss://desk.example.test/screen');
  assert.equal(suggestedEndpoint(local), 'ws://127.0.0.1:4173/screen');
  assert.equal(suggestedEndpoint(new URL('http://192.168.10.2')), '');
});

test('сохраняет только поля профиля и корректно выбирает сервер пробуждения', () => {
  const profile = validateProfile({ ...raw, token: 'discarded', password: 'discarded' }, page);
  assert.deepEqual(profile, { label: 'Дом', url: raw.url, deviceId: 'HOME_1', relay: '' });
  assert.equal(wakeAddress(profile, page).href, 'https://desk.example.test/api/wake');
  const offsite = validateProfile({ ...raw, relay: 'https://relay.example.test:8443' }, page);
  assert.equal(wakeAddress(offsite, page).href, 'https://relay.example.test:8443/api/wake');
});

test('отклоняет учётные данные, параметры, небезопасные протоколы и невалидные адреса', () => {
  for (const url of ['ws://desk.example.test/screen', 'https://pc.example.test', 'wss://user@pc.example.test', 'wss://@pc.example.test', 'wss://pc.example.test/screen?ticket=1', 'wss://pc.example.test/screen#fragment', 'wss://pc.example.test/#', 'wss://pc.example.test/?', '/screen', 'wss://pc.example.test/hello world']) {
    assert.throws(() => validateProfile({ ...raw, url }, page), { field: 'url' });
  }
  for (const relay of ['http://relay.example.test', '//relay.example.test', 'https://relay.example.test/path', 'https://relay.example.test?token=1']) {
    assert.throws(() => validateProfile({ ...raw, relay }, page), { field: 'relay' });
  }
});

test('допускает незашифрованный тестовый шлюз только между loopback-адресами', () => {
  const loop = { ...raw, url: 'ws://[::1]:4080/screen', relay: 'http://localhost:4080' };
  assert.equal(validateProfile(loop, local).url, loop.url);
  assert.throws(() => validateProfile(loop, page), { field: 'url' });
  assert.throws(() => validateProfile({ ...loop, url: raw.url, relay: 'http://192.168.1.1' }, local), { field: 'relay' });
  assert.throws(() => wakeAddress({ relay: '' }, new URL('http://remote.example.test')), { field: 'relay' });
  assert.throws(() => wakeAddress({ relay: 'https://trusted.example.test' }, new URL('http://remote.example.test')), { field: 'relay' });
});

test('проверяет идентификаторы профилей и параметры пробуждения', () => {
  assert.throws(() => validateProfile({ ...raw, label: '  ' }, page), { field: 'label' });
  for (const deviceId of ['_home', 'дом', 'home/host', 'a'.repeat(65)]) {
    assert.throws(() => validateProfile({ ...raw, deviceId }, page), { field: 'deviceId' });
  }
  assert.throws(() => validateProfile({ ...raw, deviceId: '', relay: 'https://relay.example.test' }, page), { field: 'deviceId' });
  const saved = { id: 'one', ...raw };
  assert.equal(parseProfiles(JSON.stringify([saved]), page)[0].label, 'Дом');
  assert.deepEqual(parseProfiles(null, page), []);
  assert.throws(() => parseProfiles(JSON.stringify([saved, saved]), page));
  assert.throws(() => parseProfiles(JSON.stringify([{ ...saved, id: '<unexpected>' }]), page));
  assert.throws(() => parseProfiles('{}', page));
});
