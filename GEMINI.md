# Jevcache Project Guidelines

> **최우선 · 최상위 규칙 참조**: 모든 협업 워크플로우(코딩/비코딩 절차), 역할 분담, Astra `effort: "xhigh"` 고정, `allow_edits` 정책 및 검수 원칙은 전역 최상위 규칙인 [`/home/ubuntu/.gemini/config/plugins/orchestrator-rules/rules/AGENTS.md`](/home/ubuntu/.gemini/config/plugins/orchestrator-rules/rules/AGENTS.md)를 **최우선·최상위 규칙**으로 참조하고 따릅니다. 아래 항목은 Jevcache 프로젝트에만 해당하는 추가 기준입니다.

---

## 1. Jevcache 실사용 우선 원칙

`v0.4.x`에서 이론상 엣지케이스(H1/H6)를 수십 라운드 추적하다 번들이 비대해지고 실제 RisuAI 채팅이 깨졌던 교훈을 반드시 지킨다.

1. **RisuAI/PocketRisu 실사용 로그 최우선**
   - 실제 RisuAI/PocketRisu 환경(`sendChatAsSystem`, `editprocess`, 동적 로어북, 외부 메모리/RAG 플러그인, `cache_control` 핀)에서 캐시 적중률을 높이고 안정적으로 동작하는 것이 최우선이다.
2. **메인 채팅 오탐(False Positive) 엄격 금지**
   - 정상 메인 채팅을 패스스루시키거나 강제 리베이스(`auto_rebase`)로 캐시를 깨뜨리는 엄격 검증 로직은 기본 경로에 넣지 않는다.
   - RisuAI 기본 보조 모델(`submodel`·`memory`·`emotion`·`translate`·`otherAx`)은 `modelMode !== 'model'`에서 이미 걸러지며, 추가 필터가 필요해도 실제 채팅을 절대 막지 않는 경량 조건만 허용한다.

---

## 2. 빌드 및 릴리즈 검증

- 코드 반영 후 반드시 `npm run build`, `npm test`, `git diff --check` 전체 통과를 확인한다.
- 릴리즈 시 `dist/jevcache.js`가 최신 소스와 일치함을 확인하고 태그 및 GitHub Release에 첨부한다.
