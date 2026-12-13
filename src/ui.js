import {
  VERSION,
  DISPLAY_NAME,
  OPENROUTER_DECISIONS_URL,
  TYPESAFE_SYSTEMONE_URL,
  DEFAULT_SETTINGS,
  getDefaultModelForProvider,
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
.jc-title-wrap { display: flex; align-items: center; gap: 10px; }
.jc-title { font-size: 16px; font-weight: 700; margin: 0; }
.jc-badge {
  font-size: 11px; padding: 2px 8px; border-radius: 999px;
  background: var(--jc-surface-2); border: 1px solid var(--jc-border); color: var(--jc-muted);
}
.jc-badge.on { border-color: rgba(52,211,153,.4); color: var(--jc-ok); }
.jc-badge.off { border-color: rgba(248,113,113,.4); color: var(--jc-err); }
.jc-header-actions { display: flex; align-items: center; gap: 8px; }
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
.jc-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.jc-field { display: flex; flex-direction: column; gap: 5px; flex: 1; min-width: 180px; }
.jc-field label { font-size: 12px; font-weight: 600; color: var(--jc-muted); }
.jc-input, .jc-select {
  width: 100%; background: var(--jc-surface-2); color: var(--jc-text);
  border: 1px solid var(--jc-border); border-radius: 7px; padding: 8px 10px; font-size: 13px;
}
.jc-input:focus, .jc-select:focus { outline: none; border-color: var(--jc-accent); }
.jc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.jc-btn {
  border: 1px solid var(--jc-border); background: var(--jc-surface-2); color: var(--jc-text);
  border-radius: 7px; padding: 7px 12px; font-size: 13px; font-weight: 600; cursor: pointer;
}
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

export function createSettingsUI(controller) {
  let activeTab = 'settings';
  let statusBanner = null; // { tone: 'ok'|'err'|'warn'|'', text: string }
  let testingConnection = false;
  let showKey = false;
  let uiProvider = null;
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
      storageKind,
      stats,
      logs,
      currentScopeInfo,
    ] = await Promise.all([
      controller.getSettings(),
      controller.getApiKey('openrouter'),
      controller.getApiKey('typesafe'),
      controller.getLocalStorageKind(),
      controller.getStats(),
      controller.getLogs(),
      controller.getCurrentScopeSummary(),
    ]);
    const apiKeys = {
      openrouter: openrouterApiKey,
      typesafe: typesafeApiKey,
    };
    const activeProvider = resolveApiProvider(settings);
    const activeProviderBadge = activeProvider === 'typesafe' ? 'TypeSafe' : 'OpenRouter';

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
          text: `${activeProviderBadge} · ${resolveModelSlug(settings)}`,
        }),
      ]),
      el('div', { className: 'jc-header-actions' }, [
        el('button', {
          className: 'jc-btn',
          type: 'button',
          text: '기준점 초기화',
          onClick: async () => {
            const res = await controller.manualResetCurrentScope();
            setStatus('ok', `현재 채팅(${res.scopeKey})의 캐시 기준점을 초기화했습니다.`);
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
      body.appendChild(buildStatsTab(stats));
    } else {
      body.appendChild(buildLogsTab(logs));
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
      };
    }
    return {
      label: 'OpenRouter',
      keyLabel: 'OpenRouter API Key',
      keyPlaceholder: 'sk-or-v1-...',
      endpoint: OPENROUTER_DECISIONS_URL,
      defaultModel: getDefaultModelForProvider('openrouter'),
      pinnedPlaceholder: '예: typesafe/jev-1.14 (비워두면 ~typesafe/jev-latest)',
    };
  }

  function buildSettingsTab(settings, apiKeys, storageKind, currentScopeInfo) {
    const frag = document.createDocumentFragment();
    const selectedProvider = uiProvider || resolveApiProvider(settings);
    const draft = { ...settings, apiProvider: selectedProvider };
    const getKeyValue = (provider) =>
      Object.prototype.hasOwnProperty.call(uiKeyDrafts, provider)
        ? uiKeyDrafts[provider]
        : apiKeys?.[provider] || '';

    const initialMeta = getProviderMeta(draft.apiProvider);

    const formatKeyHelp = (provider) => {
      const meta = getProviderMeta(provider);
      return `API 키는 공급자별로 기기 로컬 저장소(${storageKind})에만 분리 저장되며 세이브/동기화에 포함되지 않고 로그에서 자동 마스킹됩니다. 엔드포인트: ${meta.endpoint} · 등록 상태: OpenRouter(${maskApiKeyPreview(apiKeys?.openrouter)}) / TypeSafe(${maskApiKeyPreview(apiKeys?.typesafe)})`;
    };

    // 1. API Provider, Key & Jev Model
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

    const providerSelect = el(
      'select',
      {
        className: 'jc-select',
        onChange: (e) => {
          uiKeyDrafts[draft.apiProvider] = keyInput.value;
          draft.apiProvider = e.target.value === 'typesafe' ? 'typesafe' : 'openrouter';
          uiProvider = draft.apiProvider;
          const meta = getProviderMeta(draft.apiProvider);
          keyLabel.textContent = meta.keyLabel;
          keyInput.placeholder = meta.keyPlaceholder;
          keyInput.value = getKeyValue(draft.apiProvider);
          keyHelp.textContent = formatKeyHelp(draft.apiProvider);
          defaultModelInput.value = meta.defaultModel;
          pinnedModelInput.placeholder = meta.pinnedPlaceholder;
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
      ]
    );
    providerSelect.value = draft.apiProvider;

    const apiCard = el('section', { className: 'jc-card' }, [
      el('h2', { text: '1. API 공급자 · 키 & Jev AI 모델' }),
      keyHelp,
      el('div', { className: 'jc-grid' }, [
        el('div', { className: 'jc-field' }, [
          el('label', { text: 'Jev API 공급자' }),
          providerSelect,
        ]),
        el('div', { className: 'jc-field' }, [keyLabel, keyInput]),
      ]),
      el('div', { className: 'jc-row' }, [
        el('div', { className: 'jc-header-actions' }, [
          el('button', {
            className: 'jc-btn primary',
            type: 'button',
            text: '키 저장',
            onClick: async () => {
              const targetProvider = draft.apiProvider;
              const meta = getProviderMeta(targetProvider);
              await controller.saveApiKey(keyInput.value, targetProvider);
              delete uiKeyDrafts[targetProvider];
              uiProvider = targetProvider;
              if (targetProvider !== resolveApiProvider(settings)) {
                await controller.saveSettings({ ...settings, apiProvider: targetProvider });
              }
              setStatus(
                'ok',
                keyInput.value.trim()
                  ? `${meta.label} 키를 기기 로컬 저장소에 저장했습니다.`
                  : `저장된 ${meta.label} 키를 삭제했습니다.`
              );
              await render();
            },
          }),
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
              testingConnection = true;
              setStatus('', `${meta.label} Jev 연결을 확인하고 있습니다…`);
              await render();
              try {
                const keyToTest = keyInput.value.trim() || apiKeys?.[targetProvider] || '';
                const res = await controller.testConnection(keyToTest, {
                  apiProvider: targetProvider,
                  pinnedModel: draft.pinnedModel,
                });
                if (res.ok) {
                  setStatus(
                    'ok',
                    `${meta.label} 연결 성공 · 해석 모델: ${res.resolvedModel} · 지연: ${res.latencyMs}ms · 비용: ${formatUsd(res.usage?.costUsd)}`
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
      el('div', { className: 'jc-grid' }, [
        el('div', { className: 'jc-field' }, [
          el('label', { text: '자동 등록 기본 모델 (읽기 전용)' }),
          defaultModelInput,
        ]),
        el('div', { className: 'jc-field' }, [
          el('label', { text: '모델 버전 고정 (선택 · 비우면 최신 자동 추적)' }),
          pinnedModelInput,
        ]),
      ]),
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
        el('summary', { text: '고급 설정 (Jev 타임아웃 및 신뢰도 임계값)' }),
        el('div', { className: 'jc-grid', style: 'margin-top: 10px;' }, [
          el('div', { className: 'jc-field' }, [
            el('label', { text: 'Jev 요청 타임아웃 (ms · 초과 시 Fail-Open)' }),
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
        ]),
      ]),
      el('div', { className: 'jc-row' }, [
        el('div', { className: 'jc-header-actions' }, [
          el('button', {
            className: 'jc-btn primary',
            type: 'button',
            text: '설정 저장',
            onClick: async () => {
              await controller.saveSettings(draft);
              uiProvider = resolveApiProvider(draft);
              setStatus('ok', '설정을 저장했습니다.');
              await render();
            },
          }),
          el('button', {
            className: 'jc-btn',
            type: 'button',
            text: '기본값 복원',
            onClick: async () => {
              await controller.saveSettings(DEFAULT_SETTINGS);
              uiProvider = DEFAULT_SETTINGS.apiProvider;
              setStatus('warn', '설정을 기본값으로 복원했습니다. (API 키는 유지됩니다)');
              await render();
            },
          }),
        ]),
        el('button', {
          className: 'jc-btn danger',
          type: 'button',
          text: '전체 채팅 기준점 초기화',
          onClick: async () => {
            await controller.clearAllScopes();
            setStatus('warn', '저장된 모든 채팅의 캐시 기준점을 초기화했습니다.');
            await render();
          },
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

    return el('section', { className: 'jc-card' }, [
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
    ]);
  }

  function buildLogsTab(logs) {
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
              await controller.clearLogs();
              setStatus('warn', '진단 로그를 비웠습니다.');
              await render();
            },
          }),
        ]),
      ]),
      list,
    ]);
  }

  return {
    render,
    setStatus,
  };
}
