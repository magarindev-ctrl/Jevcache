import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { createJevcacheController, initJevcachePlugin } from '../src/main.js';
import { resolveChatScope, resolveScopeIdentity } from '../src/scope.js';

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function panel(t, api = {}, options = {}) {
  function node(tag) {
    return {
      tag,
      children: [],
      textContent: '',
      appendChild(child) {
        this.children.push(child);
      },
      replaceChildren(child) {
        this.children = [child];
      },
      addEventListener(type, handler) {
        this[type] = handler;
      },
      setAttribute(key, value) {
        this[key] = value;
      },
    };
  }
  const body = node('body');
  globalThis.document = {
    body,
    head: node('head'),
    createElement: node,
    createDocumentFragment: node,
    getElementById: () => null,
    createTextNode: (textContent) => ({ ...node('text'), textContent }),
  };
  t.after(() => {
    delete globalThis.document;
  });
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const find = (text) => walk(body).find((n) => n.textContent.includes(text));
  const ctrl = api && createJevcacheController(api, options);
  if (ctrl) t.after(() => ctrl.disposeTelemetry());
  return { ctrl, body, find };
}

test('first open always has a close button, failed reads can be retried', async (t) => {
  let atShow;
  let fail = true;
  const api = {
    showContainer() {
      atShow = [find('불러오는 중…'), find('닫기')];
    },
    getLocalPluginStorage: async () => ({
      getItem: async (key) => {
        if (fail && key.endsWith('custom-api-key')) throw new Error('storage');
        return null;
      },
      setItem: async () => {},
    }),
  };
  const { ctrl, find } = panel(t, api);
  const opening = ctrl.openPanel();
  assert.ok(atShow.every(Boolean));
  await opening;
  assert.ok(find('불러오지 못했습니다') && find('닫기'));
  assert.ok(!find('설정 저장'));
  fail = false;
  await find('다시 시도').click();
  assert.ok(find('설정 저장'));
});

test('timeout, late read and DOM exceptions leave a usable exit', async (t) => {
  let hidden = 0;
  const { ctrl, find, body } = panel(t, { hideContainer() { hidden++; } }, { uiLoadTimeoutMs: 10 });
  const slow = deferred();
  ctrl.getLogs = () => slow.promise;
  await ctrl.openPanel();
  assert.ok(find('시간이 초과') && find('닫기'));
  ctrl.getLogs = async () => [];
  await find('다시 시도').click();
  slow.resolve([{}]);
  await flush();
  assert.ok(find('진단 로그 (0)'));
  document.createDocumentFragment = () => {
    throw new Error('build');
  };
  await find('설정').click();
  assert.ok(find('다시 시도') && find('닫기'));
  body.replaceChildren = () => {
    throw new Error('mount');
  };
  await find('다시 시도').click();
  assert.equal(hidden, 1);
});

test('new open wins and close cancels an outstanding load', async (t) => {
  let hidden = 0;
  const { ctrl, find, body } = panel(t, { hideContainer() { hidden++; } });
  const a = deferred();
  ctrl.getLogs = () => a.promise;
  const first = ctrl.openPanel();
  await flush();
  ctrl.getLogs = async () => [];
  await ctrl.openPanel();
  a.resolve([{}]);
  await first;
  assert.ok(find('진단 로그 (0)'));
  const b = deferred();
  ctrl.getLogs = () => b.promise;
  const last = ctrl.openPanel();
  await flush();
  const loading = body.children[0];
  await find('닫기').click();
  b.resolve([]);
  await last;
  assert.equal(hidden, 1);
  assert.equal(body.children[0], loading);
});

test('scope identity skips history and lore, reset is single and all tabs survive', async (t) => {
  let reads = 0;
  const api = {
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacter: async () => ({ chaId: 'c', chats: [{ _placeholder: true }] }),
    getChatFromIndex: async () => ({
      id: 'room',
      get message() {
        reads++;
        return [];
      },
    }),
    getCurrentLorebookEntries: async () => {
      reads++;
      return [];
    },
  };
  const full = await resolveChatScope(api, [], {});
  assert.equal(full.scopeKey, 'char:c:chat:room');
  assert.equal((await resolveScopeIdentity(api)).scopeKey, full.scopeKey);
  reads = 0;
  const { ctrl, find } = panel(t, api);
  await ctrl.openPanel();
  const button = find('기준점 초기화');
  await Promise.all([button.click(), button.click()]);
  assert.equal((await ctrl.getStats()).manualRebaseCount, 1);
  assert.ok(find(full.scopeKey) && find('기준점이 아직 없습니다'));
  await find('통계 (').click();
  assert.ok(find('통계 초기화'));
  ctrl.getLogs = async () => [null, { event: 'legacy' }];
  await find('진단 로그 (').click();
  assert.ok(find('[INFO] legacy'));
  await find('설정').click();
  assert.ok(find('닫기') && find('기준점이 아직 없습니다'));
  assert.equal(reads, 0);
});

test('reset distinguishes deletion errors from diagnostics failures', async (t) => {
  const local = {
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {
      throw new Error('delete');
    },
  };
  const api = {
    getLocalPluginStorage: async () => local,
    pluginStorage: {
      getItem: async () => null,
      setItem: async () => {
        throw new Error('write');
      },
    },
  };
  const { ctrl, find } = panel(t, api);
  await ctrl.openPanel();
  await find('기준점 초기화').click();
  assert.ok(find('초기화하지 못했습니다') && !find('기준점 초기화').disabled);
  local.removeItem = async () => {};
  await find('기준점 초기화').click();
  assert.ok(find('초기화했습니다'));
});

test('reopen during deletion waits for the reset of this room', async (t) => {
  const gate = deferred();
  const data = new Map();
  const local = {
    getItem: async (key) => data.get(key),
    setItem: async (key, value) => data.set(key, value),
    removeItem: async (key) => {
      await gate.promise;
      data.delete(key);
    },
  };
  const { ctrl, find } = panel(t, { getLocalPluginStorage: async () => local });
  await ctrl.saveApiKey('test');
  await ctrl.handleBeforeRequest([{ role: 'user', content: 'hello' }], 'model');
  assert.ok(await ctrl.getCurrentScopeSummary());
  const reset = ctrl.manualResetCurrentScope();
  await flush();
  const reopen = ctrl.openPanel();
  await flush();
  gate.resolve();
  await Promise.all([reset, reopen]);
  assert.ok(find('기준점이 아직 없습니다'));
});

test('unload hides and unregisters all parts before waiting for cleanup', async (t) => {
  const callbacks = [];
  const removed = [];
  const slow = deferred();
  const cleanup = deferred();
  let unload;
  let shown = 0;
  let hidden = 0;
  const api = {
    registerSetting(name, cb, icon, type, id) {
      callbacks.push(cb);
      return { id };
    },
    registerButton({ id }, cb) {
      callbacks.push(cb);
      return id;
    },
    onUnload(cb) {
      unload = cb;
    },
    showContainer() {
      shown++;
    },
    hideContainer() {
      hidden++;
    },
    unregisterUIPart(id) {
      removed.push(id);
      return cleanup.promise;
    },
    removeRisuReplacer: () => cleanup.promise,
  };
  const { body } = panel(t, null);
  const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0 });
  ctrl.getStats = () => slow.promise;
  const opening = callbacks[1]();
  await flush();
  const loading = body.children[0];
  const done = unload();
  await flush();
  assert.equal(hidden, 1);
  assert.deepEqual(removed, ['jevcache:settings', 'jevcache-open-chat', 'jevcache-reset-chat']);
  cleanup.resolve();
  slow.resolve({});
  await Promise.all([opening, done]);
  let resets = 0;
  ctrl.manualResetCurrentScope = () => {
    resets++;
  };
  for (const cb of callbacks) await cb();
  await ctrl.openPanel();
  assert.equal(resets, 0);
  assert.equal(shown, 1);
  assert.equal(body.children[0], loading);
});

test('reset waits for an in-flight turn before deleting its baseline', async () => {
  const budget = deferred();
  const ctrl = createJevcacheController(
    { getDatabase: () => budget.promise },
    { budgetTimeoutMs: 5000 }
  );
  await ctrl.saveApiKey('test');
  const turn = ctrl.handleBeforeRequest([{ role: 'user', content: 'hello' }], 'model');
  await flush();
  const reset = ctrl.manualResetCurrentScope();
  await flush();
  budget.resolve({});
  await Promise.all([turn, reset]);
  assert.ok((await ctrl.getLogs()).some((e) => e.event === 'request.baseline_created'));
  assert.equal(await ctrl.getCurrentScopeSummary(), null);
  await ctrl.disposeTelemetry();
});
