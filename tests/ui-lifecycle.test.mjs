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
      classList: {
        add() {},
        remove() {},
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

test('v0.7.0-M8: storage quota recovery strips beforeLastTurn, evicts oldest other scope without deadlock, skips on final failure, and main keeps result.messages', async () => {
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS } = await import('../src/config.js');
  const data = new Map();
  let failMode = 'none';
  let quotaOnceBeforeLastTurn = false;
  let quotaUntilEvict = 0;
  let removedKeys = [];
  const quotaErr = () => Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });

  const local = {
    async getItem(k) { return data.has(k) ? data.get(k) : null; },
    async setItem(k, v) {
      if (k.startsWith(STORAGE_KEYS.localScopePrefix)) {
        if (failMode === 'non_quota') throw new Error('disk_io_error');
        if (failMode === 'always_quota') throw quotaErr();
        if (quotaOnceBeforeLastTurn && v.beforeLastTurn != null) throw quotaErr();
        if (quotaUntilEvict > 0 && removedKeys.length < quotaUntilEvict) throw quotaErr();
      }
      data.set(k, v);
    },
    async removeItem(k) {
      removedKeys.push(k);
      data.delete(k);
    },
  };
  const storage = createStorage({ getLocalPluginStorage: async () => local });

  await storage.saveScopeState('old', { ledger: { turns: [] }, marker: 'old' });
  await new Promise((r) => setTimeout(r, 5));
  await storage.saveScopeState('mid', { ledger: { turns: [] }, marker: 'mid' });

  // 1) Quota error strips beforeLastTurn and retries without evicting other scopes.
  removedKeys = [];
  quotaOnceBeforeLastTurn = true;
  const stripped = await storage.saveScopeState('cur', { ledger: { turns: [] }, beforeLastTurn: { x: 1 } });
  quotaOnceBeforeLastTurn = false;
  assert.equal(stripped.beforeLastTurn, null);
  assert.equal(removedKeys.length, 0);
  assert.equal(storage.getDiagnosticStatus().scopeSkipped, false);

  // 2) Persistent quota error evicts oldest other scope via removeLocalKey (no deadlock).
  removedKeys = [];
  quotaUntilEvict = 1;
  const evictedOk = await storage.saveScopeState('cur2', { ledger: { turns: [] }, beforeLastTurn: { x: 1 } });
  quotaUntilEvict = 0;
  assert.ok(evictedOk);
  assert.equal(removedKeys.length, 1);
  assert.equal(await storage.getScopeState('old'), null);
  assert.ok(await storage.getScopeState('mid'));

  // 3) Final quota failure removes stale current key, updates index, sets scopeSkipped=true.
  failMode = 'always_quota';
  const skipped = await storage.saveScopeState('cur2', { ledger: { turns: [] }, marker: 'new' });
  assert.equal(skipped, null);
  assert.equal(storage.getDiagnosticStatus().scopeSkipped, true);
  assert.equal(await storage.getScopeState('cur2'), null);

  // 4) Non-quota error throws and does NOT evict an existing other scope ('survivor').
  failMode = 'none';
  await storage.saveScopeState('survivor', { ledger: { turns: [] }, marker: 'survivor' });
  failMode = 'non_quota';
  removedKeys = [];
  await assert.rejects(() => storage.saveScopeState('cur3', { ledger: { turns: [] } }), /disk_io_error/);
  assert.equal(removedKeys.length, 0);
  assert.ok(await storage.getScopeState('survivor'));

  // 5) main.js preserves transformed result.messages when saveScopeState throws.
  const mainLocal = {
    async getItem(k) { return k.endsWith('api-key') ? 'sk-or-v1-test' : null; },
    async setItem(k) {
      if (k.startsWith(STORAGE_KEYS.localScopePrefix)) throw new Error('disk_io_error');
    },
    async removeItem() {},
  };
  const ctrl = createJevcacheController({ getLocalPluginStorage: async () => mainLocal });
  const input = [{ role: 'user', content: 'first' }, { role: 'system', content: 'late-sys' }];
  const out = await ctrl.handleBeforeRequest(input, 'model');
  const mainLogs = await ctrl.getLogs();
  assert.ok(mainLogs.some((e) => e.event === 'scope.save_failed'), 'saveScopeState error must be logged as scope.save_failed');
  assert.ok(!mainLogs.some((e) => e.event === 'request.unhandled_fail_open'), 'must not fall into unhandled_fail_open');
  assert.ok(mainLogs.some((e) => e.event === 'request.baseline_created'), 'baseline_created must complete normally');
  assert.ok(Array.isArray(out) && out.length === 2);
  assert.notEqual(out, input, 'must return result.messages rather than falling back to raw input reference');
  await ctrl.disposeTelemetry();
});

test('v0.7.0-M10: manualResetCurrentScope re-binds post hooks idempotently after failed boot bind', async (t) => {
  let permitReplacer = false;
  const counts = { beforeRequest: 0, afterRequest: 0, chatOutput: 0, scriptOutput: 0 };
  const api = {
    async requestPluginPermission(perm) {
      return perm === 'replacer' ? permitReplacer : false;
    },
    async addRisuReplacer(name) {
      counts[name] += 1;
      return true;
    },
    async removeRisuReplacer() {
      return true;
    },
    async addRisuChatListener(name) {
      if (name === 'output') counts.chatOutput += 1;
      return true;
    },
    async addRisuScriptHandler(name) {
      if (name === 'output') counts.scriptOutput += 1;
      return true;
    },
  };
  const ctrl = await initJevcachePlugin({ api, rebindDelayMs: 0, secondaryRebindDelayMs: 0 });
  t.after(() => ctrl.disposeTelemetry());
  assert.equal(counts.beforeRequest, 0);
  assert.equal(counts.afterRequest, 0);
  assert.equal(counts.chatOutput, 0);
  assert.equal(counts.scriptOutput, 1);

  permitReplacer = true;
  await ctrl.manualResetCurrentScope();
  assert.equal(counts.beforeRequest, 1);
  assert.equal(counts.afterRequest, 1);
  assert.equal(counts.chatOutput, 1);
  assert.equal(counts.scriptOutput, 1);

  // Second reset is idempotent (no duplicate post hooks).
  await ctrl.manualResetCurrentScope();
  assert.equal(counts.beforeRequest, 1);
  assert.equal(counts.afterRequest, 1);
  assert.equal(counts.chatOutput, 1);
  assert.equal(counts.scriptOutput, 1);
});

test('v0.7.0-M11 & L2: thrown saveSettings preserves opt-out and guards telemetry; UI handles partial save, reset failure, and empty numeric inputs', async (t) => {
  let failSettings = 'throw';
  let domPerms = 0;
  const api = {
    pluginStorage: {
      async getItem() { return null; },
      async setItem() {
        if (failSettings === 'throw') throw new Error('plugin_write_throw');
        if (failSettings === 'false') return false;
        return true;
      },
    },
    getRootDocument: async () => ({}),
    requestPluginPermission: async (perm) => {
      if (perm === 'dom') domPerms += 1;
      return true;
    },
  };
  const { ctrl, body, find } = panel(t, api, { autoRequestDom: false });
  const saved = await ctrl.saveSettings({
    debugLogging: false,
    serverCacheTelemetry: false,
    showResponseBadge: true,
  });
  assert.equal(saved.debugLogging, false);
  assert.equal(ctrl.getDiagnosticStatus().lastSettingsWriteFailed, true);
  assert.equal(ctrl.getDiagnosticStatus().pluginWriteFailureCount, 1);
  assert.equal(ctrl.getTelemetryStatus().enabled, true, 'telemetry.configure must be skipped on failed saveSettings');
  assert.equal(domPerms, 0, 'requestDomBadgePermission must be skipped on failed saveSettings');
  failSettings = 'none';
  await ctrl.manualResetCurrentScope();
  assert.deepEqual(await ctrl.getLogs(), [], 'in-memory debugLogging=false opt-out must survive thrown saveSettings');

  // UI: partial success on custom key save keeps custom URL & model drafts.
  failSettings = 'false';
  await ctrl.openPanel();
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const select = walk(body).find((n) => n.tag === 'select');
  select.change({ target: { value: 'custom' } });
  const urlInput = walk(body).find((n) => n.placeholder?.includes('localhost:11434'));
  const modelInput = walk(body).find((n) => n.placeholder?.includes('clef-flash'));
  urlInput.input({ target: { value: 'http://localhost:11434/v1/systemone' } });
  modelInput.input({ target: { value: 'clef-flash' } });
  await find('연결·키 저장').click();
  assert.ok(find('API 키는 저장했으나 설정 저장에 실패했습니다'));
  const urlAfter = walk(body).find((n) => n.placeholder?.includes('localhost:11434'));
  const modelAfter = walk(body).find((n) => n.placeholder?.includes('clef-flash'));
  assert.equal(urlAfter.value, 'http://localhost:11434/v1/systemone');
  assert.equal(modelAfter.value, 'clef-flash');

  // UI: 기본값 복원 checks lastSettingsWriteFailed.
  await find('기본값 복원').click();
  assert.ok(find('기본값 복원 설정 저장에 실패했습니다'));

  // L2: clearing numeric inputs sets undefined instead of 0 (falls back to defaults on save).
  failSettings = 'none';
  const numInputs = walk(body).filter((n) => n.type === 'number');
  assert.ok(numInputs.length >= 10);
  for (const inp of numInputs) inp.input({ target: { value: '' } });
  const saveBtn = walk(body).find((n) => n.tag === 'button' && n.textContent === '설정 저장');
  await saveBtn.click();
  const afterSave = await ctrl.getSettings();
  const { DEFAULT_SETTINGS } = await import('../src/config.js');
  assert.equal(afterSave.maxChangeRatio, DEFAULT_SETTINGS.maxChangeRatio);
  assert.equal(afterSave.maxDeltaTokens, DEFAULT_SETTINGS.maxDeltaTokens);
  assert.equal(afterSave.maxFrozenTurns, DEFAULT_SETTINGS.maxFrozenTurns);
  assert.equal(afterSave.implicitTtlSeconds, DEFAULT_SETTINGS.implicitTtlSeconds);
  assert.equal(afterSave.timeoutMs, DEFAULT_SETTINGS.timeoutMs);
  assert.equal(afterSave.actionConfidenceThreshold, DEFAULT_SETTINGS.actionConfidenceThreshold);
  assert.equal(afterSave.boundaryConfidenceThreshold, DEFAULT_SETTINGS.boundaryConfidenceThreshold);
  assert.equal(afterSave.contradictionWarningThreshold, DEFAULT_SETTINGS.contradictionWarningThreshold);
  assert.equal(afterSave.lorebookPoolMinTokens, DEFAULT_SETTINGS.lorebookPoolMinTokens);
  assert.equal(afterSave.maxLorebookPoolTokens, DEFAULT_SETTINGS.maxLorebookPoolTokens);
  assert.equal(afterSave.maxLorebookPoolEntries, DEFAULT_SETTINGS.maxLorebookPoolEntries);
});

test('v0.7.0-M8: non-quota failure at MAX_SCOPES preserves oldest scope and index without eviction', async () => {
  const { createStorage } = await import('../src/storage.js');
  const { MAX_SCOPES, STORAGE_KEYS } = await import('../src/config.js');
  const data = new Map();
  let failNewScope = false;
  const removed = [];
  const local = {
    async getItem(k) { return data.has(k) ? data.get(k) : null; },
    async setItem(k, v) {
      if (failNewScope && k.startsWith(STORAGE_KEYS.localScopePrefix)) {
        throw new Error('disk_io_error');
      }
      data.set(k, v);
    },
    async removeItem(k) {
      removed.push(k);
      data.delete(k);
    },
  };
  const storage = createStorage({ getLocalPluginStorage: async () => local });
  for (let i = 0; i < MAX_SCOPES; i += 1) {
    await storage.saveScopeState(`chat${i}`, { ledger: { turns: [] }, marker: `chat${i}` });
  }
  assert.ok(await storage.getScopeState('chat0'));

  failNewScope = true;
  await assert.rejects(
    () => storage.saveScopeState('chat_overflow', { ledger: { turns: [] }, marker: 'overflow' }),
    /disk_io_error/
  );
  assert.equal(removed.length, 0, 'non-quota write failure at MAX_SCOPES must not evict existing scopes');
  assert.ok(await storage.getScopeState('chat0'), 'oldest scope chat0 must survive failed write');
  const idx = data.get(STORAGE_KEYS.localScopeIndex);
  assert.equal(Object.keys(idx.scopes).length, MAX_SCOPES);
  assert.ok(Object.prototype.hasOwnProperty.call(idx.scopes, 'chat0'));
  assert.ok(!Object.prototype.hasOwnProperty.call(idx.scopes, 'chat_overflow'));
});

test('v0.7.0-M11: failed 설정 저장 and 추천 설정 초기화 preserve custom URL/model drafts across re-renders', async (t) => {
  let failSettings = false;
  const api = {
    pluginStorage: {
      async getItem() { return null; },
      async setItem() { return !failSettings; },
    },
  };
  const { ctrl, body, find } = panel(t, api);
  const walk = (n) => [n, ...n.children.flatMap(walk)];

  await ctrl.openPanel();
  const select = walk(body).find((n) => n.tag === 'select');
  select.change({ target: { value: 'custom' } });
  const customUrl = 'http://localhost:11434/v1/systemone';
  const customModel = 'clef-flash';
  walk(body).find((n) => n.placeholder?.includes('localhost:11434')).input({ target: { value: customUrl } });
  walk(body).find((n) => n.placeholder?.includes('clef-flash')).input({ target: { value: customModel } });

  failSettings = true;
  await walk(body).find((n) => n.tag === 'button' && n.textContent === '설정 저장').click();
  assert.ok(find('설정 저장에 실패했습니다'));
  assert.equal(walk(body).find((n) => n.placeholder?.includes('localhost:11434')).value, customUrl);
  assert.equal(walk(body).find((n) => n.placeholder?.includes('clef-flash')).value, customModel);

  await walk(body).find((n) => n.tag === 'button' && n.textContent === '추천 설정 초기화 (300K/60K)').click();
  assert.ok(find('추천 설정 저장에 실패했습니다'));
  assert.equal(walk(body).find((n) => n.placeholder?.includes('localhost:11434')).value, customUrl);
  assert.equal(walk(body).find((n) => n.placeholder?.includes('clef-flash')).value, customModel);
});
