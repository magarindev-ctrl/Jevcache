# Jevcache

OpenRouter의 TypeSafe 결정(Decision) 모델 **`~typesafe/jev-latest`** 를 활용해 RisuAI 메인 모델 송신 전문을 프롬프트 캐싱에 최적화하도록 재구성하는 **RisuAI API v3.0 플러그인**입니다.

## 핵심 동작

1. **OpenRouter 키 등록 & 모델 자동 등록**: 기기 로컬 저장소(`getLocalPluginStorage`)에 OpenRouter API 키를 분리 저장하고, 모델은 `~typesafe/jev-latest`(현재 `typesafe/jev-1.14`)로 자동 등록됩니다.
2. **메인 모델 송신 전문 저장 & 계층적 비교**: `addRisuReplacer('beforeRequest')`로 RisuAI 메인 모델 요청만 선별해 직전 턴과 비교합니다. 앞쪽 프리픽스(또는 maxContext 슬라이딩 윈도우 환경의 `preChat` 영역)가 동일하면 **Fast Path(Jev 호출 0회 · 0ms)** 로 통과합니다.
3. **3턴 변동 프로파일 & Jev 캐싱 청사진 학습·재사용**: 최근 3턴의 세그먼트별 고정/변동 이력을 32KB 이내 압축 프로파일(`promptStability3Turns` + Hunk별 3턴 변화 궤적)로 만들어 OpenRouter Decisions API(`POST /api/alpha/decisions`)에 전달합니다. 3턴 관측으로 확정된 상습 변동 슬롯은 **채팅별 캐싱 청사진(Blueprint)** 에 저장되어 4턴째부터 **Jev 호출 0회(0ms · $0)** 로 즉시 재사용하며, 신규 패턴이나 급격한 크기 변화 시에만 Jev를 재호출합니다.
4. **프리픽스 바이트 동결 & 말미 구조화 정리**: 앞쪽 캐시 영역(슬라이딩 윈도우 시 `frozenPreChat`)은 바이트 단위로 동결(Freeze)하고, 달라진 블럭만 말미 `<turn_context_updates>` / `<update_entry>` XML+마크다운 구조로 출처·참조(`full` / `update` / `ref` · `supersedes`)와 함께 자동 정리합니다.
5. **실전 캐싱 안정성**: 첫 요청 보호, 리롤 중복 누적 방지, 이어쓰기(`Continue`) 임시 처리, maxContext 슬라이딩 윈도우 대응 및 유실 델타 이월, 과거 대화 삭제·수정 감지, 멀티모달 이미지 보존, 손익분기·TTL 자동 리베이스(Epoch Reset · 루틴 리베이스 시 학습 청사진 유지) + 수동 초기화, `usage.cost` 통계, 민감정보 마스킹 로그 및 Fail-Open 안전 통과를 지원합니다.

## 설치 방법

1. `dist/jevcache.js` 파일을 RisuAI **설정 → 플러그인 → 플러그인 불러오기(Import Plugin)** 로 임포트합니다.
2. **설정 → Jevcache** (또는 채팅 메뉴의 `⚡ Jevcache 설정`)에서 OpenRouter API 키를 입력하고 **연결 테스트**로 확인합니다.

## 개발 및 검증

```bash
npm run build   # src/ -> dist/jevcache.js 단일 번들 생성 및 문법 검증
npm test        # Node 내장 테스트 스위트 실행
npm run check   # 빌드 + 테스트 일괄 실행
```

상세 설계는 [plan.md](./plan.md)를 참고하세요.