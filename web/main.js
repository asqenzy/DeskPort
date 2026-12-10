import './app.css';
import './install.js';
import { endpointFromInput, localCheckEndpoint, newProfileId, parseProfiles, storageKey, suggestedEndpoint, validateProfile, wakeAddress } from './ui-profiles.js';

const byId = id => document.getElementById(id);
const empty = byId('empty');
const list = byId('device-list');
const addTop = byId('add-top');
const profileDialog = byId('profile-dialog');
const profileForm = byId('profile-form');
const confirmDialog = byId('confirm-dialog');
const wakeDialog = byId('wake-dialog');
const wakeForm = byId('wake-form');
const activity = byId('activity');
const illustration = byId('network-illustration');
empty.prepend(illustration.content.cloneNode(true));
const profileForms = { one: 'профиль', few: 'профиля', many: 'профилей', other: 'профилей' };
const plurals = new Intl.PluralRules('ru');
const localEndpoint = localCheckEndpoint(location);
const warning = byId('storage-warning');
const fields = ['label', 'url', 'deviceId', 'relay'];
let profiles = [];
let editing = null;
let wakeProfile = null;
let opener = null;
let request = null;
let sessionActive = false;
let storageMode = 'persistent';

function showNotice(message, error = false) {
  activity.classList.toggle('notice-error', error);
  activity.textContent = message;
  activity.hidden = !message;
}

function explainStorage(message) {
  warning.textContent = message;
  warning.hidden = false;
}

function readStorage() {
  if (storageMode !== 'persistent') return profiles;
  let value;
  try { value = localStorage.getItem(storageKey); }
  catch {
    storageMode = 'temporary';
    explainStorage('Браузер ограничил доступ к хранилищу. Профили будут доступны до закрытия этой вкладки.');
    return profiles;
  }
  try { return parseProfiles(value, location); }
  catch {
    storageMode = 'temporary';
    explainStorage('Не удалось прочитать сохранённые профили. Новые профили будут временными до закрытия этой вкладки.');
    return profiles;
  }
}

function saveChange(previous, next) {
  const fresh = readStorage();
  const current = previous && fresh.find(item => item.id === previous.id);
  if (previous && JSON.stringify(current) !== JSON.stringify(previous)) {
    profiles = fresh;
    render();
    throw new Error('Профиль изменился в другой вкладке. Закройте окно и откройте его заново.');
  }
  const changed = previous ? fresh.filter(item => item.id !== previous.id) : [...fresh];
  if (next) changed.splice(previous ? fresh.indexOf(current) : changed.length, 0, next);
  if (storageMode === 'persistent') {
    try { localStorage.setItem(storageKey, JSON.stringify(changed)); }
    catch {
      storageMode = 'temporary';
      explainStorage('Не удалось записать профили на устройство. Изменения действуют только в этой вкладке.');
    }
  }
  profiles = changed;
  render();
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.classList.add('i');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function action(label, className, glyph, click) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.append(icon(glyph));
  if (className === 'icon-btn') {
    button.setAttribute('aria-label', label);
    button.title = label;
  } else {
    button.append(document.createTextNode(label));
  }
  button.addEventListener('click', () => click(button));
  return button;
}

function deviceCard(profile, index) {
  const card = document.createElement('article');
  card.className = 'device-card';
  card.dataset.id = profile.id;
  const mark = document.createElement('div');
  mark.className = 'device-icon';
  mark.append(icon('pc'));
  const info = document.createElement('div');
  const title = document.createElement('h2');
  title.className = 'device-title';
  title.textContent = profile.label;
  const host = document.createElement('span');
  host.className = 'device-host';
  const endpoint = new URL(profile.url);
  host.textContent = endpoint.host + (endpoint.pathname === '/screen' ? '' : endpoint.pathname);
  info.append(title, host);
  const edit = action('Настроить профиль «' + profile.label + '»', 'icon-btn', 'settings', button => openProfile(profile, button));
  const actions = document.createElement('div');
  actions.className = 'device-actions';
  const connect = action('Подключиться', 'btn btn-primary', 'diagonal', button => connectTo(profile, button));
  connect.dataset.action = 'connect';
  actions.append(connect);
  if (profile.deviceId) actions.append(action('Разбудить', 'btn btn-plain', 'power', button => openWake(profile, button)));
  card.append(mark, info, edit, actions);
  if (index === 0) {
    card.classList.add('device-featured');
    card.append(illustration.content.cloneNode(true));
  }
  return card;
}

function render() {
  empty.hidden = profiles.length > 0;
  addTop.hidden = !profiles.length;
  const count = profiles.length;
  const summary = byId('device-summary');
  summary.hidden = !count;
  summary.textContent = count ? count + ' ' + profileForms[plurals.select(count)] + ' на этом устройстве' : '';
  byId('check-local-first').hidden = !localEndpoint;
  byId('setup-first').hidden = Boolean(localEndpoint);
  const checkInGuide = Boolean(localEndpoint && profiles.length);
  byId('check-local').hidden = !checkInGuide;
  byId('local-instructions').hidden = checkInGuide;
  list.replaceChildren(...profiles.map(deviceCard));
}

function clearError(id, message = '') {
  const node = byId(id);
  node.textContent = message;
  node.hidden = !message;
}

function returnFocus(id) {
  const fresh = id && list.querySelector('[data-id="' + id + '"] [data-action="connect"]');
  const fallback = profiles.length ? addTop : byId('add-first');
  (fresh || (opener?.isConnected && !opener.hidden ? opener : fallback)).focus();
}

function openProfile(profile, button) {
  if (typeof profileDialog.showModal !== 'function') {
    showNotice('Для окна настройки откройте DeskPort в актуальной версии браузера.', true);
    return;
  }
  showNotice('');
  editing = profile;
  opener = button;
  profileForm.reset();
  for (const field of fields) {
    const input = profileForm.elements.namedItem(field);
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-errormessage');
    input.value = profile?.[field] ?? '';
  }
  if (!profile) profileForm.elements.url.value = suggestedEndpoint(location);
  byId('profile-title').textContent = profile ? 'Настроить профиль' : 'Добавить компьютер';
  byId('delete-profile').hidden = !profile;
  byId('wake-options').open = Boolean(profile?.deviceId);
  clearError('profile-error');
  profileDialog.showModal();
  profileForm.elements.label.focus();
}

profileForm.noValidate = true;
profileForm.addEventListener('input', event => {
  event.target.removeAttribute('aria-invalid');
  event.target.removeAttribute('aria-errormessage');
  clearError('profile-error');
});
profileForm.addEventListener('submit', event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(profileForm));
  try {
    data.url = endpointFromInput(data.url, location);
    const next = { id: editing?.id ?? newProfileId(), ...validateProfile(data, location) };
    saveChange(editing, next);
    profileDialog.close();
    returnFocus(next.id);
    showNotice('Профиль «' + next.label + '» сохранён.');
  } catch (error) {
    clearError('profile-error', error.message);
    if (error.field) {
      const input = profileForm.elements.namedItem(error.field);
      if (input.closest('details')) byId('wake-options').open = true;
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-errormessage', 'profile-error');
      input.focus();
    }
  }
});

byId('delete-profile').addEventListener('click', () => {
  if (!editing) return;
  byId('confirm-description').textContent = 'Профиль «' + editing.label + '» будет удалён с этого устройства. Чтобы снова подключиться, потребуется добавить адрес заново.';
  profileDialog.close();
  confirmDialog.showModal();
  confirmDialog.querySelector('[autofocus]').focus();
});
byId('confirm-form').addEventListener('submit', event => {
  event.preventDefault();
  try {
    saveChange(editing, null);
    showNotice('Профиль «' + editing.label + '» удалён.');
  } catch (error) {
    showNotice(error.message, true);
  }
  confirmDialog.close();
  returnFocus();
});

async function connectTo(profile, button) {
  if (sessionActive) return;
  if (!window.isSecureContext || typeof profileDialog.showModal !== 'function') {
    showNotice('Для удалённого экрана откройте DeskPort по HTTPS в актуальной версии браузера.', true);
    return;
  }
  sessionActive = true;
  opener = button;
  button.disabled = true;
  const originalLabel = button.textContent;
  const originalNodes = Array.from(button.childNodes);
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Открываем сеанс…';
  button.setAttribute('aria-label', originalLabel + '. Открываем сеанс');
  showNotice('');
  function release() {
    sessionActive = false;
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.removeAttribute('aria-label');
    button.replaceChildren(...originalNodes);
    returnFocus(profile.id);
  }
  try {
    const { startSession } = await import('./session.js');
    await startSession({ url: profile.url, label: profile.label, onClose: release });
  } catch {
    release();
    showNotice('Не удалось открыть рабочий стол. Проверьте соединение и перезагрузите страницу.', true);
  }
}

function openWake(profile, button) {
  if (typeof wakeDialog.showModal !== 'function') {
    showNotice('Для пробуждения компьютера откройте DeskPort в актуальной версии браузера.', true);
    return;
  }
  opener = button;
  showNotice('');
  let url;
  try { url = wakeAddress(profile, location); }
  catch (error) { showNotice(error.message, true); return; }
  wakeProfile = profile;
  wakeForm.reset();
  clearError('wake-error');
  byId('wake-description').textContent = 'Компьютер «' + profile.label + '». Команду и токен получит ' + url.origin + '.';
  wakeDialog.showModal();
  wakeForm.elements.token.focus();
}

const wakeErrors = {
  401: 'Сервер отклонил токен. Проверьте его и повторите.',
  403: 'Сервер запретил запрос. Проверьте разрешённый адрес приложения.',
  404: 'Сервер не нашёл компьютер или маршрут пробуждения. Проверьте настройки профиля.',
  429: 'Слишком много запросов. Подождите и повторите.',
  503: 'Сервер временно не может отправить пакет. Проверьте домашнюю сеть.',
};

function setWakeBusy(busy) {
  const submit = byId('submit-wake');
  submit.disabled = busy;
  submit.querySelector('span').textContent = busy ? 'Отправляем…' : 'Разбудить';
}

wakeForm.addEventListener('submit', async event => {
  event.preventDefault();
  const profile = wakeProfile;
  const tokenInput = wakeForm.elements.token;
  if (request || !profile || !tokenInput.value.trim()) return;
  const controller = new AbortController();
  request = controller;
  setWakeBusy(true);
  clearError('wake-error');
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(wakeAddress(profile, location), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokenInput.value.trim() },
      body: JSON.stringify({ deviceId: profile.deviceId }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (request !== controller || !wakeDialog.open) return;
    if (!response.ok) throw new Error(wakeErrors[response.status] || 'Сервер вернул ошибку. Проверьте адрес сервера и повторите.');
    if (!response.headers.get('Content-Type')?.toLowerCase().includes('application/json')) {
      throw new Error('По этому адресу нет ответа сервера пробуждения. Проверьте адрес в профиле.');
    }
    const result = await response.json();
    if (request !== controller || !wakeDialog.open) return;
    if (response.status !== 202 || result?.ok !== true || result.status !== 'sent') {
      throw new Error('Сервер не подтвердил отправку пакета. Проверьте адрес и настройки сервера.');
    }
    wakeDialog.close();
    showNotice('Пакет пробуждения для «' + profile.label + '» отправлен. Подключитесь, когда компьютер загрузится.');
  } catch (error) {
    if (request !== controller || !wakeDialog.open) return;
    const message = error.name === 'AbortError' ? 'Сервер не ответил вовремя. Проверьте сеть и повторите.'
      : (error instanceof TypeError || error instanceof SyntaxError) ? 'Не удалось получить ответ от сервера пробуждения. Проверьте адрес и подключение к частной сети.' : error.message;
    clearError('wake-error', message);
  } finally {
    clearTimeout(timer);
    if (request === controller) {
      request = null;
      setWakeBusy(false);
    }
  }
});

wakeDialog.addEventListener('close', () => {
  request?.abort();
  request = null;
  wakeProfile = null;
  wakeForm.reset();
  setWakeBusy(false);
});
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => {
  const dialog = button.closest('dialog');
  dialog.close();
  returnFocus(editing && dialog === confirmDialog ? editing.id : undefined);
}));
confirmDialog.addEventListener('cancel', () => queueMicrotask(() => returnFocus(editing?.id)));
byId('add-first').addEventListener('click', event => openProfile(null, event.currentTarget));
if (localEndpoint) {
  for (const localButton of [byId('check-local-first'), byId('check-local')]) {
    localButton.addEventListener('click', () => connectTo({ url: localEndpoint, label: 'Этот компьютер' }, localButton));
  }
}
addTop.addEventListener('click', event => openProfile(null, event.currentTarget));
window.addEventListener('storage', event => {
  if (storageMode !== 'persistent' || (event.key !== storageKey && event.key !== null)) return;
  profiles = readStorage();
  render();
});
function updateNetwork() { byId('offline').hidden = navigator.onLine !== false; }
window.addEventListener('online', updateNetwork);
window.addEventListener('offline', updateNetwork);
updateNetwork();
profiles = readStorage();
render();
