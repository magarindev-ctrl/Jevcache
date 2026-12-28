import {
  VERSION,
  DISPLAY_NAME,
  OPENROUTER_DECISIONS_URL,
  TYPESAFE_SYSTEMONE_URL,
  CUSTOM_PROVIDER_PRESETS,
  DEFAULT_SETTINGS,
  RECOMMENDED_300K_SETTINGS,
  HISTORY_CUTOFF_MIN_KEEP_MESSAGES,
  HISTORY_CUTOFF_MIN_KEEP_MIN,
  HISTORY_CUTOFF_MIN_KEEP_MAX,
  getDefaultModelForProvider,
  normalizeCustomApiUrl,
  normalizeSettings,
  resolveApiProvider,
  resolveModelSlug,
} from './config.js';
import { maskApiKeyPreview } from './storage.js';

const STYLE_ID = 'jevcache-ui-style';

const UI_CSS = `
:root {
  color-scheme: dark;
  --jc-bg: #0f1218;
  --jc-surface: #171c26;
  --jc-surface-2: #1f2633;
  --jc-border: #2c3547;
  --jc-text: #e6ebf5;
  --jc-muted: #98a4bc;
  --jc-accent: #5b8cff;
  --jc-accent-hover: #739dff;
  --jc-ok: #34d399;
  --jc-warn: #fbbf24;
  --jc-err: #f87171;
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0; width: 100%; height: 100%;
  background: var(--jc-bg); color: var(--jc-text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans KR", sans-serif;
  font-size: 14px; line-height: 1.5;
}
.jc-shell {
  display: flex; flex-direction: column; height: 100%; max-width: 860px; margin: 0 auto;
}
.jc-header {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  padding: 14px 18px; border-bottom: 1px solid var(--jc-border); background: var(--jc-surface);
}
.jc-title-wrap { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.jc-title { font-size: 16px; font-weight: 700; margin: 0; }
.jc-badge {
  font-size: 11px; padding: 2px 8px; border-radius: 999px;
  background: var(--jc-surface-2); border: 1px solid var(--jc-border); color: var(--jc-muted);
}
.jc-badge.on { border-color: rgba(52,211,153,.4); color: var(--jc-ok); }
.jc-badge.off { border-color: rgba(248,113,113,.4); color: var(--jc-err); }
.jc-header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.jc-tabs {
  display: flex; gap: 4px; padding: 10px 18px 0;
  border-bottom: 1px solid var(--jc-border); background: var(--jc-surface);
}
.jc-tab {
  border: none; background: transparent; color: var(--jc-muted);
  padding: 8px 14px; cursor: pointer; font-weight: 600; font-size: 13px;
  border-bottom: 2px solid transparent;
}
.jc-tab.active { color: var(--jc-text); border-bottom-color: var(--jc-accent); }
.jc-body { flex: 1; overflow-y: auto; padding: 16px 18px 28px; display: flex; flex-direction: column; gap: 14px; }
.jc-card {
  background: var(--jc-surface); border: 1px solid var(--jc-border);
  border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 12px;
}
.jc-card h2 { font-size: 14px; margin: 0; font-weight: 700; }
.jc-help { font-size: 12px; color: var(--jc-muted); margin: 0; }
.jc-help.warn { color: var(--jc-warn); }
.jc-help.ok { color: var(--jc-ok); }
.jc-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.jc-preset-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.jc-preset-label { font-size: 11.5px; color: var(--jc-muted); font-weight: 600; }
.jc-field { display: flex; flex-direction: column; gap: 5px; flex: 1; min-width: 180px; }
.jc-field label { font-size: 12px; font-weight: 600; color: var(--jc-muted); }
.jc-input, .jc-select {
  width: 100%; background: var(--jc-surface-2); color: var(--jc-text);
  border: 1px solid var(--jc-border); border-radius: 7px; padding: 8px 10px; font-size: 13px;
}
.jc-input:focus, .jc-select:focus { outline: none; border-color: var(--jc-accent); }
.jc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.jc-hidden { display: none !important; }
.jc-btn {
  border: 1px solid var(--jc-border); background: var(--jc-surface-2); color: var(--jc-text);
  border-radius: 7px; padding: 7px 12px; font-size: 13px; font-weight: 600; cursor: pointer;
}
.jc-btn.small { padding: 4px 9px; font-size: 11.5px; border-radius: 6px; }
.jc-btn:hover { border-color: var(--jc-accent); }
.jc-btn.primary { background: var(--jc-accent); border-color: var(--jc-accent); color: #fff; }
.jc-btn.primary:hover { background: var(--jc-accent-hover); }
.jc-btn.danger { border-color: rgba(248,113,113,.45); color: var(--jc-err); }
.jc-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.jc-status {
  padding: 9px 12px; border-radius: 8px; font-size: 12.5px;
  background: var(--jc-surface-2); border: 1px solid var(--jc-border);
}
.jc-status.ok { border-color: rgba(52,211,153,.45); color: var(--jc-ok); }
.jc-status.err { border-color: rgba(248,113,113,.45); color: var(--jc-err); }
.jc-status.warn { border-color: rgba(251,191,36,.45); color: var(--jc-warn); }
.jc-kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; }
.jc-kpi {
  background: var(--jc-surface-2); border: 1px solid var(--jc-border);
  border-radius: 8px; padding: 10px 12px; display: flex; flex-direction: column; gap: 4px;
}
.jc-kpi-label { font-size: 11.5px; color: var(--jc-muted); }
.jc-kpi-val { font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; }
.jc-kpi-sub { font-size: 11px; color: var(--jc-muted); }
.jc-log-list { display: flex; flex-direction: column; gap: 6px; }
.jc-log-item {
  background: var(--jc-surface-2); border: 1px solid var(--jc-border);
  border-radius: 7px; padding: 8px 10px; font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap; word-break: break-word;
}
.jc-log-head { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 4px; color: var(--jc-muted); }
.jc-log-sev-error { color: var(--jc-err); font-weight: 700; }
.jc-log-sev-warn { color: var(--jc-warn); font-weight: 700; }
.jc-log-sev-info { color: var(--jc-ok); font-weight: 700; }
.jc-check { display: flex; align-items: center; gap: 8px; cursor: pointer; font-weight: 600; font-size: 13px; }
details.jc-details { border-top: 1px solid var(--jc-border); padding-top: 10px; }
details.jc-details summary { cursor: pointer; font-size: 12.5px; color: var(--jc-muted); font-weight: 600; }
.jc-modal-backdrop { position: fixed; inset: 0; background: rgba(7, 10, 16, 0.72); display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 9999; }
.jc-modal { background: var(--jc-surface); border: 1px solid var(--jc-border); border-radius: 12px; max-width: 400px; width: 100%; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55); }
.jc-modal-title { margin: 0; font-size: 15px; font-weight: 700; color: var(--jc-text); }
.jc-modal-body { margin: 0; font-size: 13px; color: var(--jc-muted); line-height: 1.55; }
.jc-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
`;

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k === 'type') node.type = v;
    else if (k === 'value') node.value = String(v);
    else if (k === 'placeholder') node.placeholder = String(v);
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k === 'step' || k === 'min' || k === 'max') node.setAttribute(k, String(v));
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v != null) {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function formatUsd(usd) {
  const n = Number(usd || 0);
  if (!Number.isFinite(n) || n <= 0) return '$0.000000';
  return `$${n.toFixed(6)}`;
}

function mountBody(node) {
  if (typeof document.body.replaceChildren === 'function') {
    document.body.replaceChildren(node);
  } else {
    document.body.textContent = '';
    document.body.appendChild(node);
  }
}

export function createSettingsUI(controller, { uiLoadTimeoutMs = 8000 } = {}) {
  let isOpen = false;
  let renderSeq = 0;
  let cancelLoad;
  let resetting = false;
  let resetButton;
  let activeModal = null;
  let confirming = false;
  let activeTab = 'settings';
  let statusBanner = null; // { tone: 'ok'|'err'|'warn'|'', text: string }
  let statusNode;
  let uploadingLogs = false;
  const uploadButtons = [];
  let testingConnection = false;
  let saveMutationEpoch = 0;
  let showKey = false;
  let uiProvider = null;
  let uiCustomUrlDraft = null;
  let uiCustomModelDraft = null;
  let uiTimeoutDraft = null;
  const uiKeyDrafts = {};

  function ensureStyles() {
    if (typeof document === 'undefined') return;
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = UI_CSS;
      document.head.appendChild(style);
    }
  }

  function setStatus(tone, text) {
    statusBanner = text ? { tone, text } : null;
    if (statusNode) {
      statusNode.className = text ? `jc-status ${tone || ''}` : 'jc-hidden';
      statusNode.textContent = text || '';
    }
  }

  async function sendLogs() {
    const res = await controller.uploadLogs({ trigger: 'manual' });
    if (res.ok) setStatus('ok', `진단 로그 ${res.count}건을 송신했습니다.`);
    else setStatus('err', res.error);
  }

  function buildUploadButton(logs) {
    const button = el('button', { className: 'jc-btn', type: 'button', onClick: sendLogs });
    uploadButtons.push({ button, empty: logs.length === 0 });
    return button;
  }

  function setUploadingLogs(busy) {
    uploadingLogs = busy;
    for (const { button, empty } of uploadButtons) {
      button.disabled = busy || empty;
      button.textContent = busy ? '송신 중…' : '로그 송신';
    }
  }

  const isCurrent = (seq) => isOpen && seq === renderSeq;

  function nextRender() {
    cancelLoad?.();
    cancelLoad = null;
    return ++renderSeq;
  }

  function closeConfirmModal() {
    if (!activeModal) return;
    const { backdrop, onKeyDown } = activeModal;
    activeModal = null;
    if (
      onKeyDown &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('keydown', onKeyDown);
    }
    if (typeof backdrop.remove === 'function') {
      backdrop.remove();
    } else if (
      typeof document !== 'undefined' &&
      document.body &&
      Array.isArray(document.body.children)
    ) {
      const idx = document.body.children.indexOf(backdrop);
      if (idx >= 0) document.body.children.splice(idx, 1);
    }
  }

  function openConfirmModal({ title, message, confirmText, onConfirm }) {
    if (!isOpen || resetting || activeModal || confirming) return;
    if (typeof document === 'undefined' || !document.body) return;

    const cancelBtn = el('button', {
      className: 'jc-btn',
      type: 'button',
      text: '취소',
      onClick: () => closeConfirmModal(),
    });
    const confirmBtn = el('button', {
      className: 'jc-btn danger',
      type: 'button',
      text: confirmText,
      onClick: async () => {
        if (confirming) return;
        confirming = true;
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        closeConfirmModal();
        try {
          await onConfirm();
        } finally {
          confirming = false;
        }
      },
    });
    const backdrop = el(
      'div',
      {
        className: 'jc-modal-backdrop',
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (e) => {
          if (e && e.target === backdrop) closeConfirmModal();
        },
      },
      [
        el('div', { className: 'jc-modal' }, [
          el('h2', { className: 'jc-modal-title', text: title }),
          el('p', { className: 'jc-modal-body', text: message }),
          el('div', { className: 'jc-modal-actions' }, [cancelBtn, confirmBtn]),
        ]),
      ]
    );
    const onKeyDown = (e) => {
      if (e && e.key === 'Escape') closeConfirmModal();
    };
    activeModal = { backdrop, onKeyDown };
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onKeyDown);
    }
    document.body.appendChild(backdrop);
  }

  function cancelPending() {
    isOpen = false;
    closeConfirmModal();
    nextRender();
  }

  function closeButton() {
    return el('button', {
      className: 'jc-btn',
      type: 'button',
      text: '닫기',
      onClick: controller.closePanel,
    });
  }

  function mountNotice(message, retry) {
    statusNode = null;
    uploadButtons.length = 0;
    closeConfirmModal();
    mountBody(
      el('div', { className: 'jc-shell' }, [
        el('header', { className: 'jc-header' }, [
          el('h1', { className: 'jc-title', text: DISPLAY_NAME }),
          closeButton(),
        ]),
        el('main', { className: 'jc-body' }, [
          el('div', { className: 'jc-status', role: 'status', text: message }),
          retry
            ? el('button', {
                className: 'jc-btn',
                type: 'button',
                text: '다시 시도',
                onClick: () => render(),
              })
            : null,
        ]),
      ])
    );
  }

  function renderLoading() {
    mountNotice('불러오는 중…', false);
  }

  function renderError(message) {
    mountNotice(message, true);
  }

  function open() {
    if (typeof document === 'undefined' || !document.body) return null;
    const seq = nextRender();
    isOpen = true;
    ensureStyles();
    renderLoading();
    return seq;
  }

  async function render() {
    if (!isOpen) return;
    const seq = nextRender();
    const timeout = new Error('불러오기 시간이 초과되었습니다.');
    let timer;
    try {
      const deadline = new Promise((resolve, reject) => {
        cancelLoad = resolve;
        timer = setTimeout(() => reject(timeout), uiLoadTimeoutMs);
      });
      const data = await Promise.race([loadData(), deadline]);
      if (isCurrent(seq)) {
        closeConfirmModal();
        mountBody(buildShell(data));
      }
    } catch (err) {
      if (!isCurrent(seq)) return;
      try {
        renderError(err === timeout ? timeout.message : '패널을 불러오지 못했습니다.');
      } catch {
        await controller.closePanel();
      }
    } finally {
      clearTimeout(timer);
      if (isCurrent(seq)) cancelLoad = null;
    }
  }

  function loadData() {
    return Promise.all([
      controller.getSettings(),
      controller.getApiKey('openrouter'),
      controller.getApiKey('typesafe'),
      controller.getApiKey('custom'),
      controller.getLocalStorageKind(),
      controller.getStats(),
      controller.getLogs(),
      controller.getCurrentScopeSummary(),
    ]);
  }

  async function resetCurrent() {
    if (!isOpen || resetting) return;
    const seq = renderSeq;
    resetting = true;
    if (resetButton) resetButton.disabled = true;
    try {
      const res = await controller.manualResetCurrentScope();
      if (!isCurrent(seq)) return;
      setStatus('ok', `현재 채팅(${res.scopeKey})의 캐시 기준점을 초기화했습니다.`);
      await render();
    } catch {
      if (isCurrent(seq)) setStatus('err', '기준점을 초기화하지 못했습니다.');
    } finally {
      resetting = false;
      if (resetButton) resetButton.disabled = false;
    }
  }

  async function resetAllScopes() {
    if (!isOpen || resetting) return;
    const seq = renderSeq;
    resetting = true;
    if (resetButton) resetButton.disabled = true;
    try {
      await controller.clearAllScopes();
      if (!isCurrent(seq)) return;
      setStatus('warn', '저장된 모든 채팅의 캐시 기준점을 초기화했습니다.');
      await render();
    } catch {
      if (isCurrent(seq)) setStatus('err', '전체 기준점을 초기화하지 못했습니다.');
    } finally {
      resetting = false;
      if (resetButton) resetButton.disabled = false;
    }
  }

  function buildShell(data) {
    const [
      settings,
      openrouterApiKey,
      typesafeApiKey,
      customApiKey,
      storageKind,
      stats,
      logs,
      currentScopeInfo,
    ] = data;
    const apiKeys = {
      openrouter: openrouterApiKey,
      typesafe: typesafeApiKey,
      custom: customApiKey,
    };
    const activeProvider = resolveApiProvider(settings);
    const activeProviderBadge =
      activeProvider === 'typesafe'
        ? 'TypeSafe'
        : activeProvider === 'custom'
          ? 'Custom'
          : 'OpenRouter';
    const activeModelBadge = resolveModelSlug(settings) || '모델 미설정';

    const shell = el('div', { className: 'jc-shell' });

    // Header
    uploadButtons.length = 0;
    resetButton = el('button', {
      className: 'jc-btn',
      type: 'button',
      text: '기준점 초기화',
      disabled: resetting,
      onClick: () =>
        openConfirmModal({
          title: '기준점 초기화 확인',
          message:
            '현재 채팅의 캐시 기준점을 초기화할까요? 다음 전송부터 새 기준점이 생성되며 기존 프리픽스 캐시가 초기화됩니다.',
          confirmText: '초기화 실행',
          onConfirm: resetCurrent,
        }),
    });
    const header = el('header', { className: 'jc-header' }, [
      el('div', { className: 'jc-title-wrap' }, [
        el('h1', { className: 'jc-title', text: `${DISPLAY_NAME} v${VERSION}` }),
        el('span', {
          className: `jc-badge ${settings.enabled ? 'on' : 'off'}`,
          text: settings.enabled ? '활성' : '비활성',
        }),
        el('span', {
          className: 'jc-badge',
          text: `${activeProviderBadge} · ${activeModelBadge}`,
        }),
      ]),
      el('div', { className: 'jc-header-actions' }, [
        resetButton,
        buildUploadButton(logs),
        closeButton(),
      ]),
    ]);
    shell.appendChild(header);

    // Tabs
    const tabs = el('nav', { className: 'jc-tabs' }, [
      el('button', {
        className: `jc-tab ${activeTab === 'settings' ? 'active' : ''}`,
        type: 'button',
        text: '설정',
        onClick: async () => {
          activeTab = 'settings';
          await render();
        },
      }),
      el('button', {
        className: `jc-tab ${activeTab === 'stats' ? 'active' : ''}`,
        type: 'button',
        text: `통계 (${stats.jevCalls})`,
        onClick: async () => {
          activeTab = 'stats';
          await render();
        },
      }),
      el('button', {
        className: `jc-tab ${activeTab === 'logs' ? 'active' : ''}`,
        type: 'button',
        text: `진단 로그 (${logs.length})`,
        onClick: async () => {
          activeTab = 'logs';
          await render();
        },
      }),
    ]);
    shell.appendChild(tabs);

    const body = el('main', { className: 'jc-body' });

    statusNode = el('div', { role: 'status' });
    setStatus(statusBanner?.tone, statusBanner?.text);
    body.appendChild(statusNode);

    const diagStatus = controller.getDiagnosticStatus?.();
    const hookStatus = controller.getHookStatus?.();
    if (
      diagStatus?.pluginWriteFailureCount ||
      diagStatus?.scopeSkipped ||
      (hookStatus && !['registered', 'direct'].includes(hookStatus.registrationState))
    ) {
      body.appendChild(
        el('div', {
          className: 'jc-status warn',
          text: [
            diagStatus?.pluginWriteFailureCount ? '플러그인 저장 실패' : null,
            diagStatus?.scopeSkipped
              ? [
                  'write_false_mem_fallback',
                  'write_unverified_mem_fallback',
                  'oversized_mem_fallback',
                ].includes(diagStatus.lastSkippedSaveOutcome ?? diagStatus.lastScopeSaveOutcome)
                ? '캐시 저장 제한(임시 유지)'
                : '캐시 용량 초과'
              : null,
            hookStatus?.registrationState,
            hookStatus?.hookOrder,
          ]
            .filter(Boolean)
            .join(' · '),
        })
      );
    }

    if (activeTab === 'settings') {
      body.appendChild(buildSettingsTab(settings, apiKeys, storageKind, currentScopeInfo));
    } else if (activeTab === 'stats') {
      body.appendChild(buildStatsTab(stats));
    } else {
      body.appendChild(buildLogsTab(logs));
    }

    setUploadingLogs(uploadingLogs);
    shell.appendChild(body);
    return shell;
  }

  function getProviderMeta(provider) {
    if (provider === 'typesafe') {
      return {
        label: 'TypeSafe 공식 API',
        keyLabel: 'TypeSafe API Key',
        keyPlaceholder: 'sk-... (TypeSafe Console API Key)',
        endpoint: TYPESAFE_SYSTEMONE_URL,
        defaultModel: getDefaultModelForProvider('typesafe'),
        pinnedPlaceholder: '예: jev-1.14.0 또는 jev-preview (비워두면 jev-latest)',
        saveButtonText: '키 저장',
      };
    }
    if (provider === 'custom') {
      return {
        label: '커스텀 API',
        keyLabel: 'API Key (선택 · 로컬 Ollama는 비워도 됨)',
        keyPlaceholder: 'Ollama Cloud 키 또는 Bearer 토큰 (로컬은 비움)',
        endpoint: '',
        defaultModel: '',
        pinnedPlaceholder: '',
        saveButtonText: '연결·키 저장',
      };
    }
    return {
      label: 'OpenRouter',
      keyLabel: 'OpenRouter API Key',
      keyPlaceholder: 'sk-or-v1-...',
      endpoint: OPENROUTER_DECISIONS_URL,
      defaultModel: getDefaultModelForProvider('openrouter'),
      pinnedPlaceholder: '예: typesafe/jev-1.14 (비워두면 ~typesafe/jev-latest)',
      saveButtonText: '키 저장',
    };
  }

  function buildSettingsTab(settings, apiKeys, storageKind, currentScopeInfo) {
    const frag = document.createDocumentFragment();
    const parseOptNum = (v, scale = 1) => (String(v ?? '').trim() === '' ? undefined : Number(v) / scale);
    const selectedProvider = uiProvider || resolveApiProvider(settings);
    const draft = {
      ...settings,
      apiProvider: selectedProvider,
      customApiUrl: uiCustomUrlDraft !== null ? uiCustomUrlDraft : settings.customApiUrl || '',
      customModel: uiCustomModelDraft !== null ? uiCustomModelDraft : settings.customModel || '',
      timeoutMs:
        uiTimeoutDraft === null
          ? settings.timeoutMs
          : uiTimeoutDraft === ''
            ? undefined
            : uiTimeoutDraft,
    };
    const getKeyValue = (provider) =>
      Object.prototype.hasOwnProperty.call(uiKeyDrafts, provider)
        ? uiKeyDrafts[provider]
        : apiKeys?.[provider] || '';

    const initialMeta = getProviderMeta(draft.apiProvider);

    const formatKeyHelp = (provider) => {
      const keySummary = `OpenRouter(${maskApiKeyPreview(apiKeys?.openrouter)}) / TypeSafe(${maskApiKeyPreview(apiKeys?.typesafe)}) / Custom(${maskApiKeyPreview(apiKeys?.custom)})`;
      if (provider === 'custom') {
        return `System One 호환 엔드포인트(POST /v1/systemone)를 직접 연결합니다. Ollama 로컬(clef / clef-flash)은 API 키 없이 동작하며, Ollama 클라우드(ollama.com)나 사설 게이트웨이는 필요 시 키를 입력하세요. 키는 기기 로컬 저장소(${storageKind})에만 저장됩니다. · 등록 상태: ${keySummary}`;
      }
      const meta = getProviderMeta(provider);
      return `API 키는 공급자별로 기기 로컬 저장소(${storageKind})에만 분리 저장되며 세이브/동기화에 포함되지 않고 로그에서 자동 마스킹됩니다. 엔드포인트: ${meta.endpoint} · 등록 상태: ${keySummary}`;
    };

    const updateResolvedUrlHint = (rawUrl, hintNode) => {
      const trimmed = String(rawUrl || '').trim();
      if (!trimmed) {
        hintNode.className = 'jc-help';
        hintNode.textContent =
          '호스트만 입력해도 /v1/systemone 경로가 자동 보완됩니다. 예: http://localhost:11434 또는 https://ollama.com';
        return;
      }
      const normalized = normalizeCustomApiUrl(trimmed);
      if (!normalized) {
        hintNode.className = 'jc-help warn';
        hintNode.textContent =
          '유효한 http:// 또는 https:// URL을 입력하세요. (예: http://localhost:11434/v1/systemone)';
      } else {
        hintNode.className = 'jc-help ok';
        hintNode.textContent = `실제 요청 URL: ${normalized}`;
      }
    };

    // 1. API Provider, Key & Decision Model
    const keyHelp = el('p', {
      className: 'jc-help',
      text: formatKeyHelp(draft.apiProvider),
    });

    const keyLabel = el('label', { text: initialMeta.keyLabel });
    const keyInput = el('input', {
      className: 'jc-input',
      type: showKey ? 'text' : 'password',
      value: getKeyValue(draft.apiProvider),
      placeholder: initialMeta.keyPlaceholder,
      onInput: (e) => {
        uiKeyDrafts[draft.apiProvider] = e.target.value;
      },
    });

    const resolvedUrlHint = el('p', { className: 'jc-help' });
    updateResolvedUrlHint(draft.customApiUrl, resolvedUrlHint);

    const customUrlInput = el('input', {
      className: 'jc-input',
      type: 'text',
      value: draft.customApiUrl,
      placeholder: 'http://localhost:11434/v1/systemone 또는 https://ollama.com/v1/systemone',
      onInput: (e) => {
        draft.customApiUrl = e.target.value;
        uiCustomUrlDraft = e.target.value;
        updateResolvedUrlHint(e.target.value, resolvedUrlHint);
      },
    });

    const customModelInput = el('input', {
      className: 'jc-input',
      type: 'text',
      value: draft.customModel,
      placeholder: '예: clef-flash, clef, clef:cloud, nimble, tev1',
      onInput: (e) => {
        draft.customModel = e.target.value;
        uiCustomModelDraft = e.target.value;
      },
    });

    const customSection = el(
      'div',
      {
        className: draft.apiProvider === 'custom' ? '' : 'jc-hidden',
        style: 'display: flex; flex-direction: column; gap: 10px;',
      },
      [
        el('div', { className: 'jc-preset-row' }, [
          el('span', { className: 'jc-preset-label', text: '빠른 프리셋:' }),
          ...CUSTOM_PROVIDER_PRESETS.map((preset) =>
            el('button', {
              className: 'jc-btn small',
              type: 'button',
              text: preset.label,
              onClick: () => {
                draft.customApiUrl = preset.url;
                draft.customModel = preset.model;
                uiCustomUrlDraft = preset.url;
                uiCustomModelDraft = preset.model;
                customUrlInput.value = preset.url;
                customModelInput.value = preset.model;
                if (!preset.requiresKey) {
                  uiKeyDrafts.custom = '';
                  keyInput.value = '';
                }
                updateResolvedUrlHint(preset.url, resolvedUrlHint);
              },
            })
          ),
        ]),
        el('div', { className: 'jc-grid' }, [
          el('div', { className: 'jc-field' }, [
            el('label', { text: '커스텀 엔드포인트 URL (System One 호환)' }),
            customUrlInput,
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '판단 모델명 (필수)' }),
            customModelInput,
          ]),
        ]),
        resolvedUrlHint,
      ]
    );

    const defaultModelInput = el('input', {
      className: 'jc-input',
      type: 'text',
      value: initialMeta.defaultModel,
      disabled: true,
    });

    const pinnedModelInput = el('input', {
      className: 'jc-input',
      type: 'text',
      value: draft.pinnedModel,
      placeholder: initialMeta.pinnedPlaceholder,
      onInput: (e) => {
        draft.pinnedModel = e.target.value;
      },
    });

    const standardModelSection = el(
      'div',
      { className: `jc-grid ${draft.apiProvider === 'custom' ? 'jc-hidden' : ''}` },
      [
        el('div', { className: 'jc-field' }, [
          el('label', { text: '자동 등록 기본 모델 (읽기 전용)' }),
          defaultModelInput,
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '모델 버전 고정 (선택 · 비우면 최신 자동 추적)' }),
          pinnedModelInput,
        ]),
      ]
    );

    const saveKeyBtn = el('button', {
      className: 'jc-btn primary',
      type: 'button',
      text: initialMeta.saveButtonText,
      onClick: async () => {
        const targetProvider = draft.apiProvider;
        const meta = getProviderMeta(targetProvider);
        if (targetProvider === 'custom') {
          const normalizedUrl = normalizeCustomApiUrl(draft.customApiUrl);
          if (!normalizedUrl) {
            setStatus('err', '커스텀 API URL이 비어 있거나 올바르지 않습니다. (http:// 또는 https://)');
            await render();
            return;
          }
          if (!String(draft.customModel || '').trim()) {
            setStatus('err', '커스텀 판단 모델명을 입력해 주세요. (예: clef-flash 또는 clef)');
            await render();
            return;
          }
        }
        await controller.saveApiKey(keyInput.value, targetProvider);
        delete uiKeyDrafts[targetProvider];
        uiProvider = targetProvider;
        if (targetProvider === 'custom') {
          await controller.saveSettings({
            ...settings,
            apiProvider: 'custom',
            customApiUrl: draft.customApiUrl.trim(),
            customModel: draft.customModel.trim(),
          });
          if (controller.getDiagnosticStatus?.().lastSettingsWriteFailed) {
            setStatus('err', 'API 키는 저장했으나 설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
          } else {
            uiCustomUrlDraft = null;
            uiCustomModelDraft = null;
            saveMutationEpoch += 1;
            setStatus(
              'ok',
              `커스텀 API(${draft.customModel.trim()} · ${normalizeCustomApiUrl(draft.customApiUrl)}) 설정을 저장했습니다.${keyInput.value.trim() ? ' (API 키 포함)' : ' (무인증 모드)'}`
            );
          }
        } else {
          let settingsFailed = false;
          if (targetProvider !== resolveApiProvider(settings)) {
            await controller.saveSettings({ ...settings, apiProvider: targetProvider });
            settingsFailed = Boolean(controller.getDiagnosticStatus?.().lastSettingsWriteFailed);
          }
          if (settingsFailed) {
            setStatus('err', 'API 키는 저장했으나 설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
          } else {
            saveMutationEpoch += 1;
            setStatus(
              'ok',
              keyInput.value.trim()
                ? `${meta.label} 키를 기기 로컬 저장소에 저장했습니다.`
                : `저장된 ${meta.label} 키를 삭제했습니다.`
            );
          }
        }
        await render();
      },
    });

    const providerSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          uiKeyDrafts[draft.apiProvider] = keyInput.value;
          const nextVal = e.target.value;
          draft.apiProvider =
            nextVal === 'typesafe' ? 'typesafe' : nextVal === 'custom' ? 'custom' : 'openrouter';
          uiProvider = draft.apiProvider;
          const meta = getProviderMeta(draft.apiProvider);
          keyLabel.textContent = meta.keyLabel;
          keyInput.placeholder = meta.keyPlaceholder;
          keyInput.value = getKeyValue(draft.apiProvider);
          keyHelp.textContent = formatKeyHelp(draft.apiProvider);
          saveKeyBtn.textContent = meta.saveButtonText;
          if (draft.apiProvider === 'custom') {
            customSection.classList.remove('jc-hidden');
            standardModelSection.classList.add('jc-hidden');
            updateResolvedUrlHint(draft.customApiUrl, resolvedUrlHint);
          } else {
            customSection.classList.add('jc-hidden');
            standardModelSection.classList.remove('jc-hidden');
            defaultModelInput.value = meta.defaultModel;
            pinnedModelInput.placeholder = meta.pinnedPlaceholder;
          }
        },
      },
      [
        el('option', {
          value: 'openrouter',
          text: `OpenRouter (${OPENROUTER_DECISIONS_URL})`,
        }),
        el('option', {
          value: 'typesafe',
          text: `TypeSafe 공식 API (${TYPESAFE_SYSTEMONE_URL})`,
        }),
        el('option', {
          value: 'custom',
          text: '커스텀 API (Ollama Clef 등 System One 호환)',
        }),
      ]
    );
    providerSelect.value = draft.apiProvider;

    const apiCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '1. API 공급자 · 키 & 판단 모델' }),
      keyHelp,
      el('div', { className: 'jc-grid' }, [
        el('div', { className: 'jc-field' }, [
          el('label', { text: '판단 API 공급자' }),
          providerSelect,
        ]),
        el('div', { className: 'jc-field' }, [keyLabel, keyInput]),
      ]),
      customSection,
      el('div', { className: 'jc-row' }, [
        el('div', { className: 'jc-header-actions' }, [
          saveKeyBtn,
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: showKey ? '숨기기' : '보기',
            onClick: async () => {
              uiKeyDrafts[draft.apiProvider] = keyInput.value;
              uiProvider = draft.apiProvider;
              showKey = !showKey;
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            disabled: testingConnection,
            text: testingConnection ? '테스트 중…' : '연결 테스트',
            onClick: async () => {
              const targetProvider = draft.apiProvider;
              const meta = getProviderMeta(targetProvider);
              const enteredKey = keyInput.value.trim();
              const testedCustomUrl = String(draft.customApiUrl || '').trim();
              const testedCustomModel = String(draft.customModel || '').trim();
              const testedTimeoutMs = draft.timeoutMs;
              const startSaveEpoch = saveMutationEpoch;
              uiKeyDrafts[targetProvider] = keyInput.value;
              uiProvider = targetProvider;
              if (targetProvider === 'custom') {
                uiCustomUrlDraft = draft.customApiUrl;
                uiCustomModelDraft = draft.customModel;
              }
              uiTimeoutDraft = testedTimeoutMs === undefined ? '' : testedTimeoutMs;
              testingConnection = true;
              setStatus('', `${meta.label} 연결을 확인하고 있습니다…`);
              await render();
              try {
                const keyToTest =
                  targetProvider === 'custom'
                    ? enteredKey
                    : enteredKey || apiKeys?.[targetProvider] || '';
                const res = await controller.testConnection(keyToTest, {
                  apiProvider: targetProvider,
                  pinnedModel: draft.pinnedModel,
                  customApiUrl: draft.customApiUrl,
                  customModel: draft.customModel,
                  timeoutMs: testedTimeoutMs,
                });
                if (res.ok) {
                  const [latestSettings, latestSavedKeyRaw] = await Promise.all([
                    controller.getSettings(),
                    controller.getApiKey(targetProvider),
                  ]);
                  const latestSavedProvider = resolveApiProvider(latestSettings);
                  const latestSavedKey = String(latestSavedKeyRaw || '').trim();
                  const isProviderUnsaved = targetProvider !== latestSavedProvider;
                  const usedSavedKeyFallback =
                    targetProvider !== 'custom' &&
                    enteredKey === '' &&
                    latestSavedKey !== '' &&
                    keyToTest === latestSavedKey;
                  const isKeyUnsaved =
                    targetProvider === 'custom'
                      ? enteredKey !== latestSavedKey
                      : enteredKey !== '' && enteredKey !== latestSavedKey;
                  const isCustomUnsaved =
                    targetProvider === 'custom' &&
                    (testedCustomUrl !== String(latestSettings.customApiUrl || '').trim() ||
                      testedCustomModel !== String(latestSettings.customModel || '').trim());
                  const effectiveTestedTimeoutMs = normalizeSettings({
                    settingsVersion: DEFAULT_SETTINGS.settingsVersion,
                    timeoutMs: testedTimeoutMs,
                  }).timeoutMs;
                  const latestSavedTimeoutMs = normalizeSettings({
                    settingsVersion: DEFAULT_SETTINGS.settingsVersion,
                    timeoutMs: latestSettings.timeoutMs,
                  }).timeoutMs;
                  const isTimeoutUnsaved = effectiveTestedTimeoutMs !== latestSavedTimeoutMs;
                  const hasUnsavedConfig =
                    isProviderUnsaved || isKeyUnsaved || isCustomUnsaved || isTimeoutUnsaved;
                  if (saveMutationEpoch !== startSaveEpoch && hasUnsavedConfig) {
                    return;
                  }
                  const saveReminder = !hasUnsavedConfig
                    ? ''
                    : isKeyUnsaved && isTimeoutUnsaved
                      ? ` · 아직 저장되지 않았습니다 — '${meta.saveButtonText}'과 아래 '설정 저장' 버튼을 모두 눌러야 API 키와 타임아웃이 실제 요청에 적용됩니다.`
                      : !isKeyUnsaved && isTimeoutUnsaved
                        ? usedSavedKeyFallback
                          ? isProviderUnsaved
                            ? ` · 저장된 키로 연결되었으나 공급자 선택과 타임아웃은 아직 저장되지 않았습니다 — 아래 '설정 저장' 버튼을 눌러 적용하세요 (빈 입력창에서 '${meta.saveButtonText}'을 누르면 저장된 키가 삭제됩니다).`
                            : ` · 저장된 키로 연결되었으나 타임아웃 변경은 아직 저장되지 않았습니다 — 아래 '설정 저장' 버튼을 눌러 적용하세요 (빈 입력창에서 '${meta.saveButtonText}'을 누르면 저장된 키가 삭제됩니다).`
                          : ` · 타임아웃 등 설정 변경이 아직 저장되지 않았습니다 — 아래 '설정 저장' 버튼을 눌러야 실제 요청에 적용됩니다.`
                        : usedSavedKeyFallback && isProviderUnsaved && !isKeyUnsaved
                          ? ` · 저장된 키로 연결되었으나 공급자 선택은 아직 저장되지 않았습니다 — 아래 '설정 저장' 버튼을 눌러 적용하세요 (빈 입력창에서 '${meta.saveButtonText}'을 누르면 저장된 키가 삭제됩니다).`
                          : ` · 아직 저장되지 않았습니다 — '${meta.saveButtonText}' 버튼을 눌러야 실제 요청에 적용됩니다.`;
                  const costOrTok =
                    targetProvider === 'custom' && !(res.usage?.costUsd > 0)
                      ? `입력 ${res.usage?.inputTokens || 0} tok`
                      : `비용: ${formatUsd(res.usage?.costUsd)}`;
                  setStatus(
                    'ok',
                    `${meta.label} 연결 성공 · 모델: ${res.resolvedModel} · 지연: ${res.latencyMs}ms · ${costOrTok}${saveReminder}`
                  );
                } else if (saveMutationEpoch === startSaveEpoch) {
                  setStatus('err', `${meta.label} 연결 실패 (${res.reason}): ${res.error}`);
                }
              } finally {
                testingConnection = false;
                await render();
              }
            },
          }),
        ]),
      ]),
      standardModelSection,
    ]);
    frag.appendChild(apiCard);

    // 2. Prompt Rebuild Settings
    const enabledCheck = el('input', {
      type: 'checkbox',
      checked: draft.enabled,
      onChange: (e) => {
        draft.enabled = e.target.checked;
      },
    });
    const historyMinKeepInput = el('input', {
      className: 'jc-input',
      type: 'number',
      min: HISTORY_CUTOFF_MIN_KEEP_MIN,
      max: HISTORY_CUTOFF_MIN_KEEP_MAX,
      step: 1,
      value: draft.historyCutoffMinKeepMessages,
      disabled: draft.historyCutoffEnabled === false,
      onInput: (e) => {
        draft.historyCutoffMinKeepMessages = parseOptNum(e.target.value);
      },
    });
    const historyCheck = el('input', {
      type: 'checkbox',
      checked: draft.historyCutoffEnabled !== false,
      onChange: (e) => {
        draft.historyCutoffEnabled = e.target.checked;
        historyMinKeepInput.disabled = !e.target.checked;
      },
    });
    const loreHintCheck = el('input', {
      type: 'checkbox',
      checked: draft.useLorebookHints,
      onChange: (e) => {
        draft.useLorebookHints = e.target.checked;
      },
    });
    const dynamicLorebookCheck = el('input', {
      type: 'checkbox',
      checked: draft.dynamicLorebookIsolation !== false,
      onChange: (e) => {
        draft.dynamicLorebookIsolation = e.target.checked;
      },
    });
    const lorebookPoolCheck = el('input', {
      type: 'checkbox',
      checked: draft.lorebookPoolEnabled !== false,
      onChange: (e) => {
        draft.lorebookPoolEnabled = e.target.checked;
      },
    });
    const blueprintCheck = el('input', {
      type: 'checkbox',
      checked: draft.blueprintReuseEnabled,
      onChange: (e) => {
        draft.blueprintReuseEnabled = e.target.checked;
      },
    });
    const telemetryCheck = el('input', {
      type: 'checkbox',
      checked: draft.serverCacheTelemetry !== false,
      onChange: (e) => {
        draft.serverCacheTelemetry = e.target.checked;
      },
    });
    const autoUploadCheck = el('input', {
      type: 'checkbox',
      checked: draft.autoUploadLogs === true,
      onChange: (e) => {
        draft.autoUploadLogs = e.target.checked;
      },
    });
    const badgeCheck = el('input', {
      type: 'checkbox',
      checked: draft.showResponseBadge !== false,
      onChange: (e) => {
        draft.showResponseBadge = e.target.checked;
      },
    });

    const insertSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          draft.insertPosition = e.target.value;
        },
      },
      [
        el('option', { value: 'before_last_user', text: '최신 사용자 입력 직전 (별도 참고 블럭 · 권장)' }),
        el('option', { value: 'after_last_user', text: '최신 사용자 입력 직후 (별도 참고 블럭)' }),
        el('option', { value: 'append_last_user', text: '최신 사용자 메시지 본문 말미에 합치기' }),
      ]
    );
    insertSelect.value = draft.insertPosition;

    const promotionSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          draft.preChatSystemPromotion = e.target.value;
        },
      },
      [
        el('option', {
          value: 'smart',
          text: '스마트 승격 — 대화쌍 외 정적·로어북 user 블럭을 system으로 (권장)',
        }),
        el('option', {
          value: 'all_prechat',
          text: '전체 preChat user 승격 (OOC 대화쌍 포함)',
        }),
        el('option', {
          value: 'off',
          text: '끄기 (프리셋 원본 Role 그대로 유지)',
        }),
      ]
    );
    promotionSelect.value = draft.preChatSystemPromotion || 'smart';

    const hoistCheck = el('input', {
      type: 'checkbox',
      checked: draft.hoistSystemPreChat !== false,
      onChange: (e) => {
        draft.hoistSystemPreChat = e.target.checked;
      },
    });

    const tailOptCheck = el('input', {
      type: 'checkbox',
      checked: draft.tailOptimizationEnabled !== false,
      onChange: (e) => {
        draft.tailOptimizationEnabled = e.target.checked;
      },
    });

    const adaptiveRefineCheck = el('input', {
      type: 'checkbox',
      checked: draft.adaptiveTailRefinement !== false,
      onChange: (e) => {
        draft.adaptiveTailRefinement = e.target.checked;
      },
    });

    const maxCallsSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          draft.maxJevCallsPerTurn = Number(e.target.value) || 3;
        },
      },
      [
        el('option', { value: '3', text: '최대 3회 (배치 설계 + 디프 판정 + 비대 꼬리 정제 · 권장)' }),
        el('option', { value: '2', text: '최대 2회 (배치 설계 + 디프 판정)' }),
        el('option', { value: '1', text: '최대 1회 (최소 지연 · 기본 디프 판정 우선)' }),
      ]
    );
    maxCallsSelect.value = String(draft.maxJevCallsPerTurn || 3);

    const rebuildCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '2. 송신 전문 재구성 설정' }),
      el('label', { className: 'jc-check' }, [enabledCheck, 'Jevcache 활성화 (메인 모델 요청 캐싱 최적화)']),
      el('label', { className: 'jc-check' }, [
        historyCheck,
        '컨텍스트 한도에 가까워지면 최근 대화 약 20%부터 다시 누적 (저장된 대화는 유지)',
      ]),
      el('div', { className: 'jc-field', style: 'margin-left: 24px;' }, [
        el('label', {
          text: `대화 정리 후 최소 유지 과거 메시지 수 (${HISTORY_CUTOFF_MIN_KEEP_MIN}~${HISTORY_CUTOFF_MIN_KEEP_MAX} · 기본 ${HISTORY_CUTOFF_MIN_KEEP_MESSAGES} ≈ 4턴)`,
        }),
        historyMinKeepInput,
        el('p', {
          className: 'jc-help',
          text: '대화 정리(컷오프) 후 최소한 이 개수만큼 최근 과거 메시지를 남깁니다(기본 8 = 유저·어시스턴트 약 4턴, 챕터형 프리셋은 절반 적용). 변경 사항은 기존 캐시를 보호하기 위해 이미 고정된 기준점은 유지한 채 다음 새 정리·롤오버부터 적용되며, 기본값(8)에서는 짧은 3회 연속 슬라이딩 창 최적화 시 최소 4개가 유지될 수 있습니다.',
        }),
      ]),
      el('label', { className: 'jc-check' }, [
        blueprintCheck,
        '3턴 변동 청사진 학습·재사용 (확정된 상습 변동 슬롯은 Jev 호출 0회)',
      ]),
      el('label', { className: 'jc-check' }, [loreHintCheck, '활성 로어북 이름 힌트 수집 (출처 라벨 정확도 향상)']),
      el('label', { className: 'jc-check' }, [
        dynamicLorebookCheck,
        '동적 로어북 3-Tier 격리 (현재 턴에 활성화된 항목만 후미 적용 · Jev 호출 0회)',
      ]),
      el('label', { className: 'jc-check' }, [
        lorebookPoolCheck,
        '반복 대형 동적 로어북 콘텐츠 풀 승격 (2회 이상 발동 시 캐시 풀에 동결 · 참조 태그 재사용)',
      ]),
      el('label', { className: 'jc-check' }, [
        telemetryCheck,
        'LLM 응답 실측 캐시율 자동 기록 (fetchLogs 권한으로 캐시토큰·총토큰·비용 기록)',
      ]),
      el('label', { className: 'jc-check' }, [
        autoUploadCheck,
        '저캐싱 자동 로그 송신 (프리픽스 < 80% 또는 서버 캐싱 < 60% 시 자동 송신)',
      ]),
      el('p', {
        className: 'jc-help',
        text: '기본값은 꺼짐입니다. 진단 로그 기록 중 프리픽스 일치율이 80% 미만이거나 첫 턴 이후 서버 캐시 적중률이 60% 미만일 때만 마스킹된 진단 로그를 송신합니다. 대화 원문과 API 키는 보내지 않으며, 채팅은 송신을 기다리지 않습니다.',
      }),
      el('label', { className: 'jc-check' }, [
        badgeCheck,
        '응답 좌측 하단에 [JC] 캐싱율 알림 박스 표시 (PC 한 줄 · 모바일 5초 자동표시 후 [JC] 터치 토글 · 대화 원문 미변경)',
      ]),
      el('div', { className: 'jc-field' }, [
        el('label', { text: '변경 자료 블럭 삽입 위치' }),
        insertSelect,
      ]),
      el('div', { className: 'jc-field', style: 'margin-top: 10px;' }, [
        el('label', { text: '동결 프리픽스 Role 정규화 (systemInstruction 캐시 극대화)' }),
        promotionSelect,
        el('label', { className: 'jc-check', style: 'margin-top: 8px;' }, [
          hoistCheck,
          'preChat system 블럭을 최상단(#1)으로 모으기 (후처리 Role 되돌림 방지 · 권장)',
        ]),
        el('p', {
          className: 'jc-help',
          style: 'margin-top: 4px;',
          text: '프리셋 순서에 관계없이 대화 앞쪽(preChat)의 대형 세계관·로어북·압축 기록을 최상단 연속 system 구간으로 모아 프록시/Gemini systemInstruction 캐시(체크포인트 #1) 적중률을 극대화합니다. OOC 대화쌍·멀티모달 이미지·예시 대화·실제 채팅은 건드리지 않습니다.',
        }),
      ]),
      el('div', { className: 'jc-field', style: 'margin-top: 12px;' }, [
        el('label', { text: '후미 꼬리 최적화 & 다단계 Jev 파이프라인 (체크포인트 #2 데드존 돌파)' }),
        el('label', { className: 'jc-check', style: 'margin-top: 6px;' }, [
          tailOptCheck,
          '후미 블럭 Jev 자동 배치 최적화 (고정 후미 카드 승격 · 장기기억 동결/델타 분리 · 권장)',
        ]),
        el('label', { className: 'jc-check', style: 'margin-top: 4px;' }, [
          adaptiveRefineCheck,
          '적응형 델타 정제 패스 (꼬리 비대 시 자동 축약 · 장기기억은 절대 삭제 금지)',
        ]),
        el('div', { className: 'jc-field', style: 'margin-top: 8px;' }, [
          el('label', { text: '턴당 최대 Jev 호출 수 (1~3회)' }),
          maxCallsSelect,
        ]),
        el('p', {
          className: 'jc-help',
          style: 'margin-top: 4px;',
          text: '대화 뒤에 붙어 밀려나는 정적 카드와 대형 장기기억을 Jev 1차 판정으로 동결 프리픽스에 안전하게 배치하고, 매 턴 새로 추가된 기억 단락만 꼬리 델타로 분리해 암시적 캐시 체크포인트 #2(2,049토큰 데드존) 적중률을 끌어올립니다. 장기기억 내용은 용량이 커져도 삭제하지 않고 원문을 보존합니다.',
        }),
      ]),
    ]);
    frag.appendChild(rebuildCard);

    // 3. Auto Epoch Reset & Break-Even Controls
    const tailPlanSummaryLine =
      currentScopeInfo &&
      ((currentScopeInfo.hoistedTailSlots || 0) > 0 || (currentScopeInfo.frozenMemorySlots || 0) > 0)
        ? `후미 배치 최적화 활성: 고정 후미 카드 승격 ${currentScopeInfo.hoistedTailSlots || 0}개 · 장기기억 동결/델타 분리 ${currentScopeInfo.frozenMemorySlots || 0}개`
        : null;

    const lorebookPoolSummaryLine =
      currentScopeInfo && (currentScopeInfo.lorebookPoolEntries || 0) > 0
        ? `동적 로어북 풀 활성: ${currentScopeInfo.lorebookPoolEntries}개 항목 · 약 ${(currentScopeInfo.lorebookPoolTokens || 0).toLocaleString()} 토큰 동결 중`
        : null;

    const blueprintSummaryLine =
      currentScopeInfo && currentScopeInfo.blueprintSlotCount > 0
        ? `학습된 청사진 슬롯 ${currentScopeInfo.blueprintSlotCount}개 (관측 ${currentScopeInfo.turnsTracked}턴): ` +
          currentScopeInfo.blueprintSlots
            .map(
              (s) =>
                `${s.positionLabel}→${s.action === 'ignore_keep_frozen' ? '무시' : s.boundaryLevel}(${s.learnedFromTurns >= 3 ? `확정·재사용 ${s.hitCount}회` : `${s.learnedFromTurns}/3턴 학습중`})`
            )
            .join(' · ')
        : null;

    const rebaseCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '3. 자동 리베이스(Epoch Reset) 손익분기 제어' }),
      el('p', {
        className: 'jc-help',
        text: currentScopeInfo
          ? `현재 채팅(${currentScopeInfo.scopeKey}): 동결 ${currentScopeInfo.frozenTurnCount}턴 · 누적 델타 약 ${currentScopeInfo.totalDeltaTokens.toLocaleString()} 토큰`
          : '현재 채팅에 저장된 캐시 기준점이 아직 없습니다 (다음 전송 시 자동 생성).',
      }),
      tailPlanSummaryLine ? el('p', { className: 'jc-help', text: tailPlanSummaryLine }) : null,
      lorebookPoolSummaryLine ? el('p', { className: 'jc-help', text: lorebookPoolSummaryLine }) : null,
      blueprintSummaryLine ? el('p', { className: 'jc-help', text: blueprintSummaryLine }) : null,
      el('div', { className: 'jc-grid' }, [
        el('div', { className: 'jc-field' }, [
          el('label', { text: '프리픽스 변경 비율 상한 (%)' }),
          el('input', {
            className: 'jc-input',
            type: 'number',
            min: 5,
            max: 95,
            step: 5,
            value: Math.round(draft.maxChangeRatio * 100),
            onInput: (e) => {
              draft.maxChangeRatio = parseOptNum(e.target.value, 100);
            },
          }),
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '누적 델타 토큰 상한' }),
          el('input', {
            className: 'jc-input',
            type: 'number',
            min: 500,
            max: 200000,
            step: 500,
            value: draft.maxDeltaTokens,
            onInput: (e) => {
              draft.maxDeltaTokens = parseOptNum(e.target.value);
            },
          }),
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '최대 연속 동결 턴 수' }),
          el('input', {
            className: 'jc-input',
            type: 'number',
            min: 1,
            max: 200,
            step: 1,
            value: draft.maxFrozenTurns,
            onInput: (e) => {
              draft.maxFrozenTurns = parseOptNum(e.target.value);
            },
          }),
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '비활성 TTL 만료 리베이스 (초 · 0=끔)' }),
          el('input', {
            className: 'jc-input',
            type: 'number',
            min: 0,
            max: 86400,
            step: 60,
            value: draft.implicitTtlSeconds,
            onInput: (e) => {
              draft.implicitTtlSeconds = parseOptNum(e.target.value);
            },
          }),
        ]),
      ]),
      el('details', { className: 'jc-details' }, [
        el('summary', { text: '고급 설정 (판단 모델 타임아웃 및 신뢰도 임계값)' }),
        el('div', { className: 'jc-grid', style: 'margin-top: 10px;' }, [
          el('div', { className: 'jc-field' }, [
            el('label', { text: '요청 타임아웃 (ms · 기본 10000, 로컬/커스텀 프로바이더 안정성 확보)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 1000,
              max: 30000,
              step: 500,
              value: draft.timeoutMs ?? '',
              onInput: (e) => {
                const rawVal = String(e.target.value ?? '');
                draft.timeoutMs = parseOptNum(rawVal);
                uiTimeoutDraft = rawVal.trim() === '' ? '' : draft.timeoutMs;
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: 'Action 신뢰도 임계값 (0.1~0.99)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 0.1,
              max: 0.99,
              step: 0.05,
              value: draft.actionConfidenceThreshold,
              onInput: (e) => {
                draft.actionConfidenceThreshold = parseOptNum(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: 'Boundary 신뢰도 임계값 (0.1~0.99)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 0.1,
              max: 0.99,
              step: 0.05,
              value: draft.boundaryConfidenceThreshold,
              onInput: (e) => {
                draft.boundaryConfidenceThreshold = parseOptNum(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '상충 경고 확률 임계값 (0.1~0.99)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 0.1,
              max: 0.99,
              step: 0.05,
              value: draft.contradictionWarningThreshold,
              onInput: (e) => {
                draft.contradictionWarningThreshold = parseOptNum(e.target.value);
              },
            }),
          ]),
          ...[
            ['lorebookPoolMinTokens', '로어북 풀 최소 토큰', 100, 8000, 100],
            ['maxLorebookPoolTokens', '로어북 풀 최대 누적 토큰', 1000, 100000, 1000],
            ['maxLorebookPoolEntries', '로어북 풀 최대 항목 수', 1, 256, 1],
          ].map(([field, label, min, max, step]) =>
            el('div', { className: 'jc-field' }, [
              el('label', { text: `${label} (${min}~${max})` }),
              el('input', {
                className: 'jc-input',
                type: 'number',
                min,
                max,
                step,
                value: draft[field],
                onInput: (e) => {
                  draft[field] = parseOptNum(e.target.value);
                },
              }),
            ])
          ),
        ]),
      ]),
      el('div', { className: 'jc-row' }, [
        el('div', { className: 'jc-header-actions' }, [
          el('button', {
            className: 'jc-btn primary',
            type: 'button',
            text: '설정 저장',
            onClick: async () => {
              if (draft.apiProvider === 'custom') {
                if (!normalizeCustomApiUrl(draft.customApiUrl)) {
                  setStatus('err', '커스텀 API URL이 비어 있거나 올바르지 않습니다. (http:// 또는 https://)');
                  await render();
                  return;
                }
                if (!String(draft.customModel || '').trim()) {
                  setStatus('err', '커스텀 판단 모델명을 입력해 주세요. (예: clef-flash 또는 clef)');
                  await render();
                  return;
                }
              }
              await controller.saveSettings(draft);
              if (controller.getDiagnosticStatus?.().lastSettingsWriteFailed) {
                setStatus('err', '설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
              } else {
                uiProvider = resolveApiProvider(draft);
                uiCustomUrlDraft = null;
                uiCustomModelDraft = null;
                uiTimeoutDraft = null;
                saveMutationEpoch += 1;
                setStatus('ok', '설정을 저장했습니다.');
              }
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '추천 설정 초기화 (300K/60K)',
            onClick: async () => {
              const {
                enabled,
                apiProvider,
                model,
                pinnedModel,
                customApiUrl,
                customModel,
                serverCacheTelemetry,
                showResponseBadge,
                debugLogging,
                autoUploadLogs,
              } = settings;
              await controller.saveSettings({
                ...DEFAULT_SETTINGS,
                ...RECOMMENDED_300K_SETTINGS,
                historyCutoffEnabled: settings.historyCutoffEnabled,
                historyCutoffMinKeepMessages: settings.historyCutoffMinKeepMessages,
                enabled,
                apiProvider,
                model,
                pinnedModel,
                customApiUrl,
                customModel,
                serverCacheTelemetry,
                showResponseBadge,
                debugLogging,
                autoUploadLogs,
              });
              if (controller.getDiagnosticStatus?.().lastSettingsWriteFailed) {
                setStatus('err', '추천 설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
              } else {
                uiProvider = apiProvider;
                uiCustomUrlDraft = null;
                uiCustomModelDraft = null;
                uiTimeoutDraft = null;
                setStatus(
                  'ok',
                  '300K 입력 · 60K 출력 추천 설정으로 초기화했습니다. (TTL 1시간 · 델타 28k · 최대 24턴 · 로어북 풀 64k, API 키·프로바이더 유지)'
                );
              }
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '기본값 복원',
            onClick: async () => {
              await controller.saveSettings(DEFAULT_SETTINGS);
              if (controller.getDiagnosticStatus?.().lastSettingsWriteFailed) {
                setStatus('err', '기본값 복원 설정 저장에 실패했습니다 (플러그인 저장소 쓰기 오류).');
              } else {
                uiProvider = DEFAULT_SETTINGS.apiProvider;
                uiCustomUrlDraft = null;
                uiCustomModelDraft = null;
                uiTimeoutDraft = null;
                setStatus('warn', '설정을 기본값으로 복원했습니다. (API 키는 유지됩니다)');
              }
              await render();
            },
          }),
        ]),
        el('button', {
          className: 'jc-btn danger',
          type: 'button',
          text: '전체 채팅 기준점 초기화',
          onClick: () =>
            openConfirmModal({
              title: '전체 채팅 기준점 초기화 확인',
              message:
                '저장된 모든 채팅의 캐시 기준점을 초기화할까요? 모든 채팅방의 기존 프리픽스 캐시가 초기화됩니다.',
              confirmText: '전체 초기화',
              onConfirm: resetAllScopes,
            }),
        }),
      ]),
    ]);
    frag.appendChild(rebaseCard);

    return frag;
  }

  function buildStatsTab(stats) {
    const avgLatency =
      stats.jevCalls > 0 ? Math.round(stats.jevTotalLatencyMs / stats.jevCalls) : 0;
    const fastRate =
      stats.totalRequests > 0
        ? Math.round((stats.fastPathSkips / stats.totalRequests) * 100)
        : 0;
    const teleStatus = controller.getTelemetryStatus?.() || { permissionState: 'unavailable', enabled: false };
    const cumHitPct =
      stats.serverPromptTokens > 0
        ? `${((stats.serverCachedTokens * 100) / stats.serverPromptTokens).toFixed(1)}%`
        : '미측정';
    const lastHitText =
      stats.lastServerEvidence === 'reported' && Number.isFinite(stats.lastServerHitPct)
        ? `${stats.lastServerHitPct.toFixed(1)}%`
        : '미측정';
    const isLastTurnFetchBodyUnavailable =
      stats.lastServerEvidence === 'unavailable' &&
      stats.lastServerUnavailableReason === 'fetch_body_unavailable';
    const showFetchBodyUnavailableNotice =
      isLastTurnFetchBodyUnavailable ||
      Boolean(
        teleStatus.enabled &&
          teleStatus.permissionState === 'granted' &&
          teleStatus.lastScanReason === 'fetch_body_unavailable'
      );
    const lastTokSub =
      stats.lastServerEvidence === 'reported' &&
      Number.isSafeInteger(stats.lastServerCachedTokens) &&
      Number.isSafeInteger(stats.lastServerPromptTokens)
        ? `캐시토큰 ${stats.lastServerCachedTokens.toLocaleString()}t / 총토큰 ${stats.lastServerPromptTokens.toLocaleString()}t`
        : Number.isSafeInteger(stats.lastServerPromptTokens) && stats.lastServerPromptTokens > 0
          ? `캐시토큰 - / 총토큰 ${stats.lastServerPromptTokens.toLocaleString()}t${stats.lastServerModel ? ` · ${stats.lastServerModel}` : ''}`
          : stats.lastServerModel
            ? `최근 모델: ${stats.lastServerModel}`
            : isLastTurnFetchBodyUnavailable
              ? '요청 본문 미노출 환경 (실측 불가)'
              : '실측 이력 없음';
    const domPermLabel =
      teleStatus.domPermissionState === 'granted'
        ? '채팅 배지(mainDom) 실시간 표시 활성'
        : teleStatus.domPermissionState === 'denied'
          ? '채팅 배지(mainDom) 권한 거부됨 · 배지 미표시'
          : teleStatus.domPermissionState === 'prompt'
            ? '채팅 배지(mainDom) 권한 필요'
            : '채팅 배지(mainDom) 미지원 · 배지 미표시';
    const permLabel =
      teleStatus.permissionState === 'granted'
        ? `응답 로그(fetchLogs) 허용됨 · ${domPermLabel}`
        : teleStatus.permissionState === 'denied'
          ? `응답 로그 권한 거부됨 · ${domPermLabel}`
          : teleStatus.permissionState === 'prompt'
            ? `응답 로그 권한 필요 · ${domPermLabel}`
            : `getFetchLogs 미지원 · ${domPermLabel}`;

    const frag = document.createDocumentFragment();
    frag.appendChild(
      el('section', { className: 'jc-card' }, [
        el('div', { className: 'jc-row' }, [
          el('h2', { text: '실제 서버 캐시 실측 (response.cache_usage)' }),
          el('div', { className: 'jc-header-actions' }, [
            teleStatus.domPermissionState &&
            teleStatus.domPermissionState !== 'granted' &&
            teleStatus.domPermissionState !== 'unavailable'
              ? el('button', {
                  className: 'jc-btn',
                  type: 'button',
                  text: '배지 DOM 권한 허용',
                  onClick: async () => {
                    const ok = await controller.requestDomBadgePermission?.();
                    setStatus(
                      ok ? 'ok' : 'warn',
                      ok
                        ? '채팅 하단 [JC] 실시간 배지 표시가 활성화되었습니다.'
                        : 'mainDom 권한을 사용할 수 없어 [JC] 배지가 표시되지 않습니다.'
                    );
                    await render();
                  },
                })
              : null,
            teleStatus.permissionState !== 'unavailable'
              ? el('button', {
                  className: teleStatus.permissionState === 'granted' ? 'jc-btn' : 'jc-btn primary',
                  type: 'button',
                  text: teleStatus.permissionState === 'granted' ? '지금 스캔' : '권한 허용 · 지금 스캔',
                  onClick: async () => {
                    if (teleStatus.permissionState !== 'granted') {
                      const ok = await controller.requestFetchLogsPermission?.();
                      if (!ok) {
                        setStatus('warn', 'fetchLogs 권한이 거부되었습니다. 로컬 프리픽스 진단은 계속 동작합니다.');
                        await render();
                        return;
                      }
                    }
                    const res = await controller.scanServerCacheNow?.();
                    if (res?.matched > 0) {
                      setStatus('ok', `실측 서버 캐시 응답 ${res.matched}건을 기록했습니다.`);
                    } else if (res?.reason === 'fetch_body_unavailable') {
                      setStatus('warn', '요청 본문이 노출되지 않아 서버 캐시 사용량을 실측할 수 없습니다.');
                    } else {
                      setStatus('warn', `새로 기록할 서버 캐시 응답이 없습니다 (${res?.reason || 'none'}).`);
                    }
                    await render();
                  },
                })
              : null,
          ]),
        ]),
        el('p', {
          className: `jc-help ${teleStatus.permissionState === 'granted' ? 'ok' : 'warn'}`,
          text: permLabel,
        }),
        showFetchBodyUnavailableNotice
          ? el('p', {
              className: 'jc-help warn',
              text: '호스트 또는 플러그인 환경에서 요청 본문이 제공되지 않아 서버 캐시 사용량을 실측할 수 없습니다. 캐시 실패를 의미하지 않으며, 로컬 프리픽스 진단은 계속 동작합니다.',
            })
          : null,
        el('div', { className: 'jc-kpi-grid' }, [
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '누적 실측 캐싱율' }),
            el('span', { className: 'jc-kpi-val', text: cumHitPct }),
            el('span', {
              className: 'jc-kpi-sub',
              text: `실측 ${stats.serverUsageCount || 0}회 · 캐시 ${Number(stats.serverCachedTokens || 0).toLocaleString()}t / 총 ${Number(stats.serverPromptTokens || 0).toLocaleString()}t`,
            }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '최근 턴 실측 캐싱율' }),
            el('span', { className: 'jc-kpi-val', text: lastHitText }),
            el('span', { className: 'jc-kpi-sub', text: lastTokSub }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '최근 LLM 모델 / 캐시 기록' }),
            el('span', { className: 'jc-kpi-val', text: stats.lastServerModel || '-' }),
            el('span', {
              className: 'jc-kpi-sub',
              text:
                (stats.serverCacheWriteTokens || 0) > 0
                  ? `누적 캐시 쓰기 ${Number(stats.serverCacheWriteTokens).toLocaleString()}t`
                  : stats.lastServerCostUsd != null
                    ? `최근 요청 요금 ${formatUsd(stats.lastServerCostUsd)}`
                    : '서버 응답 usage 기준',
            }),
          ]),
        ]),
      ])
    );

    frag.appendChild(
      el('section', { className: 'jc-card' }, [
        el('div', { className: 'jc-row' }, [
          el('h2', { text: 'Jev usage.cost 및 캐시 유지 통계' }),
          el('button', {
            className: 'jc-btn danger',
            type: 'button',
            text: '통계 초기화',
            onClick: async () => {
              await controller.resetStats();
              setStatus('warn', '통계를 초기화했습니다.');
              await render();
            },
          }),
        ]),
        el('div', { className: 'jc-kpi-grid' }, [
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '누적 Jev 비용 (usage.cost)' }),
            el('span', { className: 'jc-kpi-val', text: formatUsd(stats.jevCostUsd) }),
            el('span', {
              className: 'jc-kpi-sub',
              text: `입력 ${Number(stats.jevInputTokens || 0).toLocaleString()} tok · 출력 무료`,
            }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: 'Jev 호출 / 오류' }),
            el('span', { className: 'jc-kpi-val', text: `${stats.jevCalls} / ${stats.jevErrors}` }),
            el('span', { className: 'jc-kpi-sub', text: `평균 지연 ${avgLatency}ms` }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: 'Fast Path 스킵 (Jev 0회)' }),
            el('span', { className: 'jc-kpi-val', text: `${stats.fastPathSkips} (${fastRate}%)` }),
            el('span', { className: 'jc-kpi-sub', text: `전체 처리 요청 ${stats.totalRequests}회` }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '청사진 재사용 (Jev 0회)' }),
            el('span', { className: 'jc-kpi-val', text: `${stats.blueprintReuseHits || 0}회` }),
            el('span', { className: 'jc-kpi-sub', text: '3턴 학습 완료 슬롯 즉시 적용' }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '프리픽스 바이트 유지' }),
            el('span', { className: 'jc-kpi-val', text: `${stats.prefixKeptCount}회` }),
            el('span', {
              className: 'jc-kpi-sub',
              text: `자동 리베이스 ${stats.autoRebaseCount} · 수동 ${stats.manualRebaseCount}`,
            }),
          ]),
          el('div', { className: 'jc-kpi' }, [
            el('span', { className: 'jc-kpi-label', text: '재배치 블럭 / ref 중복 생략' }),
            el('span', {
              className: 'jc-kpi-val',
              text: `${stats.relocatedBlocksCount} / ${stats.refDeduplicatedCount}`,
            }),
            el('span', {
              className: 'jc-kpi-sub',
              text: stats.lastResolvedModel ? `최근 모델: ${stats.lastResolvedModel}` : '호출 이력 없음',
            }),
          ]),
        ]),
      ])
    );

    return frag;
  }

  function buildLogsTab(logs) {
    const copyFallback = el('div', { className: 'jc-hidden' });
    const list = el('div', { className: 'jc-log-list' });
    if (!logs || logs.length === 0) {
      list.appendChild(el('p', { className: 'jc-help', text: '기록된 진단 로그가 없습니다.' }));
    } else {
      for (const entry of logs) {
        const severity = String(entry?.severity || 'info');
        const sevClass =
          severity === 'error' || severity === 'warn'
            ? `jc-log-sev-${severity}`
            : 'jc-log-sev-info';
        list.appendChild(
          el('div', { className: 'jc-log-item' }, [
            el('div', { className: 'jc-log-head' }, [
              el('span', { className: sevClass, text: `[${severity.toUpperCase()}] ${entry?.event || ''}` }),
              el('span', { text: entry?.time || '' }),
            ]),
            entry?.details ? el('div', { text: JSON.stringify(entry.details) }) : null,
          ])
        );
      }
    }

    return el('section', { className: 'jc-card' }, [
      el('div', { className: 'jc-row' }, [
        el('h2', { text: '진단 로그 (민감정보 자동 마스킹 · 최근 80건)' }),
        el('div', { className: 'jc-header-actions' }, [
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '복사',
            onClick: async () => {
              const text = JSON.stringify(logs, null, 2);
              try {
                await navigator.clipboard.writeText(text);
                setStatus('ok', '마스킹된 로그를 클립보드에 복사했습니다.');
                await render();
              } catch {
                const box = document.createElement('textarea');
                box.className = 'jc-input';
                box.readOnly = true;
                box.value = text;
                box.style.cssText = 'width:100%;height:180px;font-size:13px;font-family:monospace;';
                copyFallback.className = '';
                copyFallback.replaceChildren(
                  el('p', {
                    className: 'jc-help warn',
                    style: 'margin-bottom:6px;',
                    text: '클립보드 권한이 제한되어 아래 상자에 로그를 열었습니다. 길게 눌러 전체 선택 후 복사하세요.',
                  }),
                  box
                );
                box.focus();
                box.select();
                try {
                  box.setSelectionRange(0, text.length);
                } catch {
                  // Ignore selection range errors on older WebViews
                }
              }
            },
          }),
          buildUploadButton(logs),
          el('button', {
            className: 'jc-btn danger',
            type: 'button',
            text: '비우기',
            onClick: async () => {
              await controller.clearLogs();
              setStatus('warn', '진단 로그를 비웠습니다.');
              await render();
            },
          }),
        ]),
      ]),
      copyFallback,
      list,
    ]);
  }

  return {
    open,
    isCurrent,
    cancelPending,
    render,
    setStatus,
    setUploadingLogs,
  };
}
