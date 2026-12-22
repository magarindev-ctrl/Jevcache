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
  button.click();
  const confirmBtn = find('초기화 실행');
  assert.ok(confirmBtn);
  await Promise.all([confirmBtn.click(), confirmBtn.click()]);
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
  await find('초기화 실행').click();
  assert.ok(find('초기화하지 못했습니다') && !find('기준점 초기화').disabled);
  local.removeItem = async () => {};
  await find('기준점 초기화').click();
  await find('초기화 실행').click();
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

test('v0.7.8-P1a: large Korean scope compacts under 4 MiB, preserves beforeLastTurn, and avoids baseline_turn_rerolled on reroll', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS, utf8ByteLength, hashText } = await import('../src/config.js');
  const hasPoolOrRefKey = (node) => {
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) return node.some(hasPoolOrRefKey);
    for (const k of Object.keys(node)) {
      if (k === '__jevStrPool' || k === '__jevStrRef') return true;
      if (hasPoolOrRefKey(node[k])) return true;
    }
    return false;
  };

  // ~430K mixed Korean/ASCII chars (~1.1 MiB UTF-8 per copy; 6 copies > 6 MiB uncompacted)
  const chunk = '캐시최적화테스트문단가나다라마바사아자차카타파하한글프롬프트예시문장ABC123\n';
  const bigKo = chunk.repeat(Math.ceil(430_000 / chunk.length)).slice(0, 430_000);
  const singleCopyBytes = utf8ByteLength(bigKo);
  assert.ok(singleCopyBytes > 1024 * 1024, `expected > 1 MiB per copy, got ${singleCopyBytes}`);

  // 1) Storage unit round-trip with 6 copies across current state + beforeLastTurn
  const data = new Map();
  const local = {
    async getItem(k) { return data.has(k) ? data.get(k) : null; },
    async setItem(k, v) { data.set(k, v); },
    async removeItem(k) { data.delete(k); },
  };
  const storage = createStorage({ getLocalPluginStorage: async () => local });
  const snap = {
    frozenPreChat: [{ role: 'system', content: bigKo }],
    frozenSentPrefix: [{ role: 'system', content: bigKo }],
    lastRawMessages: [{ role: 'system', content: bigKo }],
  };
  const inputState = {
    ledger: { turns: [{ id: 1 }] },
    ...snap,
    beforeLastTurn: {
      frozenPreChat: [{ role: 'system', content: bigKo }],
      frozenSentPrefix: [{ role: 'system', content: bigKo }],
      lastRawMessages: [{ role: 'system', content: bigKo }],
    },
  };
  const uncompactedBytes = utf8ByteLength(JSON.stringify({ ...inputState, scopeKey: 'big-ko', updatedAt: new Date().toISOString() }));
  assert.ok(uncompactedBytes > 6 * 1024 * 1024, `expected > 6 MiB uncompacted, got ${uncompactedBytes}`);

  const saved = await storage.saveScopeState('big-ko', inputState);
  assert.ok(saved);
  assert.ok(saved.beforeLastTurn != null, 'beforeLastTurn must be preserved after compaction');
  assert.equal(storage.getDiagnosticStatus().scopeSkipped, false);
  assert.equal(hasPoolOrRefKey(saved), false, 'saveScopeState must return uncompacted logical payload');

  const diskKey = `${STORAGE_KEYS.localScopePrefix}${hashText('big-ko')}`;
  const onDisk = data.get(diskKey);
  assert.ok(Array.isArray(onDisk.__jevStrPool) && onDisk.__jevStrPool.length === 1);
  const compactedBytes = utf8ByteLength(JSON.stringify(onDisk));
  assert.ok(compactedBytes < 4 * 1024 * 1024, `expected < 4 MiB compacted, got ${compactedBytes}`);
  t.diagnostic(`v0.7.8-P1a storage: uncompacted=${uncompactedBytes}B compacted=${compactedBytes}B ratio=${(compactedBytes / uncompactedBytes).toFixed(3)}`);

  const loaded = await storage.getScopeState('big-ko');
  assert.equal(hasPoolOrRefKey(loaded), false, 'getScopeState must expand all refs cleanly');
  assert.deepEqual(loaded, saved);

  // 2) End-to-end controller turn + reroll with large Korean prompt
  const e2eData = new Map();
  const chatMsgs = [
    { chatId: 'u1', role: 'user', data: '첫 질문' },
    { chatId: 'a1', role: 'char', data: '첫 답변' },
    { chatId: 'u2', role: 'user', data: '둘째 질문' },
  ];
  const e2eApi = {
    pluginStorage: {
      async getItem(k) { return e2eData.has(k) ? e2eData.get(k) : null; },
      async setItem(k, v) { e2eData.set(k, v); return true; },
      async removeItem(k) { e2eData.delete(k); },
    },
    getLocalPluginStorage: async () => ({
      async getItem(k) { return e2eData.has(k) ? e2eData.get(k) : null; },
      async setItem(k, v) { e2eData.set(k, v); },
      async removeItem(k) { e2eData.delete(k); },
    }),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'ch-ko', name: 'KoChar' }),
    getChatFromIndex: async () => ({ id: 'chat-ko', message: chatMsgs }),
  };
  const ctrl = createJevcacheController(e2eApi);
  t.after(() => ctrl.disposeTelemetry());
  await ctrl.saveApiKey('sk-or-v1-ko', 'openrouter');

  const t1Msgs = [
    { role: 'system', content: bigKo },
    { role: 'user', memo: 'u1', removable: true, content: '첫 질문' },
  ];
  await ctrl.handleBeforeRequest(t1Msgs, 'model');
  assert.equal(ctrl.getDiagnosticStatus().scopeSkipped, false);

  const t2Msgs = [
    { role: 'system', content: bigKo },
    { role: 'user', memo: 'u1', removable: true, content: '첫 질문' },
    { role: 'assistant', memo: 'a1', removable: true, content: '첫 답변' },
    { role: 'user', memo: 'u2', removable: true, content: '둘째 질문' },
  ];
  await ctrl.handleBeforeRequest(t2Msgs, 'model');
  assert.equal(ctrl.getDiagnosticStatus().scopeSkipped, false);

  // Measure compacted disk scope written on Turn 2
  const scopeEntry = [...e2eData.entries()].find(([k]) => k.startsWith(STORAGE_KEYS.localScopePrefix));
  assert.ok(scopeEntry, 'expected scope entry persisted on disk');
  const e2eDiskBytes = utf8ByteLength(JSON.stringify(scopeEntry[1]));
  assert.ok(Array.isArray(scopeEntry[1].__jevStrPool), 'expected __jevStrPool on disk for large Korean session');
  assert.ok(e2eDiskBytes < 4 * 1024 * 1024, `expected e2e disk < 4 MiB, got ${e2eDiskBytes}`);
  t.diagnostic(`v0.7.8-P1a e2e disk=${e2eDiskBytes}B poolLen=${scopeEntry[1].__jevStrPool.length}`);

  // Turn 3: reroll of u2 with edited user content (retaining memo 'u2')
  const logsBeforeT3 = (await ctrl.getLogs()).filter((e) => e.event.startsWith('request.')).length;
  const t3Msgs = [
    { role: 'system', content: bigKo },
    { role: 'user', memo: 'u1', removable: true, content: '첫 질문' },
    { role: 'assistant', memo: 'a1', removable: true, content: '첫 답변' },
    { role: 'user', memo: 'u2', removable: true, content: '둘째 질문 (리롤 수정)' },
  ];
  const t3Out = await ctrl.handleBeforeRequest(t3Msgs, 'model');
  const reqLogsAfterT3 = (await ctrl.getLogs()).filter((e) => e.event.startsWith('request.'));
  assert.equal(reqLogsAfterT3.length, logsBeforeT3 + 1, 'Turn 3 must emit exactly one new request log');
  const latestReq = reqLogsAfterT3[0];
  assert.ok(latestReq, 'expected latest request log entry');
  assert.equal(latestReq.details?.reason, 'reroll_fast_path', 'reroll must hit reroll_fast_path');
  assert.equal(latestReq.details?.prefixPreserved, true, 'reroll must preserve prefix');
  const lastUserMsg = [...t3Out].reverse().find((m) => m.role === 'user');
  assert.ok(
    lastUserMsg && String(lastUserMsg.content || '').includes('둘째 질문 (리롤 수정)'),
    'returned output last user message must contain edited reroll text'
  );
});

test('v0.7.8-P1b: quota-stripped beforeLastTurn restores from same-session memory fallback and clears on mutations', async () => {
  const { createStorage } = await import('../src/storage.js');
  const { MAX_SCOPES, STORAGE_KEYS, hashText } = await import('../src/config.js');
  const data = new Map();
  let quotaOnBeforeLastTurn = false;
  let alwaysQuota = false;
  let failIndexNonQuota = false;
  let pendingRead = null;
  const quotaErr = () => Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
  const local = {
    async getItem(k) {
      const val = data.has(k) ? data.get(k) : null;
      if (pendingRead && k === pendingRead.key) {
        const { gate, snapshot } = pendingRead;
        pendingRead = null;
        await gate.promise;
        return snapshot;
      }
      return val;
    },
    async setItem(k, v) {
      if (failIndexNonQuota && k === STORAGE_KEYS.localScopeIndex) {
        throw new Error('index_io_error');
      }
      if (k.startsWith(STORAGE_KEYS.localScopePrefix)) {
        if (alwaysQuota) throw quotaErr();
        if (quotaOnBeforeLastTurn && v.beforeLastTurn != null) throw quotaErr();
      }
      data.set(k, v);
    },
    async removeItem(k) { data.delete(k); },
  };
  const storage = createStorage({ getLocalPluginStorage: async () => local });
  const keyOf = (scope) => `${STORAGE_KEYS.localScopePrefix}${hashText(scope)}`;

  // 1) Strip on quota, return null, store null on disk, restore in getScopeState without aliasing
  quotaOnBeforeLastTurn = true;
  const saved = await storage.saveScopeState('q1', {
    ledger: { turns: [] },
    beforeLastTurn: { snap: 'orig', nested: { a: 1 } },
  });
  quotaOnBeforeLastTurn = false;
  assert.equal(saved.beforeLastTurn, null);
  assert.equal(data.get(keyOf('q1')).beforeLastTurn, null);

  const loaded1 = await storage.getScopeState('q1');
  assert.deepEqual(loaded1.beforeLastTurn, { snap: 'orig', nested: { a: 1 } });
  loaded1.beforeLastTurn.nested.a = 999;
  const loaded2 = await storage.getScopeState('q1');
  assert.equal(loaded2.beforeLastTurn.nested.a, 1, 'mutating returned object must not mutate cached fallback');
  assert.equal(data.get(keyOf('q1')).beforeLastTurn, null, 'getScopeState must not mutate stored disk object');

  // 2) Subsequent overwrite with null clears fallback
  await storage.saveScopeState('q1', { ledger: { turns: [] }, beforeLastTurn: null });
  assert.equal((await storage.getScopeState('q1')).beforeLastTurn, null);

  // 3) deleteScopeState clears fallback (even if stale disk record reappears with matching updatedAt)
  quotaOnBeforeLastTurn = true;
  await storage.saveScopeState('q2', { ledger: { turns: [] }, beforeLastTurn: { tag: 'q2' } });
  quotaOnBeforeLastTurn = false;
  const q2Disk = { ...data.get(keyOf('q2')) };
  await storage.deleteScopeState('q2');
  data.set(keyOf('q2'), q2Disk);
  assert.equal((await storage.getScopeState('q2')).beforeLastTurn, null);

  // 4) clearAllScopes clears fallback
  quotaOnBeforeLastTurn = true;
  await storage.saveScopeState('q3', { ledger: { turns: [] }, beforeLastTurn: { tag: 'q3' } });
  quotaOnBeforeLastTurn = false;
  const q3Disk = { ...data.get(keyOf('q3')) };
  await storage.clearAllScopes();
  data.set(keyOf('q3'), q3Disk);
  assert.equal((await storage.getScopeState('q3')).beforeLastTurn, null);

  // 5) quota skip clears fallback
  quotaOnBeforeLastTurn = true;
  await storage.saveScopeState('q4', { ledger: { turns: [] }, beforeLastTurn: { tag: 'q4' } });
  quotaOnBeforeLastTurn = false;
  const q4Disk = { ...data.get(keyOf('q4')) };
  alwaysQuota = true;
  const skipped = await storage.saveScopeState('q4', { ledger: { turns: [] }, beforeLastTurn: { tag: 'q4-new' } });
  alwaysQuota = false;
  assert.equal(skipped, null);
  data.set(keyOf('q4'), q4Disk);
  assert.equal((await storage.getScopeState('q4')).beforeLastTurn, null);

  // 6) LRU eviction clears fallback
  await storage.clearAllScopes();
  quotaOnBeforeLastTurn = true;
  await storage.saveScopeState('lru0', { ledger: { turns: [] }, beforeLastTurn: { tag: 'lru0' } });
  quotaOnBeforeLastTurn = false;
  const lru0Disk = { ...data.get(keyOf('lru0')) };
  for (let i = 1; i <= MAX_SCOPES; i += 1) {
    await storage.saveScopeState(`lru${i}`, { ledger: { turns: [] } });
  }
  assert.equal(await storage.getScopeState('lru0'), null);
  data.set(keyOf('lru0'), lru0Disk);
  assert.equal((await storage.getScopeState('lru0')).beforeLastTurn, null);

  // 7) Concurrent stale read must NOT delete a newer stripped save's memBeforeLastTurn entry
  quotaOnBeforeLastTurn = true;
  await storage.saveScopeState('race', { ledger: { turns: [] }, beforeLastTurn: { tag: 'old' } });
  quotaOnBeforeLastTurn = false;
  const gate = deferred();
  pendingRead = { key: keyOf('race'), gate, snapshot: { ...data.get(keyOf('race')) } };
  const staleReadPromise = storage.getScopeState('race');
  await flush();
  quotaOnBeforeLastTurn = true;
  await storage.saveScopeState('race', { ledger: { turns: [] }, beforeLastTurn: { tag: 'new' } });
  quotaOnBeforeLastTurn = false;
  gate.resolve();
  const staleRead = await staleReadPromise;
  assert.equal(staleRead.beforeLastTurn, null, 'stale read must not attach mismatched newer snapshot');
  assert.deepEqual(
    (await storage.getScopeState('race')).beforeLastTurn,
    { tag: 'new' },
    'stale read must not delete newer memBeforeLastTurn entry'
  );

  // 8) Non-quota localScopeIndex failure after stripped scope write still rejects and keeps matching fallback
  quotaOnBeforeLastTurn = true;
  failIndexNonQuota = true;
  await assert.rejects(
    () => storage.saveScopeState('idx-err', { ledger: { turns: [] }, beforeLastTurn: { tag: 'idx-err' } }),
    /index_io_error/
  );
  quotaOnBeforeLastTurn = false;
  failIndexNonQuota = false;
  assert.deepEqual(
    (await storage.getScopeState('idx-err')).beforeLastTurn,
    { tag: 'idx-err' },
    'fallback must stay paired with newly written disk scope on non-quota index failure'
  );
});

test('v0.7.8-P1c: backward compatibility for legacy scopes, corrupted refs fail-safe, and user __jevStrRef collision skips compaction', async () => {
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS, hashText } = await import('../src/config.js');
  const data = new Map();
  const local = {
    async getItem(k) { return data.has(k) ? data.get(k) : null; },
    async setItem(k, v) { data.set(k, v); },
    async removeItem(k) { data.delete(k); },
  };
  const storage = createStorage({ getLocalPluginStorage: async () => local });
  const keyOf = (scope) => `${STORAGE_KEYS.localScopePrefix}${hashText(scope)}`;

  // 1) Legacy uncompacted scope loads cleanly
  const legacy = { scopeKey: 'legacy', updatedAt: '2026-01-01T00:00:00.000Z', ledger: { turns: [1] }, text: 'hello' };
  data.set(keyOf('legacy'), legacy);
  assert.deepEqual(await storage.getScopeState('legacy'), legacy);

  // 2) Corrupted __jevStrRef / __jevStrPool return null safely
  const poolStr = 'x'.repeat(300);
  data.set(keyOf('oob'), { scopeKey: 'oob', updatedAt: '2026-01-01T00:00:00.000Z', __jevStrPool: [poolStr], bad: { __jevStrRef: 5 } });
  assert.equal(await storage.getScopeState('oob'), null);

  data.set(keyOf('nonint'), { scopeKey: 'nonint', updatedAt: '2026-01-01T00:00:00.000Z', __jevStrPool: [poolStr], bad: { __jevStrRef: '0' } });
  assert.equal(await storage.getScopeState('nonint'), null);

  data.set(keyOf('badpool'), { scopeKey: 'badpool', updatedAt: '2026-01-01T00:00:00.000Z', __jevStrPool: 'not-an-array' });
  assert.equal(await storage.getScopeState('badpool'), null);

  // 3) User data containing { __jevStrRef: 0 } skips compaction and round-trips untouched
  const longText = '가'.repeat(300);
  const saved = await storage.saveScopeState('collision', {
    ledger: { turns: [] },
    a: longText,
    b: longText,
    userObj: { __jevStrRef: 0 },
  });
  const onDisk = data.get(keyOf('collision'));
  assert.equal(Object.prototype.hasOwnProperty.call(onDisk, '__jevStrPool'), false, 'must skip compaction on key collision');
  assert.deepEqual(onDisk.userObj, { __jevStrRef: 0 });
  const loaded = await storage.getScopeState('collision');
  assert.deepEqual(loaded, saved);
  assert.deepEqual(loaded.userObj, { __jevStrRef: 0 });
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

test('v0.7.8-UI: reset confirmation popup blocks accidental clicks for current and all-chat baseline resets', async (t) => {
  const data = new Map();
  const local = {
    async getItem(k) { return data.has(k) ? data.get(k) : null; },
    async setItem(k, v) { data.set(k, v); },
    async removeItem(k) { data.delete(k); },
  };
  const api = {
    getLocalPluginStorage: async () => local,
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'c1', name: 'Char' }),
    getChatFromIndex: async () => ({ id: 'room1', message: [{ chatId: 'u1', role: 'user', data: 'hi' }] }),
  };
  const { ctrl, body, find } = panel(t, api);
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const countModals = () => walk(body).filter((n) => n.className === 'jc-modal-backdrop').length;

  await ctrl.saveApiKey('sk-or-v1-ui');
  await ctrl.handleBeforeRequest([{ role: 'user', memo: 'u1', content: 'hi' }], 'model');
  assert.ok(await ctrl.getCurrentScopeSummary());

  await ctrl.openPanel();
  // 1) Current reset modal opens without executing reset; cancel closes it safely
  find('기준점 초기화').click();
  assert.equal(countModals(), 1);
  assert.ok(find('기준점 초기화 확인'));
  assert.ok(await ctrl.getCurrentScopeSummary(), 'opening modal must not wipe current scope');
  assert.equal((await ctrl.getStats()).manualRebaseCount, 0);

  find('취소').click();
  assert.equal(countModals(), 0);
  assert.ok(await ctrl.getCurrentScopeSummary());
  assert.equal((await ctrl.getStats()).manualRebaseCount, 0);

  // 2) Duplicate clicks while modal is open do not stack modals; backdrop click closes without reset
  find('기준점 초기화').click();
  find('기준점 초기화').click();
  assert.equal(countModals(), 1);
  const backdrop = walk(body).find((n) => n.className === 'jc-modal-backdrop');
  backdrop.click({ target: backdrop });
  assert.equal(countModals(), 0);
  assert.ok(await ctrl.getCurrentScopeSummary());

  // 3) Confirming resets current scope once and closes modal
  find('기준점 초기화').click();
  await find('초기화 실행').click();
  assert.equal(countModals(), 0);
  assert.equal(await ctrl.getCurrentScopeSummary(), null);
  assert.equal((await ctrl.getStats()).manualRebaseCount, 1);

  // 4) All-chat reset modal protects clearAllScopes(); cancel preserves scopes; confirm clears all
  await ctrl.handleBeforeRequest([{ role: 'user', memo: 'u1', content: 'hi again' }], 'model');
  assert.ok(await ctrl.getCurrentScopeSummary());
  const allResetBtn = walk(body).find((n) => n.tag === 'button' && n.textContent === '전체 채팅 기준점 초기화');
  assert.ok(allResetBtn);
  allResetBtn.click();
  assert.equal(countModals(), 1);
  assert.ok(find('전체 채팅 기준점 초기화 확인'));
  assert.ok(await ctrl.getCurrentScopeSummary(), 'opening all-reset modal must not clear scopes');

  find('취소').click();
  assert.equal(countModals(), 0);
  assert.ok(await ctrl.getCurrentScopeSummary());

  walk(body).find((n) => n.tag === 'button' && n.textContent === '전체 채팅 기준점 초기화').click();
  await find('전체 초기화').click();
  assert.equal(countModals(), 0);
  assert.equal(await ctrl.getCurrentScopeSummary(), null);

  // 5) Closing panel while modal is open cleans up modal backdrop
  find('기준점 초기화').click();
  assert.equal(countModals(), 1);
  await ctrl.closePanel();
  assert.equal(countModals(), 0);
});

test('v0.7.9-UI: historyCutoffMinKeepMessages setting input, disable toggle, 300K preserve, and default reset', async (t) => {
  const data = new Map();
  const api = {
    pluginStorage: {
      async getItem(k) { return data.has(k) ? data.get(k) : null; },
      async setItem(k, v) { data.set(k, v); return true; },
    },
  };
  const { ctrl, body, find } = panel(t, api);
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const findMinKeepInput = () => {
    const field = walk(body).find(
      (n) => n.className === 'jc-field' && n.children?.some((c) => c.textContent?.includes('대화 정리 후 최소 유지 과거 메시지 수'))
    );
    return field?.children?.find((c) => c.tag === 'input' && c.type === 'number') || null;
  };
  const findHistoryCheck = () => {
    const lbl = walk(body).find(
      (n) => n.className === 'jc-check' && n.children?.some((c) => c.textContent?.includes('최근 대화 약 20%'))
    );
    return lbl?.children?.find((c) => c.tag === 'input' && c.type === 'checkbox') || null;
  };
  const clickSave = () =>
    walk(body).find((n) => n.tag === 'button' && n.textContent === '설정 저장').click();

  await ctrl.openPanel();
  // 1) Renders default 8 with min=6/max=100, clamps out-of-range low value 2 -> 6, and persists custom value 16
  let inp = findMinKeepInput();
  assert.ok(inp, 'historyCutoffMinKeepMessages input must render');
  assert.equal(inp.value, '8');
  assert.equal(Number(inp.min), 6);
  assert.equal(Number(inp.max), 100);
  assert.equal(inp.disabled, false);

  inp.input({ target: { value: '2' } });
  await clickSave();
  assert.equal((await ctrl.getSettings()).historyCutoffMinKeepMessages, 6);
  assert.equal(findMinKeepInput().value, '6');

  findMinKeepInput().input({ target: { value: '16' } });
  await clickSave();
  assert.equal((await ctrl.getSettings()).historyCutoffMinKeepMessages, 16);
  assert.equal(findMinKeepInput().value, '16');

  // 2) Saving while historyCutoffEnabled is unchecked persists disabled state and custom numeric value across reopen
  const histCheck = findHistoryCheck();
  assert.ok(histCheck);
  histCheck.change({ target: { checked: false } });
  assert.equal(findMinKeepInput().disabled, true);
  await clickSave();
  await ctrl.closePanel();
  await ctrl.openPanel();
  assert.equal((await ctrl.getSettings()).historyCutoffEnabled, false);
  assert.equal((await ctrl.getSettings()).historyCutoffMinKeepMessages, 16);
  assert.equal(findMinKeepInput().disabled, true);
  assert.equal(findMinKeepInput().value, '16');
  findHistoryCheck().change({ target: { checked: true } });
  await clickSave();
  assert.equal((await ctrl.getSettings()).historyCutoffEnabled, true);
  assert.equal(findMinKeepInput().disabled, false);

  // 3) 300K preset preserves historyCutoffMinKeepMessages (16)
  await find('추천 설정 초기화 (300K/60K)').click();
  assert.equal((await ctrl.getSettings()).historyCutoffMinKeepMessages, 16);
  assert.equal(findMinKeepInput().value, '16');

  // 4) Clearing input and saving falls back to default 8
  findMinKeepInput().input({ target: { value: '' } });
  await clickSave();
  assert.equal((await ctrl.getSettings()).historyCutoffMinKeepMessages, 8);
  assert.equal(findMinKeepInput().value, '8');

  // 5) Save custom 24 then default reset restores 8
  findMinKeepInput().input({ target: { value: '24' } });
  await clickSave();
  assert.equal((await ctrl.getSettings()).historyCutoffMinKeepMessages, 24);
  await find('기본값 복원').click();
  assert.equal((await ctrl.getSettings()).historyCutoffMinKeepMessages, 8);
  assert.equal(findMinKeepInput().value, '8');
});
