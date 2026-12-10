import { sendText, validateEndpoint } from './session-input.js';
import './session.css';

let activeDialog = null;
const credentialLabels = { username: 'Имя пользователя', password: 'Пароль', target: 'Целевой компьютер' };

const layout = `
  <div class="dp-session-shell">
    <header class="dp-session-header">
      <div class="dp-session-title">
        <h2 id="dp-session-label"></h2>
        <span class="dp-session-status" role="status" aria-live="polite"></span>
      </div>
      <button type="button" class="dp-session-exit" data-action="exit">Завершить сеанс</button>
    </header>
    <div class="dp-session-stage">
      <div class="dp-session-screen" aria-label="Экран удалённого компьютера"></div>
      <section class="dp-session-message" aria-labelledby="dp-session-heading">
        <h3 id="dp-session-heading"></h3>
        <p class="dp-session-description"></p>
        <div class="dp-session-answer"></div>
      </section>
    </div>
    <form class="dp-session-typing" id="dp-session-typing" hidden>
      <label for="dp-session-text">Текст для удалённого компьютера</label>
      <textarea id="dp-session-text" rows="2" maxlength="4000" autocomplete="off" autocapitalize="off" spellcheck="false"></textarea>
      <div class="dp-session-actions">
        <button type="submit" class="dp-session-primary">Ввести на ПК</button>
        <button type="button" data-action="enter">Enter</button>
        <button type="button" data-action="backspace">Backspace</button>
      </div>
    </form>
    <div class="dp-session-tools" role="group" aria-label="Управление удалённым компьютером" hidden>
      <button type="button" data-action="typing" aria-expanded="false" aria-controls="dp-session-typing">Ввод текста</button>
      <button type="button" data-action="escape">Esc</button>
      <button type="button" data-action="ctrl-alt-del">Ctrl+Alt+Del</button>
      <button type="button" data-action="zoom" aria-pressed="false">Масштаб 1:1</button>
      <button type="button" data-action="pan" aria-pressed="false" hidden>Перемещение экрана</button>
    </div>
  </div>`;

export async function startSession({ url, label, onClose }) {
  const endpoint = validateEndpoint(url);
  if (!window.isSecureContext) throw new Error('Для сеанса откройте DeskPort по HTTPS.');
  if (activeDialog) {
    activeDialog.focus();
    return;
  }

  const dialog = document.createElement('dialog');
  if (typeof dialog.showModal !== 'function') throw new Error('Для удалённого экрана обновите браузер.');
  dialog.className = 'dp-session';
  dialog.setAttribute('aria-labelledby', 'dp-session-label');
  dialog.innerHTML = layout;
  const find = (selector) => dialog.querySelector(selector);
  const button = (action) => find('[data-action="' + action + '"]');
  const status = find('.dp-session-status');
  const title = find('#dp-session-label');
  const panel = find('.dp-session-message');
  const heading = find('#dp-session-heading');
  const description = find('.dp-session-description');
  const answer = find('.dp-session-answer');
  const screen = find('.dp-session-screen');
  const toolbar = find('.dp-session-tools');
  const typing = find('.dp-session-typing');
  const textBox = find('#dp-session-text');
  const previousFocus = document.activeElement;
  const name = label || 'Удалённый компьютер';
  const lifetime = new AbortController();
  let closed = false;
  let attempt = null;
  let client = null;
  let connected = false;
  let timer;

  function showMessage(shortStatus, message, detail) {
    status.textContent = shortStatus;
    heading.textContent = message;
    description.textContent = detail;
    answer.replaceChildren();
    panel.hidden = false;
  }

  function clearConnection() {
    clearTimeout(timer);
    attempt?.abort();
    attempt = null;
    connected = false;
    dialog.classList.remove('dp-session-connected');
    toolbar.hidden = true;
    typing.hidden = true;
    textBox.value = '';
    button('typing').setAttribute('aria-expanded', 'false');
    button('zoom').setAttribute('aria-pressed', 'false');
    button('pan').setAttribute('aria-pressed', 'false');
    button('pan').hidden = true;
    const old = client;
    client = null;
    old?.disconnect();
    screen.replaceChildren();
  }

  function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    clearConnection();
    answer.replaceChildren();
    if (dialog.open) dialog.close();
    dialog.remove();
    activeDialog = null;
    if (previousFocus?.isConnected) previousFocus.focus();
    onClose?.();
  }

  function endWithMessage(message, detail) {
    clearConnection();
    showMessage('Сеанс завершён', message, detail);
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'dp-session-primary';
    retry.textContent = 'Подключиться снова';
    retry.onclick = connect;
    answer.append(retry);
    retry.focus();
  }

  function startTimer() {
    clearTimeout(timer);
    timer = setTimeout(() => endWithMessage('Компьютер не ответил',
      'Проверьте адрес шлюза, VPN и питание компьютера.'), 30000);
  }

  function askCredentials({ detail }) {
    clearTimeout(timer);
    const fields = detail.types;
    if (!Array.isArray(fields) || !fields.length || fields.some((key) => !Object.hasOwn(credentialLabels, key))) {
      endWithMessage('Неизвестный способ входа', 'Проверьте параметры аутентификации VNC-сервера.');
      return;
    }
    showMessage('Ожидание входа', 'Вход на компьютер', 'Введите данные, заданные на вашем VNC-сервере.');
    const form = document.createElement('form');
    form.className = 'dp-session-credentials';
    for (const key of fields) {
      const wrapper = document.createElement('label');
      wrapper.textContent = credentialLabels[key];
      const input = document.createElement('input');
      input.name = key;
      input.type = key === 'password' ? 'password' : 'text';
      input.autocomplete = key === 'password' ? 'current-password' : key === 'username' ? 'username' : 'off';
      input.spellcheck = false;
      input.setAttribute('autocapitalize', 'none');
      wrapper.append(input);
      form.append(wrapper);
    }
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'dp-session-primary';
    submit.textContent = 'Войти';
    form.append(submit);
    form.onsubmit = (event) => {
      event.preventDefault();
      const credentials = Object.fromEntries(new FormData(form));
      form.reset();
      showMessage('Подключение', 'Проверяем данные входа', 'Ожидаем ответ компьютера.');
      startTimer();
      client.sendCredentials(credentials);
    };
    answer.append(form);
    form.querySelector('input').focus();
  }

  async function verifyServer({ detail }, signal) {
    clearTimeout(timer);
    if (detail.type !== 'RSA' || !(detail.publickey instanceof Uint8Array)) {
      endWithMessage('Не удалось проверить сервер', 'VNC-сервер предложил неизвестный тип ключа.');
      return;
    }
    try {
      const bytes = await crypto.subtle.digest('SHA-256', detail.publickey);
      if (signal.aborted) return;
      showMessage('Проверка ключа', 'Сверьте отпечаток ключа',
        'Сравните SHA-256 с отпечатком, полученным у владельца VNC-сервера по доверенному каналу.');
      const fingerprint = document.createElement('code');
      fingerprint.className = 'dp-session-fingerprint';
      fingerprint.textContent = Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, '0')).join(':');
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.textContent = 'Отпечаток совпадает';
      approve.onclick = () => {
        showMessage('Подключение', 'Проверяем соединение', 'Ожидаем ответ компьютера.');
        startTimer();
        client.approveServer();
      };
      answer.append(fingerprint, approve);
      approve.focus();
    } catch {
      if (!signal.aborted) endWithMessage('Не удалось проверить ключ', 'Обновите браузер и повторите подключение.');
    }
  }

  async function connect() {
    clearConnection();
    attempt = new AbortController();
    const { signal } = attempt;
    title.textContent = name;
    showMessage('Подключение', 'Соединяемся с компьютером', 'Открываем защищённый канал к шлюзу.');
    startTimer();
    try {
      const { default: RFB } = await import('@novnc/novnc');
      if (signal.aborted) return;
      client = new RFB(screen, endpoint);
      client.scaleViewport = true;
      client.resizeSession = false;
      client.clipViewport = false;
      client.focusOnClick = true;
      // noVNC has a custom EventTarget. Guard callbacks explicitly, including
      // events from an old socket arriving after a retry.
      const listen = (event, handler) => client.addEventListener(event, (data) => {
        if (!signal.aborted) handler(data);
      });
      listen('credentialsrequired', askCredentials);
      listen('serververification', (event) => verifyServer(event, signal));
      listen('connect', () => {
        clearTimeout(timer);
        connected = true;
        panel.hidden = true;
        answer.replaceChildren();
        toolbar.hidden = false;
        dialog.classList.add('dp-session-connected');
        status.textContent = 'Сеанс активен';
        client.focus();
      });
      listen('securityfailure', () => endWithMessage('Сервер отклонил вход',
        'Проверьте данные для входа и разрешённые на VNC-сервере способы аутентификации.'));
      listen('disconnect', ({ detail }) => endWithMessage(
        detail.clean ? 'Сеанс завершён' : 'Связь с компьютером прервана',
        detail.clean ? 'Удалённый экран закрыт.' : 'Проверьте доступ к сети, сертификат шлюза и состояние VNC-сервера.'));
    } catch {
      if (!signal.aborted) endWithMessage('Не удалось открыть сеанс',
        'Проверьте доступность приложения и шлюза, затем повторите подключение в актуальном браузере.');
    }
  }

  button('exit').onclick = close;
  dialog.addEventListener('cancel', (event) => {
    // Esc belongs to the remote desktop while it has focus.
    event.preventDefault();
    if (!connected || !screen.contains(document.activeElement)) close();
  });
  dialog.addEventListener('close', close, { signal: lifetime.signal });
  window.addEventListener('pagehide', close, { signal: lifetime.signal });
  button('typing').onclick = () => {
    typing.hidden = !typing.hidden;
    button('typing').setAttribute('aria-expanded', String(!typing.hidden));
    if (typing.hidden) client?.focus();
    else textBox.focus();
  };
  typing.onsubmit = (event) => {
    event.preventDefault();
    if (!connected) return;
    sendText(client, textBox.value);
    textBox.value = '';
    textBox.focus();
  };
  for (const [action, keysym, code] of [
    ['escape', 0xff1b, 'Escape'], ['enter', 0xff0d, 'Enter'], ['backspace', 0xff08, 'Backspace'],
  ]) {
    button(action).onclick = () => {
      if (!connected) return;
      client.sendKey(keysym, code);
      if (typing.hidden) client.focus();
      else textBox.focus();
    };
  }
  button('ctrl-alt-del').onclick = () => {
    if (connected) { client.sendCtrlAltDel(); client.focus(); }
  };
  button('zoom').onclick = () => {
    if (!connected) return;
    const originalSize = client.scaleViewport;
    client.scaleViewport = !originalSize;
    client.clipViewport = originalSize;
    client.dragViewport = false;
    button('zoom').setAttribute('aria-pressed', String(originalSize));
    button('pan').hidden = !originalSize;
    button('pan').setAttribute('aria-pressed', 'false');
    client.focus();
  };
  button('pan').onclick = () => {
    if (!connected) return;
    client.dragViewport = !client.dragViewport;
    button('pan').setAttribute('aria-pressed', String(client.dragViewport));
    client.focus();
  };

  title.textContent = name;
  document.body.append(dialog);
  try {
    dialog.showModal();
  } catch (error) {
    close();
    throw error;
  }
  activeDialog = dialog;
  await connect();
}
