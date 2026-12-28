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
  const { STORAGE_KEYS, hashText } = await import('../src/config.js');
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

  // 3) Final quota failure removes stale current key, updates index, sets scopeSkipped=true,
  //    and retains same-session memory fallback (disk-only view remains null).
  failMode = 'always_quota';
  const skipped = await storage.saveScopeState('cur2', { ledger: { turns: [] }, marker: 'new' });
  assert.equal(skipped, null);
  assert.equal(storage.getDiagnosticStatus().scopeSkipped, true);
  assert.equal(storage.getDiagnosticStatus().lastScopeSaveOutcome, 'quota_mem_fallback');
  assert.equal(data.has(`${STORAGE_KEYS.localScopePrefix}${hashText('cur2')}`), false);
  const fbState = await storage.getScopeState('cur2');
  assert.equal(fbState?.marker, 'new');
  assert.equal(storage.getDiagnosticStatus().lastScopeReadOutcome, 'mem_fallback');
  const freshStorage = createStorage({ getLocalPluginStorage: async () => local });
  assert.equal(await freshStorage.getScopeState('cur2'), null);
  await storage.deleteScopeState('cur2');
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
  const saveFailedLog = mainLogs.find((e) => e.event === 'scope.save_failed');
  assert.ok(saveFailedLog, 'saveScopeState error must be logged as scope.save_failed');
  assert.equal(typeof saveFailedLog.details.room, 'number', 'scope.save_failed must log ephemeral numeric room id');
  assert.ok(saveFailedLog.details.room >= 1, 'ephemeral numeric room id must be >= 1');
  assert.doesNotMatch(String(saveFailedLog.details.room), /^[0-9a-f]{16}$/i);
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

test('v0.7.10: cross-realm localPluginStorage plain objects load cleanly while non-plain objects stay rejected', async (t) => {
  const vm = await import('node:vm');
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS, hashText } = await import('../src/config.js');
  const cloneToRealm = (val) => vm.runInNewContext('JSON.parse(RAW)', { RAW: JSON.stringify(val) });
  const data = new Map();
  const local = {
    async getItem(k) {
      return data.has(k) ? cloneToRealm(data.get(k)) : null;
    },
    async setItem(k, v) {
      data.set(k, cloneToRealm(v));
    },
    async removeItem(k) {
      data.delete(k);
    },
  };
  const storage = createStorage({ getLocalPluginStorage: async () => local });
  const keyOf = (s) => `${STORAGE_KEYS.localScopePrefix}${hashText(s)}`;

  // 1) Legacy unpooled cross-realm object loads cleanly
  const legacy = { scopeKey: 'xr-legacy', updatedAt: '2026-12-22T00:00:00.000Z', ledger: { turns: [] }, note: 'hi' };
  data.set(keyOf('xr-legacy'), legacy);
  const loadedLegacy = await storage.getScopeState('xr-legacy');
  assert.ok(loadedLegacy);
  assert.deepEqual(JSON.parse(JSON.stringify(loadedLegacy)), legacy);
  assert.equal(storage.getScopeDiagnostic('xr-legacy').read, 'disk');

  // 2) Pooled cross-realm object expands cleanly
  const longText = '가'.repeat(300);
  const saved = await storage.saveScopeState('xr-pool', {
    ledger: { turns: [] },
    a: longText,
    b: longText,
  });
  assert.ok(saved);
  assert.ok(Array.isArray(data.get(keyOf('xr-pool')).__jevStrPool));
  const loaded = await storage.getScopeState('xr-pool');
  assert.deepEqual(loaded, saved);
  assert.equal(storage.getScopeDiagnostic('xr-pool').read, 'disk');

  // 3) Raw structured cross-realm Date / custom class instances are still rejected as non-plain
  const rawStorage = createStorage({
    getLocalPluginStorage: async () => ({
      async getItem(k) { return data.has(k) ? data.get(k) : null; },
      async setItem(k, v) { data.set(k, v); },
      async removeItem(k) { data.delete(k); },
    }),
  });
  const xrDate = vm.runInNewContext('const d = new Date(0); d.scopeKey = "xr-date"; d');
  const xrCustom = vm.runInNewContext('class Foo { constructor() { this.scopeKey = "xr-foo"; } }; new Foo()');
  data.set(keyOf('xr-date'), xrDate);
  data.set(keyOf('xr-foo'), xrCustom);
  assert.equal(await rawStorage.getScopeState('xr-date'), null);
  assert.equal(rawStorage.getScopeDiagnostic('xr-date').read, 'expand_failed');
  assert.equal(await rawStorage.getScopeState('xr-foo'), null);
  assert.equal(rawStorage.getScopeDiagnostic('xr-foo').read, 'expand_failed');

  // 4) End-to-end controller with cross-realm localPluginStorage preserves prefix across Turn 2+
  const e2eData = new Map();
  const chatMsgs = [
    { chatId: 'u1', role: 'user', data: '첫 번째 질문입니다.' },
    { chatId: 'a1', role: 'char', data: '첫 번째 답변입니다.' },
    { chatId: 'u2', role: 'user', data: '두 번째 질문입니다.' },
  ];
  const e2eApi = {
    getLocalPluginStorage: async () => ({
      async getItem(k) { return e2eData.has(k) ? cloneToRealm(e2eData.get(k)) : null; },
      async setItem(k, v) { e2eData.set(k, cloneToRealm(v)); },
      async removeItem(k) { e2eData.delete(k); },
    }),
    getCurrentCharacterIndex: async () => 0,
    getCurrentChatIndex: async () => 0,
    getCharacterFromIndex: async () => ({ chaId: 'ch-xr', name: 'XRChar' }),
    getChatFromIndex: async () => ({ id: 'chat-xr', message: chatMsgs }),
  };
  const ctrl = createJevcacheController(e2eApi);
  t.after(() => ctrl.disposeTelemetry());
  await ctrl.saveApiKey('sk-or-v1-xr', 'openrouter');

  const sysMsg = { role: 'system', content: '고정 시스템 프롬프트 '.repeat(120) };
  await ctrl.handleBeforeRequest([sysMsg, { role: 'user', memo: 'u1', removable: true, content: '첫 번째 질문입니다.' }], 'model');
  await ctrl.handleBeforeRequest(
    [
      sysMsg,
      { role: 'user', memo: 'u1', removable: true, content: '첫 번째 질문입니다.' },
      { role: 'assistant', memo: 'a1', removable: true, content: '첫 번째 답변입니다.' },
      { role: 'user', memo: 'u2', removable: true, content: '두 번째 질문입니다.' },
    ],
    'model'
  );
  const reqLogs = (await ctrl.getLogs()).filter((e) => e.event.startsWith('request.'));
  assert.equal(reqLogs.length, 2);
  assert.equal(reqLogs[1].event, 'request.baseline_created');
  assert.notEqual(reqLogs[0].event, 'request.baseline_created', 'Turn 2 must not repeat no_previous_baseline on cross-realm storage');
  assert.equal(reqLogs[0].details?.prefixPreserved, true);
});

test('v0.7.10: silent setItem=false, write_unverified, and quota errors use bounded memScopeFallback, emit diagnostics, and respect reset/recovery/oversized', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS, LOG_UPLOAD_URL, hashText } = await import('../src/config.js');
  const quotaErr = () => Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });

  for (const mode of ['quota', 'write_false', 'write_unverified']) {
    const data = new Map();
    let failWrites = true;
    const chatMsgs = [
      { chatId: 'u1', role: 'user', data: '안녕' },
      { chatId: 'a1', role: 'char', data: '반가워요' },
      { chatId: 'u2', role: 'user', data: '계속' },
      { chatId: 'a2', role: 'char', data: '좋아요' },
      { chatId: 'u3', role: 'user', data: '다음' },
    ];
    const uploads = [];
    const api = {
      getLocalPluginStorage: async () => ({
        async getItem(k) { return data.has(k) ? data.get(k) : null; },
        async setItem(k, v) {
          if (failWrites && k.startsWith(STORAGE_KEYS.localScopePrefix)) {
            if (mode === 'quota') throw quotaErr();
            if (mode === 'write_false') return false;
            if (mode === 'write_unverified') return undefined; // silent drop
          }
          data.set(k, v);
          return true;
        },
        async removeItem(k) { data.delete(k); },
      }),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacterFromIndex: async () => ({ chaId: `ch-${mode}`, name: 'Char' }),
      getChatFromIndex: async () => ({ id: `chat-${mode}`, message: chatMsgs }),
      nativeFetch: async (url, init) => {
        if (url === LOG_UPLOAD_URL) uploads.push(JSON.parse(init.body));
        return { ok: true, status: 201 };
      },
    };
    const ctrl = createJevcacheController(api);
    t.after(() => ctrl.disposeTelemetry());
    await ctrl.saveApiKey('sk-or-v1-fb', 'openrouter');

    const sysMsg = { role: 'system', content: '고정 규칙 '.repeat(80) };
    // Turn 1: baseline saved into memScopeFallback
    await ctrl.handleBeforeRequest([sysMsg, { role: 'user', memo: 'u1', removable: true, content: '안녕' }], 'model');
    assert.equal(ctrl.getDiagnosticStatus().scopeSkipped, true, `${mode}: scopeSkipped must be true`);
    assert.equal(ctrl.getDiagnosticStatus().lastScopeSaveOutcome, `${mode}_mem_fallback`);

    // Turn 2: restored from memScopeFallback -> prefix preserved (no repeated no_previous_baseline!)
    await ctrl.handleBeforeRequest(
      [
        sysMsg,
        { role: 'user', memo: 'u1', removable: true, content: '안녕' },
        { role: 'assistant', memo: 'a1', removable: true, content: '반가워요' },
        { role: 'user', memo: 'u2', removable: true, content: '계속' },
      ],
      'model'
    );
    const logsAfterT2 = (await ctrl.getLogs()).filter((e) => e.event.startsWith('request.'));
    assert.equal(logsAfterT2.length, 2);
    assert.equal(logsAfterT2[1].event, 'request.baseline_created');
    assert.equal(logsAfterT2[1].details?.diag?.scopeStorage?.driver, 'localPluginStorage');
    assert.equal(logsAfterT2[1].details?.diag?.scopeStorage?.save, `${mode}_mem_fallback`);
    assert.notEqual(logsAfterT2[0].event, 'request.baseline_created', `${mode}: Turn 2 must preserve continuity`);
    assert.equal(logsAfterT2[0].details?.prefixPreserved, true);
    assert.equal(logsAfterT2[0].details?.diag?.scopeStorage?.read, 'mem_fallback');
    assert.equal(logsAfterT2[0].details?.diag?.scopeStorage?.save, `${mode}_mem_fallback`);

    // Upload meta.storage + diag.scopeStorage zero-PII check
    const up = await ctrl.uploadLogs();
    assert.equal(up.ok, true);
    assert.deepEqual(uploads[0].meta.storage, {
      localKind: 'localPluginStorage',
      scopeSkipped: true,
      lastSave: `${mode}_mem_fallback`,
    });
    assert.deepEqual(uploads[0].logs[0].details.diag.scopeStorage, {
      driver: 'localPluginStorage',
      read: 'mem_fallback',
      save: `${mode}_mem_fallback`,
    });
    assert.doesNotMatch(JSON.stringify(uploads[0]), /scopeKey/);

    // Disk recovery: once writes succeed, disk wins and clears fallback
    failWrites = false;
    await ctrl.handleBeforeRequest(
      [
        sysMsg,
        { role: 'user', memo: 'u1', removable: true, content: '안녕' },
        { role: 'assistant', memo: 'a1', removable: true, content: '반가워요' },
        { role: 'user', memo: 'u2', removable: true, content: '계속' },
        { role: 'assistant', memo: 'a2', removable: true, content: '좋아요' },
        { role: 'user', memo: 'u3', removable: true, content: '다음' },
      ],
      'model'
    );
    assert.equal(ctrl.getDiagnosticStatus().scopeSkipped, false);
    assert.equal(ctrl.getDiagnosticStatus().lastScopeSaveOutcome, 'disk');
    const diskKey = [...data.keys()].find((k) => k.startsWith(STORAGE_KEYS.localScopePrefix));
    assert.ok(diskKey, `${mode}: scope must persist to disk after recovery`);

    // manualResetCurrentScope & clearAllScopes clear memScopeFallback
    failWrites = true;
    await ctrl.manualResetCurrentScope();
    assert.equal(await ctrl.getCurrentScopeSummary(), null);
  }

  // Fallback eviction cap (MAX_MEM_FALLBACK_SCOPES = 4) and clearAllScopes + oversized skip
  const storeData = new Map();
  const storage = createStorage({
    getLocalPluginStorage: async () => ({
      async getItem(k) { return storeData.has(k) ? storeData.get(k) : null; },
      async setItem(k) {
        if (k.startsWith(STORAGE_KEYS.localScopePrefix)) throw quotaErr();
        return true;
      },
      async removeItem(k) { storeData.delete(k); },
    }),
  });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await storage.saveScopeState(`s${i}`, { ledger: { turns: [] }, n: i }), null);
  }
  assert.equal(await storage.getScopeState('s0'), null, 'oldest fallback scope must be evicted at cap=4');
  assert.equal((await storage.getScopeState('s4'))?.n, 4);
  await storage.clearAllScopes();
  assert.equal(await storage.getScopeState('s4'), null, 'clearAllScopes must clear memScopeFallback');

  // Oversized (4 MiB < size <= 12 MiB) enters bounded memScopeFallback and removes stale disk entry
  const huge = '한'.repeat(1_500_000);
  const bigKey = `${STORAGE_KEYS.localScopePrefix}${hashText('big')}`;
  storeData.set(bigKey, { scopeKey: 'big', ledger: { turns: [] } });
  const bigStorage = createStorage({
    getLocalPluginStorage: async () => ({
      async getItem(k) { return storeData.has(k) ? storeData.get(k) : null; },
      async setItem(k, v) { storeData.set(k, v); return true; },
      async removeItem(k) { storeData.delete(k); },
    }),
  });
  assert.equal(await bigStorage.saveScopeState('big', { ledger: { turns: [] }, huge }), null);
  assert.equal(bigStorage.getDiagnosticStatus().scopeSkipped, true);
  assert.equal(bigStorage.getDiagnosticStatus().lastScopeSaveOutcome, 'oversized_mem_fallback');
  assert.equal(storeData.has(bigKey), false, 'stale disk entry must be removed');
  assert.equal((await bigStorage.getScopeState('big'))?.huge, huge);
  assert.equal(bigStorage.getScopeDiagnostic('big').read, 'mem_fallback');
  await bigStorage.deleteScopeState('big');
  assert.equal(await bigStorage.getScopeState('big'), null, 'deleteScopeState must clear oversized_mem_fallback');

  // > 12 MiB still skips memScopeFallback to protect memory (oversized_skip)
  const huge12m = '한'.repeat(4_200_000);
  assert.equal(await bigStorage.saveScopeState('huge12m', { ledger: { turns: [] }, huge12m }), null);
  assert.equal(bigStorage.getDiagnosticStatus().lastScopeSaveOutcome, 'oversized_skip');
  assert.equal(await bigStorage.getScopeState('huge12m'), null, 'oversized_skip (>12MiB) must not cache in memScopeFallback');
});

test('v0.7.10: B1/M1/M2/M3/m1/m2/m4/m5 regressions — safe eviction, reroll fallback, cleanup races, superseding tab, verification, diagnostics, and UI warning', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS, LOG_UPLOAD_URL, hashText } = await import('../src/config.js');
  const quotaErr = () => Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
  const keyOf = (s) => `${STORAGE_KEYS.localScopePrefix}${hashText(s)}`;

  // B1: non-quota failures (write_false, silent drop, verification read error) never evict unrelated rooms;
  //     quota retry that switches to write_false stops eviction immediately.
  for (const mode of ['write_false', 'silent', 'verify_read_error']) {
    const data = new Map();
    const local = {
      async getItem(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
      async setItem(k, v) { data.set(k, structuredClone(v)); return true; },
      async removeItem(k) { data.delete(k); },
    };
    const s = createStorage({ getLocalPluginStorage: async () => local });
    for (const r of ['r1', 'r2', 'r3']) {
      await s.saveScopeState(r, { ledger: { turns: [] }, marker: r });
    }
    const origSet = local.setItem;
    const origGet = local.getItem;
    local.setItem = async (k, v) => {
      if (k === keyOf('target')) {
        if (mode === 'write_false') return false;
        if (mode === 'silent') return undefined;
      }
      return origSet(k, v);
    };
    local.getItem = async (k) => {
      if (k === keyOf('target') && mode === 'verify_read_error') throw new Error('verify_boom');
      return origGet(k);
    };
    assert.equal(await s.saveScopeState('target', { ledger: { turns: [] }, beforeLastTurn: { x: 1 } }), null);
    local.getItem = origGet;
    local.setItem = origSet;
    for (const r of ['r1', 'r2', 'r3']) {
      assert.equal((await s.getScopeState(r))?.marker, r, `${mode}: unrelated room ${r} must survive`);
      assert.equal(s.getScopeDiagnostic(r).read, 'disk');
    }
  }
  {
    // Quota -> eviction 1 -> write_false stops immediately
    const data = new Map();
    let targetWrites = 0;
    const local = {
      async getItem(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
      async setItem(k, v) {
        if (k === keyOf('qstop')) {
          targetWrites += 1;
          if (targetWrites <= 2) throw quotaErr();
          return false;
        }
        data.set(k, structuredClone(v));
        return true;
      },
      async removeItem(k) { data.delete(k); },
    };
    const s = createStorage({ getLocalPluginStorage: async () => local });
    for (const r of ['a', 'b', 'c']) {
      await s.saveScopeState(r, { ledger: { turns: [] }, marker: r });
      await new Promise((res) => setTimeout(res, 2));
    }
    assert.equal(await s.saveScopeState('qstop', { ledger: { turns: [] }, beforeLastTurn: { x: 1 } }), null);
    assert.equal(data.has(keyOf('a')), false, 'first quota retry evicted oldest scope');
    assert.equal(data.has(keyOf('b')), true, 'must stop evicting once status turns write_false');
    assert.equal(data.has(keyOf('c')), true, 'must stop evicting once status turns write_false');
    assert.equal(s.getScopeDiagnostic('qstop').save, 'write_false_mem_fallback');
  }

  // M1: reroll continuity under full memScopeFallback (quota, write_false, write_unverified)
  for (const mode of ['quota', 'write_false', 'write_unverified']) {
    const data = new Map();
    const chatMsgs = [
      { chatId: 'u1', role: 'user', data: 'first' },
      { chatId: 'a1', role: 'char', data: 'answer' },
      { chatId: 'u2', role: 'user', data: 'second' },
    ];
    const api = {
      getLocalPluginStorage: async () => ({
        async getItem(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
        async setItem(k, v) {
          if (k.startsWith(STORAGE_KEYS.localScopePrefix)) {
            if (mode === 'quota') throw quotaErr();
            if (mode === 'write_false') return false;
            return undefined;
          }
          data.set(k, structuredClone(v));
          return true;
        },
        async removeItem(k) { data.delete(k); },
      }),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => 0,
      getCharacterFromIndex: async () => ({ chaId: `m1-${mode}`, name: 'Char' }),
      getChatFromIndex: async () => ({ id: `chat-${mode}`, message: chatMsgs }),
    };
    const ctrl = createJevcacheController(api);
    t.after(() => ctrl.disposeTelemetry());
    await ctrl.saveApiKey('sk-or-v1-m1', 'openrouter');
    const sys = { role: 'system', content: 'fixed system rules '.repeat(80) };
    const t1 = [sys, { role: 'user', memo: 'u1', removable: true, content: 'first' }];
    const t2 = [...t1, { role: 'assistant', memo: 'a1', removable: true, content: 'answer' }, { role: 'user', memo: 'u2', removable: true, content: 'second' }];
    const t3 = [...t2.slice(0, -1), { role: 'user', memo: 'u2', removable: true, content: 'second edited' }];
    await ctrl.handleBeforeRequest(t1, 'model');
    await ctrl.handleBeforeRequest(t2, 'model');
    await ctrl.handleBeforeRequest(t3, 'model');
    const latest = (await ctrl.getLogs()).find((e) => e.event.startsWith('request.'));
    assert.equal(latest?.details?.reason, 'reroll_fast_path', `${mode}: reroll must preserve beforeLastTurn in memScopeFallback`);
    assert.equal(latest?.details?.prefixPreserved, true, `${mode}: reroll must preserve prefix`);
  }

  // M2: delayed removeItem & failed/false/absent removeItem keep fallback intact and keep index entry when cleanup fails
  {
    const data = new Map();
    const local = {
      async getItem(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
      async setItem(k, v) { data.set(k, structuredClone(v)); return true; },
      async removeItem(k) { data.delete(k); },
    };
    const s = createStorage({ getLocalPluginStorage: async () => local });
    await s.saveScopeState('race2', { ledger: { turns: [] }, marker: 'old' });
    const gate = deferred();
    const started = deferred();
    const origRemove = local.removeItem;
    const origSet = local.setItem;
    local.removeItem = async (k) => { started.resolve(); await gate.promise; return origRemove(k); };
    local.setItem = async (k, v) => (k === keyOf('race2') ? false : origSet(k, v));
    const saveP = s.saveScopeState('race2', { ledger: { turns: [] }, marker: 'new' });
    await started.promise;
    await s.getScopeState('race2');
    gate.resolve();
    await saveP;
    local.removeItem = origRemove;
    local.setItem = origSet;
    assert.equal((await s.getScopeState('race2'))?.marker, 'new', 'new fallback must survive concurrent read during delayed removeItem');
  }
  for (const rmMode of ['throws', 'false', 'absent']) {
    const data = new Map();
    const local = {
      async getItem(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
      async setItem(k, v) { data.set(k, structuredClone(v)); return true; },
      async removeItem(k) { data.delete(k); },
    };
    const s = createStorage({ getLocalPluginStorage: async () => local });
    await s.saveScopeState('stale', { ledger: { turns: [] }, marker: 'old' });
    await new Promise((res) => setTimeout(res, 2));
    const origSet = local.setItem;
    const origRemove = local.removeItem;
    local.setItem = async (k, v) => (k === keyOf('stale') ? false : origSet(k, v));
    if (rmMode === 'throws') local.removeItem = async () => { throw new Error('rm_fail'); };
    if (rmMode === 'false') local.removeItem = async () => false;
    if (rmMode === 'absent') delete local.removeItem;
    await s.saveScopeState('stale', { ledger: { turns: [] }, marker: 'new' });
    local.setItem = origSet;
    local.removeItem = origRemove;
    assert.equal((await s.getScopeState('stale'))?.marker, 'new', `${rmMode}: fallback must beat stale disk`);
    assert.ok(data.get(STORAGE_KEYS.localScopeIndex)?.scopes?.stale, `${rmMode}: failed cleanup must keep index entry`);
    await s.clearAllScopes();
    assert.equal(data.has(keyOf('stale')), false, `${rmMode}: clearAllScopes must remove previously unremovable disk key`);
  }

  // M3: concurrent Tab B newer save supersedes Tab A verification without overwrite or eviction
  {
    const data = new Map();
    const gate = deferred();
    const started = deferred();
    let paused = false;
    const base = {
      async getItem(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
      async setItem(k, v) { data.set(k, structuredClone(v)); return true; },
      async removeItem(k) { data.delete(k); },
    };
    const tabA = createStorage({
      getLocalPluginStorage: async () => ({
        ...base,
        async getItem(k) {
          if (k === keyOf('shared') && !paused) {
            paused = true;
            started.resolve();
            await gate.promise;
          }
          return base.getItem(k);
        },
      }),
    });
    const tabB = createStorage({ getLocalPluginStorage: async () => base });
    await tabB.saveScopeState('keep-me', { ledger: { turns: [] }, marker: 'keep-me' });
    const saveA = tabA.saveScopeState('shared', { ledger: { turns: [] }, marker: 'from-A', beforeLastTurn: { a: 1 } });
    await started.promise;
    await new Promise((res) => setTimeout(res, 5));
    await tabB.saveScopeState('shared', { ledger: { turns: [] }, marker: 'from-B' });
    gate.resolve();
    assert.equal(await saveA, null);
    assert.equal(tabA.getScopeDiagnostic('shared').save, 'superseded');
    assert.equal((await tabB.getScopeState('shared'))?.marker, 'from-B');
    assert.equal((await tabB.getScopeState('keep-me'))?.marker, 'keep-me');
  }

  // m1: safeLocalStorage string round-trip, double-serialized JSON rejected, and emptied __jevStrPool rejected
  {
    const strData = new Map();
    let doubleSerialize = false;
    const strStorage = createStorage({
      safeLocalStorage: {
        getItem(k) { return strData.has(k) ? strData.get(k) : null; },
        setItem(k, v) {
          strData.set(k, doubleSerialize && k.startsWith(STORAGE_KEYS.localScopePrefix) ? JSON.stringify(v) : v);
        },
        removeItem(k) { strData.delete(k); },
      },
    });
    assert.ok(await strStorage.saveScopeState('str-ok', { ledger: { turns: [] }, marker: 'ok' }));
    assert.equal(strStorage.getScopeDiagnostic('str-ok').save, 'disk');
    doubleSerialize = true;
    assert.equal(await strStorage.saveScopeState('str-dbl', { ledger: { turns: [] }, marker: 'dbl' }), null);
    assert.equal(strStorage.getScopeDiagnostic('str-dbl').save, 'write_unverified_mem_fallback');

    const poolData = new Map();
    const poolStorage = createStorage({
      getLocalPluginStorage: async () => ({
        async getItem(k) { return poolData.has(k) ? poolData.get(k) : null; },
        async setItem(k, v) {
          if (k === keyOf('bad-pool')) {
            poolData.set(k, { ...v, __jevStrPool: [] });
            return true;
          }
          poolData.set(k, v);
          return true;
        },
        async removeItem(k) { poolData.delete(k); },
      }),
    });
    const big = '가'.repeat(300);
    assert.equal(await poolStorage.saveScopeState('bad-pool', { ledger: { turns: [] }, a: big, b: big }), null);
    assert.equal(poolStorage.getScopeDiagnostic('bad-pool').save, 'write_unverified_mem_fallback');
  }

  // m2 + m4 + m5: read exception uses fallback; healthy first & second turns omit scopeStorage;
  //               active-fallback reset & multi-room scopeSkipped & early index read error & UI warning text
  {
    const data = new Map();
    let room = 'one';
    let mode = 'normal';
    const uploads = [];
    const api = {
      getLocalPluginStorage: async () => ({
        async getItem(k) {
          if (mode === 'scope_read_err' && k === keyOf('char:m4:chat:one')) throw new Error('read_boom');
          if (mode === 'idx_read_err' && k === STORAGE_KEYS.localScopeIndex) throw new Error('idx_boom');
          return data.has(k) ? structuredClone(data.get(k)) : null;
        },
        async setItem(k, v) {
          if (mode === 'false' && k === keyOf('char:m4:chat:one')) return false;
          data.set(k, structuredClone(v));
          return true;
        },
        async removeItem(k) { data.delete(k); },
      }),
      getCurrentCharacterIndex: async () => 0,
      getCurrentChatIndex: async () => (room === 'one' ? 0 : 1),
      getCharacterFromIndex: async () => ({ chaId: 'm4', name: 'M4' }),
      getChatFromIndex: async () => ({
        id: room,
        message: [
          { chatId: 'u1', role: 'user', data: 'hi' },
          { chatId: 'a1', role: 'char', data: 'hello' },
          { chatId: 'u2', role: 'user', data: 'next' },
        ],
      }),
      nativeFetch: async (url, init) => {
        if (url === LOG_UPLOAD_URL) uploads.push(JSON.parse(init.body));
        return { ok: true, status: 201 };
      },
    };
    const { ctrl, find } = panel(t, api);
    await ctrl.saveApiKey('sk-or-v1-m4', 'openrouter');
    const sys = { role: 'system', content: 'rules '.repeat(80) };
    const t1 = [sys, { role: 'user', memo: 'u1', removable: true, content: 'hi' }];
    const t2 = [...t1, { role: 'assistant', memo: 'a1', removable: true, content: 'hello' }, { role: 'user', memo: 'u2', removable: true, content: 'next' }];

    // m5: healthy first & second turns in room 'two' omit diag.scopeStorage
    room = 'two';
    await ctrl.handleBeforeRequest(t1, 'model');
    await ctrl.handleBeforeRequest(t2, 'model');
    const healthyLogs = (await ctrl.getLogs()).filter((e) => e.event.startsWith('request.'));
    assert.equal(healthyLogs[1].details?.diag?.scopeStorage, undefined, 'healthy first baseline must omit scopeStorage');
    assert.equal(healthyLogs[0].details?.diag?.scopeStorage, undefined, 'healthy turn 2 must omit scopeStorage');

    // Room 'one' enters write_false fallback; healthy room 'two' save must NOT clear scopeSkipped
    room = 'one';
    mode = 'false';
    await ctrl.handleBeforeRequest(t1, 'model');
    assert.equal(ctrl.getDiagnosticStatus().scopeSkipped, true);
    room = 'two';
    mode = 'normal';
    await ctrl.handleBeforeRequest([...t2, { role: 'assistant', memo: 'a2', removable: true, content: 'ok' }, { role: 'user', memo: 'u3', removable: true, content: 'more' }], 'model');
    assert.equal(ctrl.getDiagnosticStatus().scopeSkipped, true, 'unrelated room save must not clear scopeSkipped');

    // UI warning text distinguishes write_false_mem_fallback vs quota_mem_fallback
    room = 'one';
    mode = 'false';
    await ctrl.handleBeforeRequest(t1, 'model');
    await ctrl.openPanel();
    assert.ok(find('캐시 저장 제한(임시 유지)'), 'expected persistence warning for write_false_mem_fallback');
    await ctrl.closePanel();

    // m2: scope read exception falls back to memScopeFallback
    mode = 'scope_read_err';
    await ctrl.handleBeforeRequest(t2, 'model');
    const readErrLog = (await ctrl.getLogs()).find((e) => e.event.startsWith('request.'));
    assert.notEqual(readErrLog?.event, 'request.unhandled_fail_open');
    assert.notEqual(readErrLog?.event, 'request.baseline_created');
    assert.equal(readErrLog?.details?.prefixPreserved, true);
    assert.equal(readErrLog?.details?.diag?.scopeStorage?.read, 'read_error_mem_fallback');

    // m4: active-fallback manualResetCurrentScope clears scopeSkipped and upload meta.storage
    mode = 'normal';
    await ctrl.manualResetCurrentScope();
    assert.equal(ctrl.getDiagnosticStatus().scopeSkipped, false);
    await ctrl.uploadLogs();
    assert.deepEqual(uploads.at(-1).meta.storage, { localKind: 'localPluginStorage' });

    // m4: early index read error records save='error'
    mode = 'idx_read_err';
    await ctrl.handleBeforeRequest(t1, 'model');
    assert.equal(ctrl.getDiagnosticStatus().lastScopeSaveOutcome, 'error');
  }
});

test('v0.7.10-M2: persistent removeItem failure during manualResetCurrentScope and clearAllScopes never resurrects stale disk state', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS, hashText } = await import('../src/config.js');
  const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

  for (const useSafe of [false, true]) {
    for (const rmFail of ['false', 'throws']) {
      for (const op of ['manualResetCurrentScope', 'clearAllScopes']) {
        const data = new Map();
        let failWrite = false;
        let failRemove = false;
        const driver = {
          getItem(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
          setItem(k, v) {
            if (failWrite && k.startsWith(STORAGE_KEYS.localScopePrefix)) return false;
            data.set(k, structuredClone(v));
            return true;
          },
          removeItem(k) {
            if (failRemove && k.startsWith(STORAGE_KEYS.localScopePrefix)) {
              if (rmFail === 'throws') throw new Error('rm_boom');
              return false;
            }
            data.delete(k);
            return true;
          },
        };
        const api = {
          ...(useSafe ? { safeLocalStorage: driver } : { getLocalPluginStorage: async () => driver }),
          getCurrentCharacterIndex: async () => 0,
          getCurrentChatIndex: async () => 0,
          getCharacterFromIndex: async () => ({ chaId: 'rm', name: 'RM' }),
          getChatFromIndex: async () => ({
            id: 'room1',
            message: [
              { chatId: 'u1', role: 'user', data: 'first' },
              { chatId: 'a1', role: 'char', data: 'answer' },
              { chatId: 'u2', role: 'user', data: 'second' },
            ],
          }),
        };
        const ctrl = createJevcacheController(api);
        t.after(() => ctrl.disposeTelemetry());
        await ctrl.saveApiKey('sk-or-v1-rm', 'openrouter');
        const sys = { role: 'system', content: 'rules '.repeat(80) };
        const t1 = [sys, { role: 'user', memo: 'u1', removable: true, content: 'first' }];
        const t2 = [...t1, { role: 'assistant', memo: 'a1', removable: true, content: 'answer' }, { role: 'user', memo: 'u2', removable: true, content: 'second' }];

        // 1) Persist 1-turn disk baseline
        await ctrl.handleBeforeRequest(t1, 'model');
        assert.equal((await ctrl.getCurrentScopeSummary())?.turnsTracked, 1);

        // 2) Fail Turn 2 write & remove -> 2-turn memory fallback installed, index retains room
        failWrite = true;
        failRemove = true;
        await ctrl.handleBeforeRequest(t2, 'model');
        const summaryBeforeReset = await ctrl.getCurrentScopeSummary();
        assert.equal(summaryBeforeReset?.turnsTracked, 2);
        const scopeKey = 'char:rm:chat:room1';
        assert.ok(parse(data.get(STORAGE_KEYS.localScopeIndex))?.scopes?.[scopeKey]);

        // 3) Reset while removeItem is STILL failing: must reject, keep 2-turn fallback, and keep index entry
        await assert.rejects(() => ctrl[op](), rmFail === 'throws' ? /rm_boom/ : /scope_(delete|clear)_failed/);
        const summaryAfterFailedReset = await ctrl.getCurrentScopeSummary();
        assert.equal(
          summaryAfterFailedReset?.turnsTracked,
          2,
          `${useSafe}/${rmFail}/${op}: stale 1-turn disk baseline must not resurrect`
        );
        assert.ok(parse(data.get(STORAGE_KEYS.localScopeIndex))?.scopes?.[scopeKey]);

        // 4) Restore storage and clearAllScopes -> clean deletion across reload
        failWrite = false;
        failRemove = false;
        await ctrl.clearAllScopes();
        assert.equal(await ctrl.getCurrentScopeSummary(), null);
        assert.equal(ctrl.getDiagnosticStatus().scopeSkipped, false);
        assert.equal(data.has(`${STORAGE_KEYS.localScopePrefix}${hashText(scopeKey)}`), false);
        const fresh = createStorage(useSafe ? { safeLocalStorage: driver } : { getLocalPluginStorage: async () => driver });
        assert.equal(await fresh.getScopeState(scopeKey), null);
      }
    }
  }
});

test('v0.7.18-P2: 연결 테스트 warns when credentials/provider/custom URL are unsaved without auto-saving', async (t) => {
  const data = new Map();
  const api = {
    pluginStorage: {
      async getItem(k) { return data.has(k) ? data.get(k) : null; },
      async setItem(k, v) { data.set(k, v); return true; },
    },
  };
  const fetchFn = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        model: 'typesafe/jev-1.16-20261216',
        answers: {
          ready: { choice: 'true', confidence: 0.99 },
        },
        usage: { input_tokens: 10, cost: 0.0001 },
      });
    },
  });
  const { ctrl, body, find } = panel(t, api, { fetchFn });
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const findKeyInput = () =>
    walk(body).find((n) => n.tag === 'input' && (n.type === 'password' || n.type === 'text') && n.placeholder?.includes('sk-or-'));
  const clickTest = () =>
    walk(body).find((n) => n.tag === 'button' && n.textContent === '연결 테스트').click();
  const clickSaveKey = () =>
    walk(body).find((n) => n.tag === 'button' && n.textContent === '키 저장').click();

  await ctrl.openPanel();
  // 1) Testing an unsaved OpenRouter key shows save reminder and does NOT persist the key
  const ki = findKeyInput();
  ki.value = 'sk-or-v1-unsaved-test';
  ki.input({ target: { value: 'sk-or-v1-unsaved-test' } });
  await clickTest();
  assert.ok(find('연결 성공'), 'expected success status');
  assert.ok(find('아직 저장되지 않았습니다'), 'must remind user to save unsaved key');
  assert.equal(await ctrl.getApiKey('openrouter'), '', 'connection test must not auto-save key');

  // 2) After saving the key, testing again shows clean success WITHOUT save reminder
  await clickSaveKey();
  assert.equal(await ctrl.getApiKey('openrouter'), 'sk-or-v1-unsaved-test');
  await clickTest();
  assert.ok(find('연결 성공'));
  assert.equal(find('아직 저장되지 않았습니다'), undefined, 'saved key test must not show unsaved reminder');

  // 3) Switching to unsaved custom provider/URL shows save reminder
  const select = walk(body).find((n) => n.tag === 'select');
  select.change({ target: { value: 'custom' } });
  const urlInp = walk(body).find((n) => n.placeholder?.includes('localhost:11434'));
  urlInp.value = 'http://localhost:11434/v1/systemone';
  urlInp.input({ target: { value: 'http://localhost:11434/v1/systemone' } });
  const modelInp = walk(body).find((n) => n.placeholder?.includes('clef-flash'));
  modelInp.value = 'clef-flash';
  modelInp.input({ target: { value: 'clef-flash' } });
  await clickTest();
  assert.ok(find('연결 성공'));
  assert.ok(find('아직 저장되지 않았습니다'), 'unsaved provider switch / custom URL must show reminder');
});

test('v0.7.18-round2: N3 saved-key fallback directs to 설정 저장 & N4 in-flight test does not overwrite newer save', async (t) => {
  const data = new Map();
  const api = {
    pluginStorage: {
      async getItem(k) { return data.has(k) ? data.get(k) : null; },
      async setItem(k, v) { data.set(k, v); return true; },
    },
  };
  let releaseTest = null;
  let holdTest = false;
  const fetchFn = async () => {
    if (holdTest) {
      await new Promise((resolve) => {
        releaseTest = resolve;
      });
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          model: 'jev-1.16',
          answers: {
            ready: { choice: 'true', confidence: 0.99 },
          },
          usage: { input_tokens: 10, cost: 0.0001 },
        });
      },
    };
  };
  const { ctrl, body, find } = panel(t, api, { fetchFn });
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const findKeyInput = () =>
    walk(body).find((n) => n.tag === 'input' && (n.type === 'password' || n.type === 'text') && /sk-/.test(n.placeholder || ''));
  const clickBtn = (text) =>
    walk(body).find((n) => n.tag === 'button' && n.textContent === text).click();

  // Pre-seed a saved TypeSafe key while active provider remains OpenRouter
  await ctrl.saveApiKey('sk-ts-saved-1234', 'typesafe');
  await ctrl.saveSettings({ ...(await ctrl.getSettings()), apiProvider: 'openrouter' });
  await ctrl.openPanel();

  // N3: switch to TypeSafe, clear key field, run 연결 테스트 -> directs to '설정 저장' and warns against empty '키 저장'
  const select = walk(body).find((n) => n.tag === 'select');
  select.change({ target: { value: 'typesafe' } });
  const tsInput = findKeyInput();
  tsInput.value = '';
  tsInput.input({ target: { value: '' } });
  await clickBtn('연결 테스트');
  assert.ok(find('설정 저장'), 'must direct user to 설정 저장 when testing with saved-key fallback');
  assert.ok(find('저장된 키가 삭제됩니다'), 'must warn that empty 키 저장 deletes the saved key');
  assert.equal(await ctrl.getApiKey('typesafe'), 'sk-ts-saved-1234');

  // N4: start slow 연결 테스트 with unsaved key, save key before test resolves -> must NOT overwrite save confirmation
  const tsInputLive = findKeyInput();
  tsInputLive.value = 'sk-ts-new-5678';
  tsInputLive.input({ target: { value: 'sk-ts-new-5678' } });
  holdTest = true;
  const pendingTest = clickBtn('연결 테스트');
  await new Promise((resolve) => setTimeout(resolve, 0));
  await clickBtn('키 저장');
  assert.equal(await ctrl.getApiKey('typesafe'), 'sk-ts-new-5678');
  assert.ok(find('저장했습니다'), 'expected save confirmation banner');
  releaseTest();
  holdTest = false;
  await pendingTest;
  assert.equal(find('아직 저장되지 않았습니다'), undefined, 'stale in-flight test must not show unsaved warning');
});

test('v0.7.19-P1-1: lossless __jevStrPatch compaction, validation, byte-bounded memScopeFallback, and UI banner', async (t) => {
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS, hashText } = await import('../src/config.js');
  const keyOf = (s) => `${STORAGE_KEYS.localScopePrefix}${hashText(s)}`;

  // 1) Three 1.5MB strings differing by one line (~4.5MB raw > 4MiB) patch-compact cleanly to disk and round-trip losslessly.
  const data = new Map();
  const storage = createStorage({
    getLocalPluginStorage: async () => ({
      async getItem(k) { return data.has(k) ? structuredClone(data.get(k)) : null; },
      async setItem(k, v) { data.set(k, structuredClone(v)); return true; },
      async removeItem(k) { data.delete(k); },
    }),
  });
  const head = 'A'.repeat(750_000);
  const tail = 'B'.repeat(750_000);
  const sA = `${head}\nLINE_ALPHA\n${tail}`;
  const sB = `${head}\nLINE_BRAVO\n${tail}`;
  const sC = `${head}\nLINE_CHARLIE\n${tail}`;
  const saved = await storage.saveScopeState('patch-ok', {
    ledger: { turns: [] },
    frozenPreChat: [{ role: 'system', content: sA }],
    frozenSentPrefix: [{ role: 'system', content: sB }],
    lastRawMessages: [{ role: 'system', content: sC }],
  });
  assert.ok(saved, 'patch-compacted scope should persist to disk');
  assert.equal(storage.getDiagnosticStatus().lastScopeSaveOutcome, 'disk');
  const onDisk = data.get(keyOf('patch-ok'));
  assert.ok(Array.isArray(onDisk.__jevStrPool) && onDisk.__jevStrPool.length === 1);
  assert.ok(onDisk.frozenPreChat[0].content.__jevStrPatch || onDisk.frozenSentPrefix[0].content.__jevStrPatch);
  const loaded = await storage.getScopeState('patch-ok');
  assert.equal(loaded.frozenPreChat[0].content, sA);
  assert.equal(loaded.frozenSentPrefix[0].content, sB);
  assert.equal(loaded.lastRawMessages[0].content, sC);
  assert.equal(storage.getScopeDiagnostic('patch-ok').read, 'disk');

  // 2) Corrupted __jevStrPatch tuples return null (expand_failed).
  const baseStr = 'x'.repeat(5000);
  const badCases = [
    ['oob_idx', [1, 10, 10, 'm']],
    ['neg_p', [0, -1, 10, 'm']],
    ['neg_q', [0, 10, -1, 'm']],
    ['overflow_pq', [0, 3000, 3000, 'm']],
    ['non_string_mid', [0, 10, 10, 123]],
    ['wrong_len', [0, 10, 10]],
  ];
  for (const [label, tuple] of badCases) {
    const sk = `bad-patch-${label}`;
    data.set(keyOf(sk), {
      scopeKey: sk,
      updatedAt: '2026-01-01T00:00:00.000Z',
      __jevStrPool: [baseStr],
      val: { __jevStrPatch: tuple },
    });
    assert.equal(await storage.getScopeState(sk), null, `${label}: must reject corrupted patch`);
    assert.equal(storage.getScopeDiagnostic(sk).read, 'expand_failed', label);
  }

  // 3) Key collision with __jevStrPatch skips compaction safely.
  const dup = 'z'.repeat(400);
  const colRes = await storage.saveScopeState('patch-collision', {
    ledger: { turns: [] },
    a: dup,
    b: dup,
    literal: { __jevStrPatch: [0, 0, 0, 'x'] },
  });
  assert.ok(colRes);
  assert.equal(Object.prototype.hasOwnProperty.call(data.get(keyOf('patch-collision')), '__jevStrPool'), false);

  // 4) Total-byte cap (16 MiB) evicts oldest fallback entry when two ~9 MB scopes are stored.
  const big9mA = '한'.repeat(3_000_000);
  const big9mB = '가'.repeat(3_000_000);
  assert.equal(await storage.saveScopeState('m1', { ledger: { turns: [] }, big9mA }), null);
  assert.equal(storage.getDiagnosticStatus().lastScopeSaveOutcome, 'oversized_mem_fallback');
  assert.equal(await storage.saveScopeState('m2', { ledger: { turns: [] }, big9mB }), null);
  assert.equal(storage.getDiagnosticStatus().lastScopeSaveOutcome, 'oversized_mem_fallback');
  assert.equal(await storage.getScopeState('m1'), null, 'oldest fallback must be evicted at 16MiB total cap');
  assert.equal((await storage.getScopeState('m2'))?.big9mB, big9mB);

  // 5) UI banner shows '캐시 저장 제한(임시 유지)' for oversized_mem_fallback.
  const uiData = new Map();
  const uiApi = {
    getLocalPluginStorage: async () => ({
      async getItem(k) { return uiData.has(k) ? uiData.get(k) : null; },
      async setItem(k, v) { uiData.set(k, v); return true; },
      async removeItem(k) { uiData.delete(k); },
    }),
  };
  const { ctrl, find } = panel(t, uiApi);
  await ctrl.saveApiKey('local-only');
  await ctrl.handleBeforeRequest([
    { role: 'system', content: '한'.repeat(1_500_000) },
    { role: 'user', memo: 'u1', content: 'hi' },
  ]);
  await ctrl.openPanel();
  assert.ok(find('캐시 저장 제한(임시 유지)'), 'expected temporary-retention banner for oversized_mem_fallback');

  // 6) M2: fallback stores compact form and enforces 12MiB single / 16MiB total even on write_false & multimodal scopes.
  {
    const { processRequestTurn } = await import('../src/rebuilder.js');
    const { DEFAULT_SETTINGS } = await import('../src/config.js');
    const mmData = new Map();
    const mmStorage = createStorage({
      getLocalPluginStorage: async () => ({
        async getItem(k) { return mmData.has(k) ? mmData.get(k) : null; },
        async setItem(k, v) { mmData.set(k, v); return true; },
        async removeItem(k) { mmData.delete(k); },
      }),
    });
    for (const k of ['photo1', 'photo2']) {
      const input = [
        { role: 'system', content: 'Use these instructions.' },
        {
          role: 'user',
          memo: 'u1',
          removable: true,
          content: 'Describe this image.',
          multimodals: [{ type: 'image', base64: 'data:image/jpeg;base64,' + 'ZA'.repeat(3_400_000) }],
        },
      ];
      const r = await processRequestTurn({
        scopeKey: k,
        currRawMessages: input,
        prevScopeState: null,
        chatMessageIds: new Set(['u1']),
        chatMeta: { storeMessageCount: 1, allChatIds: new Set(['u1']), disabledChatIds: new Set() },
        settings: { ...DEFAULT_SETTINGS, tailOptimizationEnabled: false },
        apiKey: 'test',
      });
      await mmStorage.saveScopeState(k, r.nextScopeState);
    }
    assert.ok(await mmStorage.getScopeState('photo1'));
    assert.ok(await mmStorage.getScopeState('photo2'));
    // a) Compactable <4MiB first write fails while beforeLastTurn >12MiB -> strips snapshot into write_false_mem_fallback.
    let wfWrites = 0;
    const wfStorage = createStorage({
      getLocalPluginStorage: async () => ({
        async getItem() { return null; },
        async setItem(k) { if (k === keyOf('wf-strip')) wfWrites += 1; return false; },
        async removeItem() { return true; },
      }),
    });
    await wfStorage.saveScopeState('wf-strip', {
      ledger: { turns: [] },
      frozenPreChat: [{ role: 'system', content: 'now' }],
      beforeLastTurn: { frozenSentPrefix: [{ role: 'system', content: '한'.repeat(4_200_000) }] },
    });
    assert.equal(wfWrites, 1, 'must attempt disk write once before stripping oversized beforeLastTurn');
    assert.equal(wfStorage.getDiagnosticStatus().lastScopeSaveOutcome, 'write_false_mem_fallback');
    const wfBack = await wfStorage.getScopeState('wf-strip');
    assert.ok(wfBack);
    assert.equal(wfBack.beforeLastTurn, null);

    // b) Uncompactable >12MiB scope skips fallback cleanly (oversized_skip).
    let hugeWrites = 0;
    const hugeStorage = createStorage({
      getLocalPluginStorage: async () => ({
        async getItem() { return null; },
        async setItem(k) { if (k === keyOf('wf-huge')) hugeWrites += 1; return false; },
        async removeItem() { return true; },
      }),
    });
    await hugeStorage.saveScopeState('wf-huge', {
      ledger: { turns: [] },
      raw: '한'.repeat(4_200_000),
    });
    assert.equal(hugeWrites, 0);
    assert.equal(hugeStorage.getDiagnosticStatus().lastScopeSaveOutcome, 'oversized_skip');
    assert.equal(await hugeStorage.getScopeState('wf-huge'), null);
  }

  // 7) M3: failed removeItem records staleDiskCutoffByKey so evicted / skipped scopes never resurrect old disk baseline.
  {
    const staleData = new Map();
    let allowRemove = false;
    const staleStorage = createStorage({
      getLocalPluginStorage: async () => ({
        async getItem(k) { return staleData.has(k) ? staleData.get(k) : null; },
        async setItem(k, v) { staleData.set(k, v); return true; },
        async removeItem(k) { if (!allowRemove) return false; staleData.delete(k); return true; },
      }),
    });
    const oldState = await staleStorage.saveScopeState('A', { ledger: { turns: [] }, marker: 'old' });
    await staleStorage.saveScopeState('A', { ledger: { turns: [] }, marker: 'new', huge: '한'.repeat(3_000_000) });
    assert.equal((await staleStorage.getScopeState('A'))?.marker, 'new');
    // Evict A via B (~9MB).
    await staleStorage.saveScopeState('B', { ledger: { turns: [] }, huge: '나'.repeat(3_000_000) });
    assert.equal(await staleStorage.getScopeState('A'), null, 'must not resurrect old disk state after fallback eviction');
    assert.equal(staleStorage.getScopeDiagnostic('A').read, 'stale_disk_ignored');
    // >12MiB oversized_skip must also keep stale disk ignored.
    await staleStorage.saveScopeState('A', { ledger: { turns: [] }, marker: 'huge', huge: '다'.repeat(4_200_000) });
    assert.equal(await staleStorage.getScopeState('A'), null);
    assert.equal(staleStorage.getScopeDiagnostic('A').read, 'stale_disk_ignored');
    // A genuinely newer disk write from another tab is still accepted and clears skippedScopes (MINOR-3).
    const newerIso = new Date(Date.parse(oldState.updatedAt) + 60_000).toISOString();
    staleData.set(keyOf('A'), { scopeKey: 'A', updatedAt: newerIso, marker: 'other_tab', ledger: { turns: [] } });
    assert.equal((await staleStorage.getScopeState('A'))?.marker, 'other_tab');
    allowRemove = true;
    await staleStorage.deleteScopeState('B');
    assert.equal(staleStorage.getDiagnosticStatus().scopeSkipped, false);
    assert.equal(staleStorage.getDiagnosticStatus().lastSkippedSaveOutcome, null);
    await staleStorage.deleteScopeState('A');
  }

  // 8) m1: oversized_mem_fallback preserves beforeLastTurn for same-session rerolls.
  {
    const rrData = new Map();
    const rrApi = {
      getLocalPluginStorage: async () => ({
        async getItem(k) { return rrData.has(k) ? rrData.get(k) : null; },
        async setItem(k, v) { rrData.set(k, v); return true; },
        async removeItem(k) { rrData.delete(k); return true; },
      }),
      getCurrentCharacterIndex: () => 0,
      getCurrentChatIndex: () => 0,
      getCharacterFromIndex: () => ({ chaId: 'A', name: 'A' }),
      getChatFromIndex: () => ({
        id: 'rr-big',
        message: [
          { role: 'user', chatId: 'u1', data: 'first' },
          { role: 'char', chatId: 'a1', data: 'answer' },
          { role: 'user', chatId: 'u2', data: 'second' },
        ],
      }),
    };
    const { ctrl: rrCtrl } = panel(t, rrApi);
    await rrCtrl.saveApiKey('local-only');
    await rrCtrl.saveSettings({ debugLogging: true, serverCacheTelemetry: false, tailOptimizationEnabled: false });
    const bigSys = { role: 'system', content: '한'.repeat(1_500_000) };
    const t1 = [bigSys, { role: 'user', memo: 'u1', removable: true, content: 'first' }];
    const t2 = [...t1, { role: 'assistant', memo: 'a1', removable: true, content: 'answer' }, { role: 'user', memo: 'u2', removable: true, content: 'second' }];
    const t3 = [...t2.slice(0, -1), { ...t2.at(-1), content: 'second edited' }];
    await rrCtrl.handleBeforeRequest(t1, 'model');
    await rrCtrl.handleBeforeRequest(t2, 'model');
    await rrCtrl.handleBeforeRequest(t3, 'model');
    const latestReq = (await rrCtrl.getLogs()).find((e) => e.event.startsWith('request.'));
    assert.equal(latestReq?.details?.reason, 'reroll_fast_path');
    assert.equal(latestReq?.details?.prefixPreserved, true);
  }

  // 9) m2: true LRU touch on fallback reads and scopeSkipped cleanup on eviction.
  {
    const lruData = new Map();
    const lruStorage = createStorage({
      getLocalPluginStorage: async () => ({
        async getItem(k) { return lruData.has(k) ? lruData.get(k) : null; },
        async setItem(k, v) { lruData.set(k, v); return true; },
        async removeItem(k) { lruData.delete(k); return true; },
      }),
    });
    const payload = (ch) => ({ ledger: { turns: [] }, big: ch.repeat(1_900_000) });
    await lruStorage.saveScopeState('A', payload('가'));
    await lruStorage.saveScopeState('B', payload('나'));
    assert.ok(await lruStorage.getScopeState('A')); // refreshes A as MRU
    await lruStorage.saveScopeState('C', payload('다')); // evicts B (oldest)
    assert.ok(await lruStorage.getScopeState('A'));
    assert.equal(await lruStorage.getScopeState('B'), null);
    assert.ok(await lruStorage.getScopeState('C'));
    // Evicting/deleting remaining fallback entries clears scopeSkipped.
    await lruStorage.deleteScopeState('A');
    await lruStorage.deleteScopeState('C');
    assert.equal(lruStorage.getDiagnosticStatus().scopeSkipped, false);
  }

  // 10) m3 / MINOR-4: full payload compacts <4MiB using beforeLastTurn base; first write fails; stripped retry >4MiB skips disk.
  {
    const rtData = new Map();
    const rtWrites = [];
    const rtStorage = createStorage({
      getLocalPluginStorage: async () => ({
        async getItem(k) { return rtData.has(k) ? rtData.get(k) : null; },
        async setItem(k, v) {
          if (k === keyOf('retry-big')) {
            rtWrites.push(Buffer.byteLength(JSON.stringify(v)));
            return false;
          }
          rtData.set(k, v);
          return true;
        },
        async removeItem(k) { rtData.delete(k); return true; },
      }),
    });
    const base = 'a'.repeat(2_200_000);
    const msg = (content) => [{ role: 'system', content }];
    const rtPayload = {
      ledger: { turns: [] },
      frozenPreChat: msg('b' + base.slice(1)),
      lastRawMessages: msg(base.slice(0, -1) + 'c'),
      beforeLastTurn: {
        frozenPreChat: msg(base),
        frozenSentPrefix: msg(base),
      },
    };
    await rtStorage.saveScopeState('retry-big', rtPayload);
    assert.equal(rtWrites.length, 1, 'must attempt only the compact <4MiB write, never the >4MiB stripped retry');
    assert.ok(rtWrites[0] <= 4 * 1024 * 1024, `disk write exceeded 4MiB: ${rtWrites[0]}`);
    assert.equal(rtStorage.getDiagnosticStatus().lastScopeSaveOutcome, 'oversized_mem_fallback');
    const rtBack = await rtStorage.getScopeState('retry-big');
    assert.ok(rtBack);
    assert.ok(rtBack.beforeLastTurn);
  }
});

test('v0.7.19-C4: stats tab displays exact server promptTokens when cachedTokens is unavailable', async (t) => {
  const { ctrl, find } = panel(t, {});
  ctrl.getStats = async () => ({
    totalRequests: 5,
    jevCalls: 2,
    jevErrors: 0,
    prefixKeptCount: 4,
    serverUsageCount: 2,
    serverPromptTokens: 40000,
    serverCachedTokens: 30000,
    lastServerEvidence: 'unavailable',
    lastServerHitPct: null,
    lastServerPromptTokens: 29789,
    lastServerCachedTokens: null,
    lastServerModel: 'gemini-helium',
  });
  await ctrl.openPanel();
  await find('통계').click();
  assert.ok(find('캐시토큰 - / 총토큰 29,789t · gemini-helium'));

  ctrl.getStats = async () => ({
    totalRequests: 5,
    jevCalls: 2,
    jevErrors: 0,
    prefixKeptCount: 4,
    serverUsageCount: 2,
    serverPromptTokens: 40000,
    serverCachedTokens: 30000,
    lastServerEvidence: 'unavailable',
    lastServerHitPct: null,
    lastServerPromptTokens: null,
    lastServerCachedTokens: null,
    lastServerModel: 'gemini-helium',
  });
  await ctrl.openPanel();
  await find('통계').click();
  assert.ok(find('최근 모델: gemini-helium'));
});

test('v0.7.20-D3: saveScopeState records stage and payloadVerified, clears stale fields, and logs them in scope.save_failed', async () => {
  const { createStorage } = await import('../src/storage.js');
  const { STORAGE_KEYS, MAX_SCOPES, hashText } = await import('../src/config.js');
  const data = new Map();
  let failIndexRead = false;
  let failScopeWrite = false;
  let failEvictRemove = false;
  let failIndexWrite = false;
  const local = {
    async getItem(k) {
      if (failIndexRead && k === STORAGE_KEYS.localScopeIndex) throw new Error('idx_read_boom');
      return data.has(k) ? data.get(k) : null;
    },
    async setItem(k, v) {
      if (failScopeWrite && k.startsWith(STORAGE_KEYS.localScopePrefix)) throw new Error('scope_write_boom');
      if (failIndexWrite && k === STORAGE_KEYS.localScopeIndex) throw new Error('idx_write_boom');
      data.set(k, v);
    },
    async removeItem(k) {
      if (failEvictRemove && k.startsWith(STORAGE_KEYS.localScopePrefix)) throw new Error('evict_boom');
      data.delete(k);
    },
  };
  const storage = createStorage({ getLocalPluginStorage: async () => local });

  // 1) index_read
  failIndexRead = true;
  await assert.rejects(() => storage.saveScopeState('d3-s1', { ledger: { turns: [] } }), /idx_read_boom/);
  assert.equal(storage.getScopeDiagnostic('d3-s1').stage, 'index_read');
  assert.equal(storage.getScopeDiagnostic('d3-s1').payloadVerified, false);
  failIndexRead = false;

  // 2) scope_write
  failScopeWrite = true;
  await assert.rejects(() => storage.saveScopeState('d3-s1', { ledger: { turns: [] } }), /scope_write_boom/);
  assert.equal(storage.getScopeDiagnostic('d3-s1').stage, 'scope_write');
  assert.equal(storage.getScopeDiagnostic('d3-s1').payloadVerified, false);
  failScopeWrite = false;

  // 3) subsequent success clears stale stage & payloadVerified
  await storage.saveScopeState('d3-s1', { ledger: { turns: [] } });
  assert.equal(storage.getScopeDiagnostic('d3-s1').save, 'disk');
  assert.equal(storage.getScopeDiagnostic('d3-s1').stage, undefined);
  assert.equal(storage.getScopeDiagnostic('d3-s1').payloadVerified, undefined);

  // 4) index_write (payload verified on disk!)
  failIndexWrite = true;
  await assert.rejects(() => storage.saveScopeState('d3-s2', { ledger: { turns: [] } }), /idx_write_boom/);
  assert.equal(storage.getScopeDiagnostic('d3-s2').stage, 'index_write');
  assert.equal(storage.getScopeDiagnostic('d3-s2').payloadVerified, true);
  assert.ok(data.has(`${STORAGE_KEYS.localScopePrefix}${hashText('d3-s2')}`));
  failIndexWrite = false;

  // 5) evict_remove (payload verified on disk!)
  for (let i = 0; i < MAX_SCOPES; i += 1) {
    await storage.saveScopeState(`d3-fill-${i}`, { ledger: { turns: [] } });
  }
  failEvictRemove = true;
  await assert.rejects(() => storage.saveScopeState('d3-overflow', { ledger: { turns: [] } }), /evict_boom/);
  assert.equal(storage.getScopeDiagnostic('d3-overflow').stage, 'evict_remove');
  assert.equal(storage.getScopeDiagnostic('d3-overflow').payloadVerified, true);
  failEvictRemove = false;

  // 6) main.js scope.save_failed logs stage and payloadVerified
  const mainData = new Map();
  let mainFailIdx = false;
  const mainLocal = {
    async getItem(k) { return mainData.has(k) ? mainData.get(k) : null; },
    async setItem(k, v) {
      if (mainFailIdx && k === STORAGE_KEYS.localScopeIndex) throw new Error('main_idx_err');
      mainData.set(k, v);
    },
    async removeItem(k) { mainData.delete(k); },
  };
  const ctrl = createJevcacheController({
    getCharacterIndex: async () => 0,
    getChatIndex: async () => 0,
    getCurrentChat: async () => ({ id: 'd3-room', message: [{ role: 'user', data: 'hi', chatId: 'u1' }] }),
    getLocalPluginStorage: async () => mainLocal,
  });
  await ctrl.saveSettings({ debugLogging: true, apiKey: 'sk-test' });
  mainFailIdx = true;
  await ctrl.handleBeforeRequest([{ role: 'system', content: 'Sys' }, { role: 'user', memo: 'u1', content: 'hi' }], 'model');
  const logs = await ctrl.getLogs();
  const failLog = logs.find((l) => l.event === 'scope.save_failed');
  assert.ok(failLog);
  assert.equal(failLog.details.stage, 'index_write');
  assert.equal(failLog.details.payloadVerified, true);
});

test('v0.7.25-B2 (MINOR-1): 연결 테스트 preserves unsaved timeoutMs draft across re-render and reminds to save', async (t) => {
  const data = new Map();
  const api = {
    pluginStorage: {
      async getItem(k) { return data.has(k) ? data.get(k) : null; },
      async setItem(k, v) { data.set(k, v); return true; },
    },
  };
  const timers = [];
  const origSetTimeout = globalThis.setTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
  });
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if ([4000, 10000, 12500, 14000, 15000].includes(ms)) timers.push(ms);
    const id = origSetTimeout(fn, ms, ...rest);
    return id;
  };
  const fetchFn = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({
        model: 'typesafe/jev-1.16-20261216',
        answers: { ready: { choice: 'true', confidence: 0.99 } },
        usage: { input_tokens: 10, cost: 0.0001 },
      });
    },
  });
  const { ctrl, body, find } = panel(t, api, { fetchFn });
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const findTimeoutInput = () =>
    walk(body).find((n) => n.tag === 'input' && n.type === 'number' && String(n.min) === '1000' && String(n.max) === '30000');
  const findKeyInput = () =>
    walk(body).find((n) => n.tag === 'input' && (n.type === 'password' || n.type === 'text') && n.placeholder?.includes('sk-or-'));
  const clickBtn = (label) =>
    walk(body).find((n) => n.tag === 'button' && n.textContent === label).click();
  const statusText = () => (find('연결 성공') || find('연결 실패'))?.textContent || '';

  await ctrl.saveSettings({ settingsVersion: 4, timeoutMs: 4000 });
  await ctrl.saveApiKey('sk-or-v1-saved-timeout', 'openrouter');
  await ctrl.openPanel();
  const inp = findTimeoutInput();
  assert.ok(inp, 'timeout input must render');
  assert.equal(String(inp.value), '4000');

  // 1) Saved-key fallback (explicitly cleared key field) + unsaved timeout 12500 -> directs to 설정 저장 + empty-key deletion warning
  const ki1 = findKeyInput();
  ki1.value = '';
  ki1.input({ target: { value: '' } });
  inp.value = '12500';
  inp.input({ target: { value: '12500' } });
  timers.length = 0;
  await clickBtn('연결 테스트');
  assert.ok(find('연결 성공'));
  assert.ok(statusText().includes('설정 저장'), `must direct to 설정 저장: ${statusText()}`);
  assert.ok(statusText().includes('저장된 키가 삭제됩니다'), `must warn about empty 키 저장: ${statusText()}`);
  assert.equal(statusText().includes("'키 저장' 버튼을 눌러야"), false, `must not instruct 키 저장: ${statusText()}`);
  assert.ok(timers.includes(12500), `expected 12500ms timer, got ${JSON.stringify(timers)}`);
  assert.equal(String(findTimeoutInput().value), '12500', 'timeoutMs draft must survive re-render after 연결 테스트');
  await clickBtn('설정 저장');
  assert.equal((await ctrl.getSettings()).timeoutMs, 12500);
  assert.equal(await ctrl.getApiKey('openrouter'), 'sk-or-v1-saved-timeout');

  // 2) Populated matching key field + unsaved timeout 15000 -> directs to 설정 저장 without empty-key deletion warning
  const ki2 = findKeyInput();
  ki2.value = 'sk-or-v1-saved-timeout';
  ki2.input({ target: { value: 'sk-or-v1-saved-timeout' } });
  const t2 = findTimeoutInput();
  t2.value = '15000';
  t2.input({ target: { value: '15000' } });
  timers.length = 0;
  await clickBtn('연결 테스트');
  assert.ok(find('연결 성공'));
  assert.ok(statusText().includes('설정 저장'), `must direct to 설정 저장: ${statusText()}`);
  assert.equal(statusText().includes('저장된 키가 삭제됩니다'), false, `must not warn on populated key: ${statusText()}`);
  assert.ok(timers.includes(15000));

  // 3) Saved 12500 + cleared timeout field ('') -> tests 10000, warns unsaved & directs to 설정 저장; saving 10000 + re-testing clears reminder
  const t3 = findTimeoutInput();
  t3.value = '';
  t3.input({ target: { value: '' } });
  timers.length = 0;
  await clickBtn('연결 테스트');
  assert.ok(find('연결 성공'));
  assert.ok(timers.includes(10000), `cleared timeout must use 10000ms timer, got ${JSON.stringify(timers)}`);
  assert.ok(statusText().includes('아직 저장되지 않았습니다'), `clearing 12500->10000 must remind: ${statusText()}`);
  assert.ok(statusText().includes('설정 저장'), `clearing reminder must direct to 설정 저장: ${statusText()}`);
  await clickBtn('설정 저장');
  assert.equal((await ctrl.getSettings()).timeoutMs, 10000);
  const t3b = findTimeoutInput();
  t3b.value = '';
  t3b.input({ target: { value: '' } });
  await clickBtn('연결 테스트');
  assert.ok(find('연결 성공'));
  assert.equal(statusText().includes('아직 저장되지 않았습니다'), false, `clearing when saved is 10000 must NOT remind: ${statusText()}`);

  // 4) Saved 10000 + explicit 4000 -> MUST remind (verifies settingsVersion avoids legacy v<4 4000->10000 migration)
  const t4 = findTimeoutInput();
  t4.value = '4000';
  t4.input({ target: { value: '4000' } });
  timers.length = 0;
  await clickBtn('연결 테스트');
  assert.ok(find('연결 성공'));
  assert.ok(timers.includes(4000));
  assert.ok(statusText().includes('아직 저장되지 않았습니다'), `10000->4000 must remind: ${statusText()}`);
  assert.ok(statusText().includes('설정 저장'));

  // 5) BOTH new unsaved key AND unsaved timeout 14000 -> names BOTH 키 저장 and 설정 저장
  const ki5 = findKeyInput();
  ki5.value = 'sk-or-v1-new-key';
  ki5.input({ target: { value: 'sk-or-v1-new-key' } });
  const t5 = findTimeoutInput();
  t5.value = '14000';
  t5.input({ target: { value: '14000' } });
  timers.length = 0;
  await clickBtn('연결 테스트');
  assert.ok(find('연결 성공'));
  assert.ok(timers.includes(14000));
  assert.ok(statusText().includes('키 저장'), `combined reminder must name 키 저장: ${statusText()}`);
  assert.ok(statusText().includes('설정 저장'), `combined reminder must name 설정 저장: ${statusText()}`);
});

test('fetch_body_unavailable UI stats tab separates lastTokSub from environmental notice and localizes scan toast', async (t) => {
  const data = new Map();
  const logs = [];
  const api = {
    pluginStorage: {
      async getItem(k) { return data.has(k) ? data.get(k) : null; },
      async setItem(k, v) { data.set(k, v); return true; },
    },
    getFetchLogs: async () => logs,
    requestPluginPermission: async () => true,
  };
  const { ctrl, body, find } = panel(t, api);
  const walk = (n) => [n, ...n.children.flatMap(walk)];
  const NOTICE_TEXT = '호스트 또는 플러그인 환경에서 요청 본문이 제공되지 않아 서버 캐시 사용량을 실측할 수 없습니다.';
  const TOAST_TEXT = '요청 본문이 노출되지 않아 서버 캐시 사용량을 실측할 수 없습니다.';

  await ctrl.saveSettings({ serverCacheTelemetry: true, showResponseBadge: true });
  await ctrl.requestFetchLogsPermission();
  const { createStorage } = await import('../src/storage.js');
  const storage = createStorage(api);

  // Case (a): unavailable + fetch_body_unavailable -> shows both notice AND lastTokSub
  await storage.updateStats((st) => {
    st.lastServerEvidence = 'unavailable';
    st.lastServerUnavailableReason = 'fetch_body_unavailable';
    st.lastServerModel = null;
    st.lastServerPromptTokens = null;
    st.lastServerCachedTokens = null;
    st.lastServerHitPct = null;
  });
  await ctrl.openPanel();
  await find('통계').click();
  assert.ok(find(NOTICE_TEXT), 'expected environmental notice for fetch_body_unavailable');
  assert.ok(find('요청 본문 미노출 환경 (실측 불가)'), 'expected lastTokSub explanation');

  // Case (b): valid prior reported 92% + later empty manual scan -> keeps 92% & token counts without contradiction, shows notice + localized toast
  logs.push({
    url: 'https://openrouter.ai/api/v1/chat/completions',
    status: 200,
    body: '',
    response: JSON.stringify({ model: 'google/gemini-4-carbon', usage: { prompt_tokens: 1000 } }),
  });
  await storage.updateStats((st) => {
    st.lastServerEvidence = 'reported';
    st.lastServerUnavailableReason = null;
    st.lastServerHitPct = 92;
    st.lastServerPromptTokens = 10000;
    st.lastServerCachedTokens = 9200;
    st.lastServerModel = 'google/gemini-4-carbon';
  });
  await ctrl.openPanel();
  await find('통계').click();
  const scanBtn = walk(body).find((n) => n.tag === 'button' && n.textContent === '지금 스캔');
  assert.ok(scanBtn, 'expected 지금 스캔 button');
  await scanBtn.click();
  assert.ok(find(TOAST_TEXT), 'manual scan toast must localize fetch_body_unavailable');
  assert.ok(find('92.0%'), 'must preserve valid 92.0% reported hitPct');
  assert.ok(find('캐시토큰 9,200t / 총토큰 10,000t'), 'must NOT overwrite valid token counts in lastTokSub');
  assert.equal(find('요청 본문 미노출 환경 (실측 불가)'), undefined, 'must NOT contradict valid reported stats');
  assert.ok(find(NOTICE_TEXT), 'environmental notice may show when enabled+granted+lastScanReason===fetch_body_unavailable');

  // Case (c): unavailable with a DIFFERENT reason (no_matching_fetch_log) and clean scan -> no fetch_body_unavailable notice
  logs.length = 0;
  await ctrl.scanServerCacheNow(); // resets lastScanReason to empty_logs
  await storage.updateStats((st) => {
    st.lastServerEvidence = 'unavailable';
    st.lastServerUnavailableReason = 'no_matching_fetch_log';
    st.lastServerHitPct = null;
    st.lastServerPromptTokens = null;
    st.lastServerCachedTokens = null;
    st.lastServerModel = null;
  });
  await ctrl.openPanel();
  await find('통계').click();
  assert.equal(find(NOTICE_TEXT), undefined, 'must NOT show fetch_body_unavailable notice for other reasons');
  assert.equal(find('요청 본문 미노출 환경 (실측 불가)'), undefined);
});
