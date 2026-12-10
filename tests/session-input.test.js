import test from 'node:test';
import assert from 'node:assert/strict';
import { sendText, validateEndpoint } from '../web/session-input.js';

test('session transmits mobile text as code points, preserves newlines and excludes control characters', () => {
  const keys = [];
  sendText({ sendKey: (...args) => keys.push(args) }, 'AéЯ🙂\r\n\tБ\u0000\u001b\u007f\u009f');
  assert.deepEqual(keys, [
    [65], [233], [0x0100042f], [0x0101f642], [0xff0d, 'Enter'], [0xff09, 'Tab'], [0x01000411],
  ]);
});

test('session requires WSS except when both ends are local HTTP loopback', () => {
  const local = new URL('http://127.0.0.1:8787');
  const remote = new URL('https://desk.example');
  assert.equal(validateEndpoint('wss://desk.example/screen', remote), 'wss://desk.example/screen');
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(validateEndpoint(`ws://${host}/screen`, local), `ws://${host}/screen`);
    assert.throws(() => validateEndpoint(`ws://${host}/screen`, remote));
  }
  assert.throws(() => validateEndpoint('ws://127.0.0.1/screen', new URL('https://localhost')));
  for (const bad of ['ws://desk.example/screen', 'https://desk.example', '/screen',
    'wss://bob:secret@desk.example', 'wss://desk.example/screen#fragment', 'ws://localhost.example/screen']) {
    assert.throws(() => validateEndpoint(bad, local));
  }
});
