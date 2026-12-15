import {
  VERSION,
  DISPLAY_NAME,
  OPENROUTER_DECISIONS_URL,
  TYPESAFE_SYSTEMONE_URL,
  CUSTOM_PROVIDER_PRESETS,
  DEFAULT_SETTINGS,
  getDefaultModelForProvider,
  normalizeCustomApiUrl,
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
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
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

/**
 * @param {ReturnType<import('./main.js').createJevcacheController>} controller
 */
export function createSettingsUI(controller) {
  let activeTab = 'settings';
  let statusBanner = null; // { tone: 'ok'|'err'|'warn'|'', text: string }
  let testingConnection = false;
  let showKey = false;
  let uiProvider = null;
  let uiCustomUrlDraft = null;
  let uiCustomModelDraft = null;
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
  }

  async function render() {
    if (typeof document === 'undefined' || !document.body) return;
    ensureStyles();

    const [
      settings,
      openrouterApiKey,
      typesafeApiKey,
      customApiKey,
      storageKind,
      stats,
      logs,
      currentScopeInfo,
      hookStatus,
      diagStatus,
    ] = await Promise.all([
      controller.getSettings(),
      controller.getApiKey('openrouter'),
      controller.getApiKey('typesafe'),
      controller.getApiKey('custom'),
      controller.getLocalStorageKind(),
      controller.getStats(),
      controller.getLogs(),
      controller.getCurrentScopeSummary(),
      typeof controller.getHookStatus === 'function' ? controller.getHookStatus() : null,
      typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null,
    ]);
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

    document.body.textContent = '';

    const shell = el('div', { className: 'jc-shell' });

    // Header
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
        el('button', {
          className: 'jc-btn',
          type: 'button',
          text: '기준점 초기화',
          onClick: async () => {
            try {
              const res = await controller.manualResetCurrentScope();
              const diagAfter =
                typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null;
              if (res?.resetOk === false || diagAfter?.lastScopeDeleteFailed) {
                setStatus('err', `현재 채팅(${res?.scopeKey || '-'})의 캐시 기준점 삭제에 실패했습니다.`);
              } else {
                setStatus('ok', `현재 채팅(${res.scopeKey})의 캐시 기준점을 초기화했습니다.`);
              }
            } catch {
              setStatus('err', '현재 채팅의 캐시 기준점 초기화 중 저장소 오류가 발생했습니다.');
            }
            await render();
          },
        }),
        el('button', {
          className: 'jc-btn',
          type: 'button',
          text: '닫기',
          onClick: async () => {
            await controller.closePanel();
          },
        }),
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

    if (storageKind === 'memory') {
      body.appendChild(
        el('div', {
          className: 'jc-status warn',
          text: '주의: 영구 로컬 저장소(getLocalPluginStorage / safeLocalStorage)를 사용할 수 없어 메모리 임시 저장소로 동작 중입니다. API 키와 채팅 캐시 스냅샷은 페이지 새로고침 또는 RisuAI 재시작 시 초기화됩니다.',
        })
      );
    }

    if (
      diagStatus &&
      (diagStatus.pluginWriteFailureCount > 0 || diagStatus.localWriteFailureCount > 0)
    ) {
      body.appendChild(
        el('div', {
          className: 'jc-status warn',
          text: `저장소 쓰기 실패 감지: pluginStorage ${diagStatus.pluginWriteFailureCount || 0}건 / localStorage ${diagStatus.localWriteFailureCount || 0}건 (최근 키: ${diagStatus.lastPluginWriteFailedKey || diagStatus.lastLocalWriteFailedKey || '-'}). 설정, 캐시 스냅샷, 진단 로그 또는 통계가 일부 저장되지 않았을 수 있습니다.`,
        })
      );
    }

    if (hookStatus && (hookStatus.registrationState === 'permission_denied' || hookStatus.registrationState === 'failed')) {
      body.appendChild(
        el('div', {
          className: 'jc-status err',
          text:
            hookStatus.registrationState === 'permission_denied'
              ? '오류: RisuAI의 replacer 권한이 거부되어 beforeRequest 훅이 등록되지 않았습니다. 플러그인 권한 설정에서 replacer 권한을 허용한 뒤 다시 로드해 주세요.'
              : `오류: beforeRequest 훅 등록에 실패했습니다 (${hookStatus.registrationError || '원인 미상'}).`,
        })
      );
    }

    if (statusBanner) {
      body.appendChild(
        el('div', {
          className: `jc-status ${statusBanner.tone || ''}`,
          text: statusBanner.text,
        })
      );
    }

    if (activeTab === 'settings') {
      body.appendChild(buildSettingsTab(settings, apiKeys, storageKind, currentScopeInfo));
    } else if (activeTab === 'stats') {
      body.appendChild(buildStatsTab(stats, hookStatus));
    } else {
      body.appendChild(buildLogsTab(logs, hookStatus));
    }

    shell.appendChild(body);
    document.body.appendChild(shell);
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
    const selectedProvider = uiProvider || resolveApiProvider(settings);
    const draft = {
      ...settings,
      apiProvider: selectedProvider,
      customApiUrl: uiCustomUrlDraft !== null ? uiCustomUrlDraft : settings.customApiUrl || '',
      customModel: uiCustomModelDraft !== null ? uiCustomModelDraft : settings.customModel || '',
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
        try {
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
            uiCustomUrlDraft = null;
            uiCustomModelDraft = null;
            const diagAfterCustom =
              typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null;
            if (diagAfterCustom?.lastApiKeyWriteFailed || diagAfterCustom?.lastSettingsWriteFailed) {
              setStatus('err', '커스텀 API 설정 또는 키 저장에 실패했습니다. 저장소 쓰기가 거부되었습니다.');
            } else {
              setStatus(
                'ok',
                `커스텀 API(${draft.customModel.trim()} · ${normalizeCustomApiUrl(draft.customApiUrl)}) 설정을 저장했습니다.${keyInput.value.trim() ? ' (API 키 포함)' : ' (무인증 모드)'}`
              );
            }
          } else {
            let changedProvider = false;
            if (targetProvider !== resolveApiProvider(settings)) {
              changedProvider = true;
              await controller.saveSettings({ ...settings, apiProvider: targetProvider });
            }
            const diagAfterKey =
              typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null;
            if (diagAfterKey?.lastApiKeyWriteFailed || (changedProvider && diagAfterKey?.lastSettingsWriteFailed)) {
              setStatus('err', `${meta.label} 키 또는 공급자 설정 저장에 실패했습니다. 저장소 쓰기가 거부되었습니다.`);
            } else {
              setStatus(
                'ok',
                keyInput.value.trim()
                  ? `${meta.label} 키를 기기 로컬 저장소에 저장했습니다.`
                  : `저장된 ${meta.label} 키를 삭제했습니다.`
              );
            }
          }
        } catch {
          setStatus('err', `${meta.label} 키 또는 설정 저장 중 저장소 오류가 발생했습니다.`);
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

    const privacyNotice = el('div', { className: 'jc-status' }, [
      el('div', {
        style: 'font-weight: 700; margin-bottom: 4px;',
        text: '데이터 전송 및 로컬 저장 안내',
      }),
      el('p', {
        className: 'jc-help',
        text: '• 외부 전송 범위: 변경이 감지된 프리픽스 diff 발췌(앞뒤 소량 문맥 포함)와 후미 레이아웃/다듬기 대상 카드 미리보기(maxStateBytes 한도 내)가 선택한 판정 공급자(OpenRouter · TypeSafe · 커스텀 API)로 전송됩니다. 멀티모달 이미지는 전송되지 않습니다.',
      }),
      el('p', {
        className: 'jc-help',
        text: '• 로컬 저장 및 보존: API 키와 채팅별 스냅샷(최근 30개 채팅 LRU)은 기기 로컬 저장소에만 보관되며 세이브 동기화에 포함되지 않습니다. 진단 로그(최근 80건, 민감정보 자동 마스킹)는 설정에서 비활성화하거나 진단 로그 탭에서 즉시 삭제할 수 있습니다.',
      }),
    ]);

    const apiCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '1. API 공급자 · 키 & 판단 모델' }),
      keyHelp,
      privacyNotice,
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
              uiKeyDrafts[targetProvider] = keyInput.value;
              uiProvider = targetProvider;
              if (targetProvider === 'custom') {
                uiCustomUrlDraft = draft.customApiUrl;
                uiCustomModelDraft = draft.customModel;
              }
              testingConnection = true;
              setStatus('', `${meta.label} 연결을 확인하고 있습니다…`);
              await render();
              try {
                const keyToTest =
                  targetProvider === 'custom'
                    ? keyInput.value.trim()
                    : keyInput.value.trim() || apiKeys?.[targetProvider] || '';
                const res = await controller.testConnection(keyToTest, {
                  apiProvider: targetProvider,
                  pinnedModel: draft.pinnedModel,
                  customApiUrl: draft.customApiUrl,
                  customModel: draft.customModel,
                });
                if (res.ok) {
                  const costOrTok =
                    targetProvider === 'custom' && !(res.usage?.costUsd > 0)
                      ? `입력 ${res.usage?.inputTokens || 0} tok`
                      : `비용: ${formatUsd(res.usage?.costUsd)}`;
                  setStatus(
                    'ok',
                    `${meta.label} 연결 성공 · 모델: ${res.resolvedModel} · 지연: ${res.latencyMs}ms · ${costOrTok}`
                  );
                } else {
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

    const debugLoggingCheck = el('input', {
      type: 'checkbox',
      checked: draft.debugLogging !== false,
      onChange: (e) => {
        draft.debugLogging = e.target.checked;
      },
    });

    const strictScopeGuardCheck = el('input', {
      type: 'checkbox',
      checked: draft.strictScopeGuard === true,
      onChange: (e) => {
        draft.strictScopeGuard = e.target.checked;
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
        blueprintCheck,
        '3턴 변동 청사진 학습·재사용 (확정된 상습 변동 슬롯은 Jev 호출 0회)',
      ]),
      el('label', { className: 'jc-check' }, [loreHintCheck, '활성 로어북 이름 힌트 수집 (출처 라벨 정확도 향상)']),
      el('label', { className: 'jc-check' }, [
        dynamicLorebookCheck,
        '동적 로어북 3계층 격리 (비활성 로어북 물리 제거 · Jev 호출 0회 · 권장)',
      ]),
      el('label', { className: 'jc-check' }, [
        lorebookPoolCheck,
        '대형 반복 로어북 참조 풀 동결 (2회차 정적 활성 시 참조 ID로 축약)',
      ]),
      el('label', { className: 'jc-check' }, [
        debugLoggingCheck,
        '진단 로그 기록 (최근 80건 마스킹 저장 · 끄면 요청/초기화/연결 테스트 로그 미기록)',
      ]),
      el('label', { className: 'jc-check' }, [
        strictScopeGuardCheck,
        '채팅방 교차 오염 엄격 검증 (고급 · 기본 꺼짐 · 멀티탭/특수 환경에서 매 턴 저장소 1:1 대조가 필요할 때만 켜기)',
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
        ? `동적 로어북 참조 풀: ${currentScopeInfo.lorebookPoolEntries}개 동결 · 약 ${(currentScopeInfo.lorebookPoolTokens || 0).toLocaleString()} 토큰`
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
              draft.maxChangeRatio = Number(e.target.value) / 100;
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
              draft.maxDeltaTokens = Number(e.target.value);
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
              draft.maxFrozenTurns = Number(e.target.value);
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
              draft.implicitTtlSeconds = Number(e.target.value);
            },
          }),
        ]),
      ]),
      el('details', { className: 'jc-details' }, [
        el('summary', { text: '고급 설정 (판단 모델 타임아웃 및 신뢰도 임계값)' }),
        el('div', { className: 'jc-grid', style: 'margin-top: 10px;' }, [
          el('div', { className: 'jc-field' }, [
            el('label', { text: '요청 타임아웃 (ms · 로컬 Ollama는 6000~10000 권장)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 1000,
              max: 30000,
              step: 500,
              value: draft.timeoutMs,
              onInput: (e) => {
                draft.timeoutMs = Number(e.target.value);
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
                draft.actionConfidenceThreshold = Number(e.target.value);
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
                draft.boundaryConfidenceThreshold = Number(e.target.value);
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
                draft.contradictionWarningThreshold = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '로어북 풀 최소 토큰 (100~8000)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 100,
              max: 8000,
              step: 100,
              value: draft.lorebookPoolMinTokens ?? 400,
              onInput: (e) => {
                draft.lorebookPoolMinTokens = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '로어북 풀 최대 누적 토큰 (1000~100000)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 1000,
              max: 100000,
              step: 1000,
              value: draft.maxLorebookPoolTokens ?? 12000,
              onInput: (e) => {
                draft.maxLorebookPoolTokens = Number(e.target.value);
              },
            }),
          ]),
          el('div', { className: 'jc-field' }, [
            el('label', { text: '로어북 풀 최대 항목 수 (1~100)' }),
            el('input', {
              className: 'jc-input',
              type: 'number',
              min: 1,
              max: 100,
              step: 1,
              value: draft.maxLorebookPoolEntries ?? 24,
              onInput: (e) => {
                draft.maxLorebookPoolEntries = Number(e.target.value);
              },
            }),
          ]),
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
              try {
                await controller.saveSettings(draft);
                uiProvider = resolveApiProvider(draft);
                uiCustomUrlDraft = null;
                uiCustomModelDraft = null;
                const diagAfterSave =
                  typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null;
                if (diagAfterSave?.lastSettingsWriteFailed) {
                  setStatus('err', '설정 저장에 실패했습니다. 플러그인 저장소 쓰기가 거부되었습니다.');
                } else {
                  setStatus('ok', '설정을 저장했습니다.');
                }
              } catch {
                setStatus('err', '설정 저장 중 저장소 오류가 발생했습니다.');
              }
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '기본값 복원',
            onClick: async () => {
              try {
                await controller.saveSettings(DEFAULT_SETTINGS);
                uiProvider = DEFAULT_SETTINGS.apiProvider;
                uiCustomUrlDraft = null;
                uiCustomModelDraft = null;
                const diagAfterReset =
                  typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null;
                if (diagAfterReset?.lastSettingsWriteFailed) {
                  setStatus('err', '기본값 복원 저장에 실패했습니다. 플러그인 저장소 쓰기가 거부되었습니다.');
                } else {
                  setStatus('warn', '설정을 기본값으로 복원했습니다. (API 키는 유지됩니다)');
                }
              } catch {
                setStatus('err', '기본값 복원 중 저장소 오류가 발생했습니다.');
              }
              await render();
            },
          }),
        ]),
        el('button', {
          className: 'jc-btn danger',
          type: 'button',
          text: '전체 채팅 기준점 초기화',
          onClick: async () => {
            try {
              const clearedOk = await controller.clearAllScopes();
              const diagAfterClear =
                typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null;
              if (clearedOk === false || diagAfterClear?.lastScopeDeleteFailed) {
                setStatus('err', '일부 채팅 기준점 삭제에 실패했습니다. 저장소 상태를 확인해 주세요.');
              } else {
                setStatus('warn', '저장된 모든 채팅의 캐시 기준점을 초기화했습니다.');
              }
            } catch {
              setStatus('err', '전체 채팅 기준점 초기화 중 저장소 오류가 발생했습니다.');
            }
            await render();
          },
        }),
      ]),
    ]);
    frag.appendChild(rebaseCard);

    return frag;
  }

  function formatHookStatusSummary(hookStatus) {
    if (!hookStatus) return '';
    const isVerifiedSinceRegister =
      typeof hookStatus.hookVerifiedInvoked === 'boolean'
        ? hookStatus.hookVerifiedInvoked
        : hookStatus.hookInvocations > 0;
    const regLabel =
      hookStatus.registrationState === 'registered'
        ? isVerifiedSinceRegister
          ? '활성 확인됨'
          : '등록 시도됨 (호출 대기)'
        : hookStatus.registrationState === 'permission_denied'
          ? '권한 거부됨'
          : hookStatus.registrationState === 'failed'
            ? '등록 실패'
            : hookStatus.registrationState === 'unloaded'
              ? hookStatus.unloadCleanupFailed
                ? '언로드됨 (정리 실패)'
                : '언로드됨'
              : '미등록/직접호출';
    const parts = [
      `훅 상태: ${regLabel} (${hookStatus.hookOrder || '-'})`,
      `호출 ${hookStatus.hookInvocations || 0}회 (메인 ${hookStatus.mainModelInvocations || 0}회)`,
      `패스스루 ${hookStatus.passthroughCount || 0}회`,
    ];
    if (hookStatus.lastModelMode) {
      parts.push(`최근 모드: ${hookStatus.lastModelMode}`);
    }
    if (hookStatus.lastPassthroughReason) {
      parts.push(`최근 패스스루: ${hookStatus.lastPassthroughReason}`);
    }
    return parts.join(' · ');
  }

  function buildStatsTab(stats, hookStatus = null) {
    const avgLatency =
      stats.jevCalls > 0 ? Math.round(stats.jevTotalLatencyMs / stats.jevCalls) : 0;
    const fastRate =
      stats.totalRequests > 0
        ? Math.round((stats.fastPathSkips / stats.totalRequests) * 100)
        : 0;
    const totalCostUsd = Number(stats.jevCostUsd || 0);
    const exactCostUsd = Number(stats.jevExactCostUsd || 0);
    const estimatedCostUsd = Number(stats.jevEstimatedCostUsd || 0);
    const unclassifiedCostUsd = Math.max(0, totalCostUsd - exactCostUsd - estimatedCostUsd);
    const hasUnclassified = unclassifiedCostUsd > 1e-9;
    const tokSummary = `입력 ${Number(stats.jevInputTokens || 0).toLocaleString()} tok`;
    let costBreakdown;
    if (hasUnclassified) {
      const parts = [];
      if (exactCostUsd > 0) parts.push(`실제 ${formatUsd(exactCostUsd)}`);
      if (estimatedCostUsd > 0) parts.push(`추정 ${formatUsd(estimatedCostUsd)}`);
      parts.push(`기존 미분류 ${formatUsd(unclassifiedCostUsd)}`);
      parts.push(tokSummary);
      costBreakdown = parts.join(' · ');
    } else if (estimatedCostUsd > 0) {
      costBreakdown = `실제 ${formatUsd(exactCostUsd)} · 추정 ${formatUsd(estimatedCostUsd)} · ${tokSummary}`;
    } else if (exactCostUsd > 0) {
      costBreakdown = `실제 청구액 기준 · ${tokSummary} · 출력 무료`;
    } else {
      costBreakdown = `${tokSummary} · 출력 무료`;
    }

    return el('section', { className: 'jc-card' }, [
      el('div', { className: 'jc-row' }, [
        el('h2', { text: 'Jev usage.cost 및 캐시 유지 통계' }),
        el('button', {
          className: 'jc-btn danger',
          type: 'button',
          text: '통계 초기화',
          onClick: async () => {
            try {
              await controller.resetStats();
              const diagAfter =
                typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null;
              if (diagAfter?.lastStatsWriteFailed) {
                setStatus('err', '통계 초기화 저장에 실패했습니다.');
              } else {
                setStatus('warn', '통계를 초기화했습니다.');
              }
            } catch {
              setStatus('err', '통계 초기화 중 저장소 오류가 발생했습니다.');
            }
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
            text: costBreakdown,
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
      ...(hookStatus
        ? [
            el('p', {
              className: `jc-help${hookStatus.passthroughCount > 0 ? ' warn' : ''}`,
              text: formatHookStatusSummary(hookStatus),
            }),
          ]
        : []),
    ]);
  }

  function buildLogsTab(logs, hookStatus = null) {
    const list = el('div', { className: 'jc-log-list' });
    if (!logs || logs.length === 0) {
      list.appendChild(el('p', { className: 'jc-help', text: '기록된 진단 로그가 없습니다.' }));
    } else {
      for (const entry of logs) {
        const sevClass =
          entry.severity === 'error'
            ? 'jc-log-sev-error'
            : entry.severity === 'warn'
              ? 'jc-log-sev-warn'
              : 'jc-log-sev-info';
        list.appendChild(
          el('div', { className: 'jc-log-item' }, [
            el('div', { className: 'jc-log-head' }, [
              el('span', { className: sevClass, text: `[${entry.severity.toUpperCase()}] ${entry.event}` }),
              el('span', { text: entry.time }),
            ]),
            entry.details ? el('div', { text: JSON.stringify(entry.details) }) : null,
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
              } catch {
                setStatus('warn', '클립보드 권한이 없어 복사에 실패했습니다.');
              }
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn danger',
            type: 'button',
            text: '비우기',
            onClick: async () => {
              try {
                const cleared = await controller.clearLogs();
                const diagAfter =
                  typeof controller.getDiagnosticStatus === 'function' ? controller.getDiagnosticStatus() : null;
                if (cleared === false || diagAfter?.lastLogsWriteFailed) {
                  setStatus('err', '진단 로그 비우기 저장에 실패했습니다.');
                } else {
                  setStatus('warn', '진단 로그를 비웠습니다.');
                }
              } catch {
                setStatus('err', '진단 로그 비우기 중 저장소 오류가 발생했습니다.');
              }
              await render();
            },
          }),
        ]),
      ]),
      el('p', {
        className: 'jc-help',
        text: '진단 로그는 요청 메타데이터·판정 요약만 기록하며 API 키와 Authorization 헤더를 자동 마스킹합니다. 원치 않으면 설정 탭의 진단 로그 옵션을 끌 수 있습니다.',
      }),
      ...(hookStatus
        ? [
            el('p', {
              className: `jc-help${hookStatus.passthroughCount > 0 ? ' warn' : ''}`,
              text: formatHookStatusSummary(hookStatus),
            }),
          ]
        : []),
      list,
    ]);
  }

  return {
    render,
    setStatus,
  };
}
