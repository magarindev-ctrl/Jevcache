import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { hashText } from '../src/config.js';
import { createCacheTelemetry, extractDisplayKeys } from '../src/telemetry.js';
import { initJevcachePlugin } from '../src/main.js';
import { resolveScopeIdentity } from '../src/scope.js';

const key = (room) => 'char:c:chat:' + room;
const badge = (chatId, room = 'a', hitPct = 80) => ({
  chatId,
  scopeHash: hashText(key(room)),
  msgKey: 'm:' + room + chatId,
  evidence: 'reported',
  hitPct,
  prefixPct: 75,
  keys: [],
});

function fixture(t, saved, wide = false) {
  const calls = {};
  const count = (k) => {
    calls[k] = (calls[k] || 0) + 1;
  };
  const timers = new Map();
  const targets = new Map();
  const pills = new Map();
  const state = { room: 'a', idx: 0, width: 1200, visible: true };
  let notify;
  const main = { matches: () => true };
  const screen = { getParent: () => main };
  const list = () => ({
    getParent: () => screen,
    matches(s) {
      return s === ':root *' && this === state.list;
    },
    querySelector(s) {
      count('group');
      return state.visible && (!state.id || s.includes('"' + state.id + '"')) ? {} : null;
    },
  });
  state.list = list();
  const fire = (node) => {
    if (targets.has(node) || targets.get(main)?.subtree) notify([]);
  };
  const doc = {
    querySelector(s) {
      count('query');
      if (s === 'body') {
        return {
          getBoundingClientRect() {
            count('rect');
            return state;
          },
        };
      }
      if (s === '#app main') return main;
      if (s === '.default-chat-screen') return wide ? null : screen;
      if (s === '.default-chat-screen .chat-message-container' && !wide) {
        return { getParent: () => state.list };
      }
      if (s === '.risu-chat') return {};
      if (!s.startsWith('.risu-chat[')) return null;
      count('row');
      const id = s.split('"')[1];
      return state.visible
        ? {
            getParent: () => ({
              querySelector: () => pills.get(id),
              appendChild(p) {
                pills.set(id, p);
                fire(p);
              },
            }),
          }
        : null;
    },
    querySelectorAll(s) {
      count('batch');
      const found = [...pills.values()].filter((p) => s.includes(p.id) || s === '[x-jc-badge]');
      return {
        length: () => found.length,
        at(i) {
          count('at');
          return found[i];
        },
      };
    },
    createElement() {
      return {
        setAttribute(k, v) {
          if (k === 'x-jc-badge') this.id = v;
        },
        async getAttribute() {
          count('attr');
        },
        setStyleAttribute(v) {
          this.style = v;
        },
        setTextContent(v) {
          count('text');
          this.text = v;
          if (pills.has(this.id)) fire(this);
        },
        addEventListener(k, fn) {
          this[k] = fn;
          return 1;
        },
        removeEventListener() {
          count('off');
        },
        remove() {
          pills.delete(this.id);
          fire(this);
        },
      };
    },
  };
  const api = {
    getRootDocument: () => doc,
    createMutationObserver(cb) {
      count('observer');
      notify = cb;
      return {
        observe: (el, opts) => targets.set(el, opts),
        disconnect: () => targets.clear(),
      };
    },
    getCurrentCharacterIndex() {
      count('idx');
      return 0;
    },
    getCurrentChatIndex() {
      count('idx');
      return state.idx;
    },
    getCharacterFromIndex() {
      count('char');
      return { chaId: 'c', chats: [{ id: state.room }] };
    },
    getChatFromIndex() {
      count('chat');
      return { id: state.room };
    },
  };
  const tele = createCacheTelemetry({
    api,
    storage: { getResponseBadges: () => saved },
    scheduleFn(fn, ms) {
      timers.set(fn, ms);
      return fn;
    },
    clearTimerFn: (fn) => timers.delete(fn),
  });
  t.after(() => tele.dispose());
  async function run(ms) {
    const fn = [...timers.keys()].find((f) => timers.get(f) === ms);
    assert.ok(fn, 'timer ' + ms);
    timers.delete(fn);
    await fn();
    await tick();
  }
  return { api, tele, calls, targets, timers, pills, state, fire, run, list };
}

test('empty hydration starts no observer, timers or resize listener', async (t) => {
  const { tele, calls, timers, targets } = fixture(t, []);
  await tele.requestDomPermission();
  assert.equal(tele.needsDisplayFallback(), false);
  await tele.dispose();
  assert.deepEqual(calls, {});
  assert.equal(targets.size + timers.size, 0);
});

test('no DOM work before first valid ID, then one observer and a local mobile peek', async (t) => {
  const { tele, calls, pills, timers, targets, state, run } = fixture(t, [{ keys: ['f:legacy'] }]);
  await tele.requestDomPermission();
  await tele.reconcileDomBadges();
  assert.deepEqual(calls, {});
  state.width = 390;
  tele.observeOutbound({ scopeKey: key('a'), charIdx: 0, chatIdx: 0, messages: [] });
  tele.signalOutput({
    characterIndex: 0,
    chatIndex: 0,
    char: { chaId: 'c' },
    chat: { id: 'a', message: [{ chatId: 'x', data: 'reply' }] },
    messageIndex: 0,
  });
  await tick();
  assert.equal(calls.observer, 1);
  assert.equal(calls.char, undefined);
  const p = pills.get('x');
  assert.match(p.style, /white-space:normal/);
  await run(5000);
  assert.equal(p.text, '[JC]');
  await p.click();
  assert.notEqual(p.text, '[JC]');
  assert.equal(calls.idx, 2);
  tele.configure({ showResponseBadge: false });
  await tick();
  assert.equal(targets.size + timers.size + pills.size, 0);
  tele.configure({ showResponseBadge: true });
  await tick();
  assert.equal(pills.size, 1);
  await tele.dispose();
  assert.equal(targets.size + timers.size + pills.size, 0);
});

test('30 stable pills use one batch, no per-row reads, reflow or snapshots', async (t) => {
  const { tele, calls, pills, targets, state, fire, timers, run } = fixture(
    t,
    Array.from({ length: 30 }, (_, i) => badge('m' + i))
  );
  await tele.requestDomPermission();
  assert.equal(pills.size, 30);
  assert.equal(calls.char, 1);
  assert.equal(calls.chat, undefined);
  assert.ok(targets.has(state.list));
  for (const opts of targets.values()) assert.deepEqual(opts, { childList: true });
  for (const node of ['input', 'menu', 'scroll']) fire(node);
  assert.equal(timers.size, 0);
  for (let i = 0; i < 20; i++) fire(state.list);
  assert.equal(timers.size, 1);
  await run(250);
  assert.deepEqual([calls.batch, calls.char, calls.rect, calls.row, calls.text], [1, 1, 1, 30, 30]);
  assert.equal(calls.attr ?? calls.at, undefined);
  assert.equal(calls.observer, 1);
  state.idx = 1;
  state.room = 'empty';
  state.visible = false;
  await tele.reconcileDomBadges();
  assert.equal(calls.row, 30);
  assert.equal(pills.size, 0);
  assert.equal(timers.size, 0);
});

test('same-index replacement rebinds the list and resolves the new room', async (t) => {
  const { tele, api, state, pills, targets, fire, run, list, calls } = fixture(t, [
    badge('x'),
    badge('y', 'b', 45),
  ]);
  const { charIdx, chatIdx, scopeKey } = await resolveScopeIdentity(api);
  assert.deepEqual([charIdx, chatIdx, scopeKey], [0, 0, key('a')]);
  state.id = 'x';
  tele.observeOutbound({ charIdx, chatIdx, scopeKey, messages: [] });
  await tele.requestDomPermission();
  assert.equal(calls.char, 1);
  assert.match(pills.get('x').text, /80%/);
  const old = state.list;
  state.list = list();
  state.room = 'b';
  state.id = 'y';
  pills.clear();
  fire(old.getParent());
  await run(250);
  assert.ok(targets.has(state.list) && !targets.has(old));
  assert.match(pills.get('y').text, /45%/);
  assert.equal(calls.char, 2);
});

test('shared ID, same slot, changed room and debounced resize', async (t) => {
  const old = globalThis.window;
  let resize;
  globalThis.window = {
    addEventListener(k, fn) {
      if (k === 'resize') resize = fn;
    },
    removeEventListener(k) {
      if (k === 'resize') resize = null;
    },
  };
  t.after(() => {
    if (old === undefined) delete globalThis.window;
    else globalThis.window = old;
  });
  const { tele, state, pills, calls, run, timers } = fixture(t, [badge('x'), badge('x', 'b', 43)]);
  await tele.requestDomPermission();
  assert.match(pills.get('x').text, /80%/);
  state.room = 'b';
  await tele.reconcileDomBadges();
  assert.match(pills.get('x').text, /43%/);
  assert.equal(calls.rect, 1);
  state.width = 390;
  resize();
  resize();
  assert.equal(timers.size, 1);
  await run(250);
  assert.equal(calls.rect, 2);
  assert.equal(pills.get('x').text, '[JC]');
  await tele.dispose();
  assert.equal(resize, null);
});

test('delayed observer startup is shared and disposal disconnects it', async (t) => {
  const { tele, api, targets, calls } = fixture(t, [badge('x')]);
  const create = api.createMutationObserver;
  let resume;
  api.createMutationObserver = (cb) =>
    new Promise((resolve) => {
      resume = () => resolve(create(cb));
    });
  const ready = tele.requestDomPermission();
  await tick();
  const again = tele.reconcileDomBadges();
  const done = tele.dispose();
  resume();
  await Promise.all([ready, again, done]);
  assert.equal(calls.observer, 1);
  assert.equal(targets.size, 0);
  assert.equal(calls.idx, undefined);
});

test('broad compatibility observer never schedules itself on append, text or removal', async (t) => {
  const { tele, state, pills, timers } = fixture(t, [badge('x')], true);
  await tele.requestDomPermission();
  state.width = 390;
  await pills.get('x').click();
  state.idx = 1;
  state.room = 'other';
  await tele.reconcileDomBadges();
  assert.equal(pills.size, 0);
  assert.equal(timers.size, 0);
});

test('display is fallback-only and performs zero settings reads', async () => {
  let granted = false;
  let reads = 0;
  let unload;
  const handlers = new Set();
  const reply = 'A long enough reply to match one stored response.';
  const api = {
    pluginStorage: {
      getItem() {
        reads++;
      },
      setItem() {},
    },
    getLocalPluginStorage: () => ({
      getItem: () => [{ ...badge('x'), keys: extractDisplayKeys(reply) }],
      setItem() {},
    }),
    getRootDocument: () => ({ querySelector: () => null }),
    requestPluginPermission: (p) => p !== 'mainDom' || granted,
    addRisuScriptHandler(k, fn) {
      if (k === 'display') handlers.add(fn);
    },
    removeRisuScriptHandler(k, fn) {
      if (k === 'display') handlers.delete(fn);
    },
    onUnload(fn) {
      unload = fn;
    },
  };
  const ctrl = await initJevcachePlugin({ api, autoRequestDom: false, rebindDelayMs: 0 });
  assert.equal(handlers.size, 0);
  await ctrl.requestDomBadgePermission();
  assert.equal(handlers.size, 1);
  await ctrl.saveSettings({ showResponseBadge: false });
  reads = 0;
  assert.equal(await ctrl.handleDisplay(reply), reply);
  assert.equal(reads, 0);
  await ctrl.saveSettings({ showResponseBadge: true });
  reads = 0;
  assert.match(await ctrl.handleDisplay(reply), /\[JC\]/);
  granted = true;
  await ctrl.requestDomBadgePermission();
  assert.equal(handlers.size, 0);
  assert.equal(await ctrl.handleDisplay(reply), reply);
  assert.equal(reads, 0);
  await unload();
  const boot = await initJevcachePlugin({ api, rebindDelayMs: 0 });
  await tick();
  assert.equal(boot.getTelemetryStatus().domPermissionState, 'granted');
  assert.equal(handlers.size, 0);
  await unload();
});
