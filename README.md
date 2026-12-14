# Jevcache

System One 호환 결정(Decision) 모델(**OpenRouter `~typesafe/jev-latest`**, **TypeSafe 공식 API `jev-latest`**, **커스텀 API — Ollama `clef` / `clef-flash` 등**)을 활용해 RisuAI 메인 모델 송신 전문을 프롬프트 캐싱에 최적화하도록 재구성하는 **RisuAI API v3.0 플러그인**입니다.

## 핵심 동작

1. **멀티 공급자 지원 (OpenRouter · TypeSafe 공식 API · 커스텀 / Ollama Clef)**:
   - **OpenRouter**: `POST https://openrouter.ai/api/alpha/decisions` (기본 모델 `~typesafe/jev-latest`)
   - **TypeSafe 공식 API**: `POST https://api.typesafe.ai/v1/systemone` (기본 모델 `jev-latest`)
   - **커스텀 API (System One 호환)**: 커스텀 엔드포인트 URL·모델명·선택형 API 키를 직접 입력할 수 있습니다. 로컬 Ollama (`http://localhost:11434/v1/systemone`, `clef-flash` / `clef`, API 키 생략 가능)와 Ollama 클라우드 (`https://ollama.com/v1/systemone`, Bearer 키 지원, 64문항 배치 상한 자동 준수), 사설 System One 게이트웨이를 빠른 프리셋과 함께 지원합니다.
   - 각 공급자의 API 키는 기기 로컬 저장소(`getLocalPluginStorage`)에 각각 독립 분리 저장되어 세이브/동기화에 포함되지 않으며, 진단 로그에서도 자동 마스킹됩니다.
2. **메인 모델 송신 전문 저장 & 계층적 비교**: `addRisuReplacer('beforeRequest')`로 RisuAI 메인 모델 요청(`modelMode === 'model'`)만 선별해 직전 턴과 비교합니다. 앞쪽 프리픽스(또는 maxContext 슬라이딩 윈도우 환경의 `preChat` 영역)가 동일하면 **Fast Path(외부 판정 호출 0회 · 로컬 즉시 처리)** 로 통과합니다.
3. **최대 3단계 지능형 파이프라인 & 3턴 블루프린트 재사용**:
   - **Call #1 꼬리 레이아웃 배치** + **Append-in-Place 동적 꼬리 동결**: 대형 정적/롤링 꼬리 카드를 앞단 또는 프리픽스 말미에 동결해 `2,049` 토큰 데드존 초과를 방지합니다.
   - **Call #2 경계 판정 & 3턴 청사진**: 최근 3턴 변동 프로파일(`promptStability3Turns`)로 동일 슬롯에서 3회 독립 관측이 확정된 상습 변동 슬롯은 이후 **외부 판정 호출 0회($0 · 로컬 즉시 처리)** 로 재사용합니다.
   - **Call #3 적응형 꼬리 다듬기**: 장기기억(`memory_summary`)은 삭제 방지 하드 가드로 보호하면서 불필요한 델타 노이즈만 축소합니다.
4. **동적 로어북 3계층 격리 & 선택적 참조 풀 (`v0.4.0`)**:
   - **Pre-Diff 결정적 분할**: 상시 활성(`alwaysActive`) 로어북은 동결 프리픽스(Tier 1)에 유지하고, 조건부 동적 로어북은 라인 diff·`promotePreChatMessages`·Blueprint·`changeRatio` 계산 **이전**에 독립 메시지(패턴 A) 또는 단일 메시지 내 무손실 분할(패턴 B, `reconstruct === original` 검증 필수)로 분리합니다.
   - **비영속 활성 로어북 영역(Tier 3)**: 현재 턴에 발동된 동적 로어북만 `<active_lorebook_context>`에 배치하고 `frozenSentPrefix`에 굽지 않습니다. 비활성화되면 다음 턴 프롬프트에서 **물리적으로 완전히 제거**되며, 앞쪽 동결 프리픽스는 바이트 단위로 유지됩니다(외부 판정 호출 0회).
   - **선택적 Content-Addressed Pool**: 2회 이상 동일 해시로 반복 활성화된 대형 정적 로어북(`>= 400` 토큰)만 `<lorebook_reference_pool>`(`LP-1`, `LP-2`, …)에 1회 동결하고 이후 `<active_lorebook_ref id="LP-1" />`로 축약합니다. CBS 또는 내용 변이(`A -> B -> A` 포함) 시 `LP-k`를 영구 무효화하고 `mode="update"` + `supersedes` 전문만 출력하며, 풀 상한(`maxLorebookPoolTokens` 기본 `12,000` · `maxLorebookPoolEntries` 기본 `24`) 도달 시 루틴 자동 리베이스(`lorebook_pool_limit`)로 정리합니다.
5. **프리픽스 바이트 동결 & 말미 구조화 정리**: 상단 `system` 승격 + 후단 `role: 'system'` 자동 봉인으로 프록시 `systemInstruction`을 100% 바이트 동일하게 유지하고, 달라진 블럭만 말미 `<turn_context_updates>` / `<update_entry>` XML+마크다운 구조로 출처·참조(`full` / `update` / `ref` · `supersedes`)와 함께 정리합니다.
6. **실전 캐싱 안정성**: 첫 요청 보호(API 키 미설정 시 원문 역할 보존), 리롤 중복 누적 방지, 이어쓰기(`Continue`) 임시 처리, maxContext 슬라이딩 윈도우 대응, 멀티모달 이미지 보존, UTF-8 바이트 예산(`maxStateBytes`, 기본 `24,000B`) 기반 배치 분할, 손익분기(`maxDeltaTokens` 기본 `16,000` · `maxFrozenTurns` 기본 `12` · `maxLorebookPoolTokens` 기본 `12,000`)·TTL(`implicitTtlSeconds` 기본 `600초`) 자동 리베이스 + 수동 초기화, 실제·추정 `usage.cost` 비용 통계, 민감정보 마스킹 로그 및 Fail-Open 안전 통과를 지원합니다.

## 데이터 전송 및 로컬 저장 정책

- **외부 판정 공급자 전송 범위**: 변경이 감지된 프리픽스 diff 스니펫(앞뒤 소량 문맥 포함)과 후미 레이아웃/다듬기 대상 카드 미리보기만 설정된 `maxStateBytes`(기본 `24,000B`, 최대 `32,000B`) 한도 안에서 선택한 공급자(OpenRouter · TypeSafe 공식 API · 커스텀 API)로 전송됩니다. 전체 프롬프트 원문이나 멀티모달 이미지는 외부 판정 API로 전송되지 않습니다.
- **기기 로컬 저장 및 보존**: 공급자별 API 키와 채팅별 캐시 스냅샷(최근 `30`개 채팅 LRU)은 기기 로컬 저장소(`getLocalPluginStorage`, 불가 시 `safeLocalStorage`)에만 보관되며 세이브 동기화에 포함되지 않습니다. 영구 로컬 저장소가 없는 환경에서는 메모리 폴백 경고를 표시합니다.
- **진단 로그**: `debugLogging`이 켜져 있으면 최근 `80`건의 마스킹된 요청 메타데이터/판정 요약 로그가 저장됩니다. 설정 탭에서 비활성화하거나 진단 로그 탭에서 즉시 삭제할 수 있습니다.

## 설치 방법

1. `dist/jevcache.js` 파일을 RisuAI **설정 → 플러그인 → 플러그인 불러오기(Import Plugin)** 로 임포트합니다.
2. **설정 → Jevcache** (또는 채팅 메뉴의 `⚡ Jevcache 설정`)에서 **API 공급자(OpenRouter · TypeSafe 공식 API · 커스텀 API / Ollama)** 를 선택하고 필요한 연결 정보(URL·모델명·API 키)를 저장한 뒤 **연결 테스트**로 확인합니다.

## 개발 및 검증

```bash
npm run build      # src/ -> dist/jevcache.js 단일 번들 생성 및 문법 검증 (외부 런타임 의존성 0개)
npm test           # Node 내장 테스트 스위트 실행
npm run typecheck  # JSDoc + TypeScript checkJs(noEmit) 정적 타입 검사 (devDependency: typescript)
npm run check      # 빌드 + 테스트 일괄 실행
```

상세 설계는 [plan.md](./plan.md)를 참고하세요.