# Jevcache 설계 및 구현 계획 (`plan.md`)

> 대상 저장소: `magarindev-ctrl/Jevcache`  
> 기반 플랫폼: RisuAI Plugin API v3.0 (`addRisuReplacer('beforeRequest', ...)`)  
> 핵심 판정 엔진: System One 호환 결정 모델 — OpenRouter (`~typesafe/jev-latest`), TypeSafe 공식 API (`jev-latest`), 커스텀 API (Ollama `clef` / `clef-flash` 등)

---

## 1. 한 줄 정의

**RisuAI 메인 모델로 나가는 송신 전문을 직전 턴과 계층적으로 비교하고, OpenRouter의 초고속·초저비용 결정 모델 Jev(`~typesafe/jev-latest`)로 "뒤로 보낼지 여부·블럭 경계·출처·우선순위"만 판정해 앞쪽 프리픽스를 바이트 단위로 동결(Freeze)하고 변경 블럭만 말미 구조화 섹션으로 재배치함으로써 LLM 프롬프트 캐시 적중률을 극대화하는 플러그인.**

### 핵심 설계 축

| 축 | 구현 방식 |
|---|---|
| **범용 변경 탐지** | 특정 봇·모듈 정규식이나 수동 키워드에 의존하지 않고, **이전 턴 vs 현재 턴 송신 전문 Diff**로 변경 지점을 자동 탐지 |
| **Jev 의미 판정** | 메시지 내부 부분 변경(Hunk)과 `L0~L4` 후보 경계를 **Jev 1-Pass Decisions API**로 판정해 앞쪽 동결 + 변경분만 말미 재배치 |
| **범용 진입점** | **RisuAI API v3 `beforeRequest` replacer**로 메인 모델 송신 전문에 프로바이더와 무관하게 적용 |
| **캐싱 안정성 틀** | Append Ledger(`full`/`update`/`ref`), 엣지케이스 방어, 손익분기·TTL 자동 리베이스, `usage.cost` 통계·마스킹 로그·로컬 키 분리 (5절) |

---

## 2. 바뀌지 않는 설계 원칙

1. **값은 플러그인이 옮기고, Jev는 판정만 내린다.**  
   Jev(`~typesafe/jev-latest`)는 자유 텍스트를 생성하지 않는 System One 결정(Decision) 모델입니다. 원문 요약·재작성을 시키지 않으므로 할루시네이션이나 프롬프트 훼손이 구조적으로 불가능합니다. 텍스트 슬라이싱·동결·마크다운 조립은 100% 결정적 JS 코드가 수행합니다.
2. **프리픽스 바이트 불변성(Byte-Exact Prefix Freezing).**  
   캐시 히트를 위해 앞쪽 동결 영역(시스템 프롬프트, 캐릭터 설정, 이전 턴 대화, 이전 턴의 말미 변경 자료 블럭)은 단 1바이트도 수정하지 않습니다. 모든 신규 변화는 오직 뒤쪽(Append-only)에만 붙입니다.
3. **변경이 없으면 Jev 호출 0회 (Fast Path).**
   직전 턴 송신 전문이 이번 턴의 앞쪽과 100% 일치하고 말미에 새 대화만 추가된 정상 턴은 외부 판정 API를 호출하지 않고 로컬에서 즉시 통과(`외부 판정 호출 0회 · $0`)합니다.
4. **Fail-Open 안전성.**
   API 키/커스텀 설정 미등록(첫 요청 원문 역할 보존 포함), 네트워크 오류, 호스트 독립 `Promise.race` 타임아웃(기본 4초), Jev 응답 이상 시 절대 메인 모델 전송을 중단하지 않습니다. 원본 송신 전문을 그대로 통과시키고 마스킹된 진단 로그만 남깁니다.
5. **Jev Fast-Mode UTF-8 바이트 예산 준수.**
   수십만 토큰의 전체 프롬프트를 Jev에 보내지 않습니다. **변경된 Hunk + 앞뒤 소량 문맥 + 후보 경계 3~5개만 `maxStateBytes`(기본 `24,000B`, 최대 `32,000B`) UTF-8 바이트 예산 내**로 압축·분할해 보내 70~500ms 응답 속도와 높은 정확도, 턴당 약 `$0.0001` 이하 비용을 유지합니다.
6. **보안 · 데이터 전송 범위 및 저장소 분리.**
   공급자별 API 키와 채팅별 스냅샷(최근 30개 채팅 LRU)은 기기 로컬 저장소(`getLocalPluginStorage`, 불가 시 `safeLocalStorage`)에 분리 저장(세이브 파일 동기화 제외)하고, 모든 진단 로그에서 키와 민감 헤더를 자동 마스킹합니다. 변경 diff 발췌와 후미 카드 미리보기만 선택한 판정 공급자로 전송되며 멀티모달 이미지는 전송하지 않습니다.

---

## 3. OpenRouter & Jev AI 연동 규격 (요구사항 1 · 2)

### 3.1 API 키 등록 및 모델 자동 설정
- **오픈라우터 키 등록**:
  - 플러그인 설정 화면에서 `OpenRouter API Key` (`sk-or-...`)를 입력·저장합니다.
  - 저장소: `Risuai.getLocalPluginStorage()` 우선 사용 (불가 시 `safeLocalStorage` 폴백), 세이브 동기화 대상인 `pluginStorage`에는 키를 쓰지 않습니다.
  - **연결 테스트 버튼**: 경량 `noul` 1건 호출로 키 유효성, 실제 해석된 Jev 스냅샷 버전(`response.model`), 왕복 지연(ms), 비용(`usage.cost`)을 즉시 확인합니다.
- **모델 자동 등록 (`~typesafe/jev-latest`)**:
  - 초기 설치 시 별도 모델 입력 없이 기본 모델 슬러그를 **`~typesafe/jev-latest`** 로 자동 등록합니다.
  - `~typesafe/jev-latest`는 OpenRouter에서 항상 TypeSafe Jev 계열의 최신 릴리스(현재 `typesafe/jev-1.14`)로 자동 리다이렉트됩니다.
  - 고급 설정에 `모델 버전 고정(Pin)` 옵션을 두어, 임계값 튜닝 결과를 유지하고 싶은 사용자는 특정 스냅샷(예: `typesafe/jev-1.14`)으로 고정할 수 있게 합니다.

### 3.2 호출 규격 (`Decisions API`)
- **Endpoint**: `POST https://openrouter.ai/api/alpha/decisions` (`Risuai.nativeFetch` 사용)
- **Headers**:
  - `Authorization: Bearer <OPENROUTER_API_KEY>`
  - `Content-Type: application/json`
  - `HTTP-Referer`, `X-Title: Jevcache` (선택적 앱 식별 헤더)
- **요금·성능 기준**: 입력 `$0.042 / 1M tokens`, 출력 `$0` (무료), 컨텍스트 262,144 토큰(32KB 이하 텍스트에서 기본 고속·고정밀 모드 동작), 평균 응답 70~500ms.
- **지원 프리미티브**:
  - `noul`: 예/아니오 확률 (`0.0 ~ 1.0`)
  - `choice`: 정의한 선택지 중 택1 + 각 선택지 확률 분포 + `confidence`
  - `score`: 순서 있는 척도 위 가중 점수 + 각 레벨 확률 + `confidence`
  - *(하나의 `state`에 대해 여러 독립 질문을 한 번의 HTTP 요청으로 병렬 판정 가능)*

### 3.3 Jev의 핵심 판정 설계 (1-Pass Parallel Decisions)

규칙 기반 코드만으로 해결하기 어려운 **의미 판정**을 단 1회 요청에 묶어 처리합니다.

| 질문 키 | 프리미티브 | 목적 | 선택지 / 기준 | 플러그인 실행 동작 |
|---|---|---|---|---|
| `action` | `choice` | **① 뒤로 옮길지 말지 판단** | `relocate_to_tail` (로어북·상태창·변수·동적 기억·턴별 지시 등)<br>`ignore_keep_frozen` (공백·줄바꿈·타임스탬프·단순 렌더링 노이즈)<br>`rebase_reset` (시스템/프리셋 전면 교체·캐릭터 변경·과거 대화 대량 편집) | `relocate_to_tail`: 앞쪽은 직전 원문 동결, 변경 블럭만 말미 이동<br>`ignore_keep_frozen`: 앞쪽 동결 유지, 말미 추가 안 함<br>`rebase_reset`: 억지 동결 중단 후 새 기준점으로 캐시 리베이스 |
| `boundary` | `choice` | **② 적당한 블럭 경계 판정** | JS가 사전 추출한 구조적 후보 3~5개 중 택1:<br>`L0_line` (변경된 줄/항목)<br>`L1_paragraph` (빈 줄 문단/리스트)<br>`L2_section` (감싸는 XML 태그·마크다운 헤더 섹션)<br>`L3_parent` (상위 컨테이너 블럭)<br>`L4_message` (해당 메시지 전체) | 선택된 후보의 **정확한 문자 오프셋 원문**을 그대로 슬라이싱 → 문맥 깨짐 방지 + 불필요한 토큰 중복 최소화 + 인덱스 오류 0% |
| `source` | `choice` | **③ 출처(어디서 가져온 건지) 분류** | `lorebook` (로어북·세계관/인물)<br>`status_tracker` (상태창·수치/시간/호감도)<br>`memory_summary` (기억·요약 정보)<br>`system_directive` (시스템/프리셋/OOC/작가의 노트)<br>`persona_character` (캐릭터·페르소나 정보)<br>`chat_correction` (과거 대화 수정)<br>`other_dynamic` (기타 동적 자료) | JS가 확보한 위치 메타데이터(`System #2`, 감싸는 태그명, 매칭된 로어북 엔트리명 등)와 합쳐 말미 마크다운 소제목 생성 |
| `contradiction_risk` | `noul` | **④ 상충 위험도 판정** | `true`: 앞쪽 구버전을 남기고 뒤에서 덮어쓰면 모델이 심각하게 혼동할 모순<br>`false`: 말미 최신 자료 우선 안내만으로 안전하게 처리 가능 | 확률 ≥ 임계치(예: `0.75`)이면 강력한 교체(`replaces`) 안내 부착; 다수 블럭이 고위험(`≥ 0.90`)이면 자동 리베이스 트리거 |
| `priority` | `score` | **⑤ 말미 배치 우선순위** *(선택/고도화)* | `0`: 보조 배경 참고<br>`1`: 일반 갱신 자료<br>`2`: 현재 턴 필수 상태·지시 | 점수가 높을수록 `<turn_context_updates>` 내부 하단(어텐션이 가장 강한 끝부분)에 정렬 |

#### 왜 "JS 후보 경계 생성 + Jev `choice` 선택" 방식인가?
- 순수 줄 단위 diff만 쓰면 `<Status>\nHP: 80→70\nMP: 50\n</Status>`에서 `HP: 70` 한 줄만 떼어내 문맥이 증발합니다.
- 반대로 메시지 전체를 옮기면 정적 지침까지 통째로 중복 전송되어 토큰이 낭비됩니다.
- Jev는 텍스트나 문자 인덱스를 직접 생성하는 모델이 아니므로, **JS가 구문적으로 안전한 후보 경계(`L0~L4`)를 만들고 Jev가 "단독으로 뒤로 옮겨도 LLM이 완벽히 이해할 최소 완결 블럭"을 `choice`로 고르는 방식**이 Jev의 특성에 100% 부합합니다.

#### 저신뢰도(Low Confidence) 보수적 폴백 규칙
- `action.confidence < threshold` (기본 `0.60`): 변경 비율이 작으면 안전한 `relocate_to_tail` (단, 경계는 `L2_section` 이상으로 넉넉하게), 변경 비율이 크면 `rebase_reset`으로 폴백.
- `boundary.confidence < threshold` (기본 `0.55`): 한 단계 넓은 상위 경계(예: `L1` → `L2`)를 채택해 문맥 절단보다 완전성을 우선.
- 모든 판단 확률과 `confidence`는 진단 로그에 남겨 임계값 튜닝 근거로 활용합니다.

---

## 4. 송신 전문 저장 · 비교 · 재구성 파이프라인 (요구사항 3 · 4 · 5)

```text
[RisuAI 메인 모델 요청 발생]
        │
        ▼
[1. 요청 가로채기]  RisuAI `addRisuReplacer('beforeRequest', ...)`
        │          ※ 메인 모델 요청만 선별 (보조·번역·요약 요청은 원형 통과)
        ▼
[2. 채팅 스코프 & 스냅샷 로드]  scopeKey = (characterId, chatId)
        │          직전 턴 송신 스냅샷 + Append Ledger 로드
        │          - 첫 요청 / 기준 스냅샷 없음 ──► 스냅샷 저장 후 원본 통과
        │          - 리롤 / 수정 / Continue 감지 ──► 해당 턴 슬롯 재정렬 (5.2절)
        ▼
[3. 1차 계층적 Diff (JS · 로컬 즉시 처리)]
        │          메시지 단위 공통 프리픽스 스캔 → 불일치 지점 탐지
        │          - 앞쪽 100% 일치 + 말미 신규 대화만 추가 ──► Fast Path (외부 판정 호출 0회)
        │          - 변경 비율 상한 초과 / 누적 델타·TTL 초과 ──► 자동 Epoch Reset (5.3절)
        ▼
[4. 세그먼트 Diff & 후보 경계 생성 (JS)]
        │          불일치 메시지 내부를 XML태그/마크다운헤더/문단/줄 단위로 Diff
        │          → 변경 Hunk 목록 + 각 Hunk별 L0~L4 후보 경계 + 출처 메타 힌트 생성
        ▼
[5. Jev 의미 판정 (System One Decisions API · 70~500ms)]
        │          UTF-8 maxStateBytes(기본 24,000B) 예산 내 병렬 배치 호출
        │          → 각 Hunk의 action / boundary / source / contradiction_risk / priority 수신
        │          ※ 오류·타임아웃 시 Fail-Open (원본 그대로 통과)
        ▼
[6. 프롬프트 재구성 & Ledger 갱신 (JS)]
        │          - 앞쪽 프리픽스: 직전 턴 송신 원문 바이트 그대로 동결 유지
        │          - 말미 추가: 변경 블럭을 Ledger(full/update/ref)와 대조 후
        │            `<turn_context_updates>` 마크다운 섹션으로 출처와 함께 조립
        │          - 이번 턴 최종 송신 스냅샷 · Ledger · usage.cost 통계 저장
        ▼
[메인 모델 API로 전송]  ──► 높은 프롬프트 캐시 적중률 달성
```

### 4.1 RisuAI 메인 모델 송신 전문 캡처 및 저장
- **진입점**: RisuAI API v3의 `Risuai.addRisuReplacer('beforeRequest', ...)`를 사용합니다.
  - 메인 모델 요청만 처리하도록 요청 타입 필터를 적용해 번역·보조·요약 모델 호출은 건드리지 않고 원형 통과시킵니다.
- **채팅별 독립 저장 (`scopeKey`)**:
  - `scopeKey = (characterId, chatId)` 단위로 직전 턴 송신 전문 스냅샷과 Append Ledger를 분리 관리해 캐릭터·채팅 전환 시 섞이지 않게 합니다.
  - 대용량 스냅샷은 기기 로컬 저장소(`getLocalPluginStorage`)에 최근 채팅 기준 LRU 상한(예: 최근 30개 채팅)으로 보관해 저장소 비대화를 방지합니다.

### 4.2 일정 단위 비교 (Multi-Granularity Diff)
1. **메시지 단위 비교**: 직전 송신 배열과 이번 송신 배열의 `role`, 멀티모달 첨부 지문, 텍스트 해시(FNV-1a/SHA-256)를 비교해 `firstMismatchIndex`를 찾습니다.
2. **메시지 내부 세그먼트 비교**: 변경이 일어난 메시지는 다음 우선순위의 자연 경계로 세그먼트화해 비교합니다.
   - 1순위: 쌍을 이루는 XML/HTML 태그 블럭 (`<tag ...>...</tag>`)
   - 2순위: 마크다운 헤더 섹션 (`# ~ #### ...`) 및 구분선 (`---`)
   - 3순위: 빈 줄(`\n\n`) 기준 문단 블럭
   - 4순위: 단일 줄(`\n`) 및 토큰 경계
3. **사전 힌트 수집 (무비용 메타데이터)**:
   - 변경 블럭의 원래 위치 (`System #1`, `User #4`, 감싸고 있던 태그/헤더 제목)
   - `getCurrentLorebookEntries()`로 현재 활성 로어북 이름·키워드와 부분 매칭 시 정확한 로어북 항목명 확보
   - 위 위치·출처 힌트를 Jev의 `state`에 함께 전달해 분류 정확도를 높입니다.

### 4.3 말미 XML + 마크다운 재구성 형식 (요구사항 5)
- **내장 표준 스키마 (사용자 수동 입력 불필요)**: LLM이 가장 안정적으로 파싱하고 최신 우선 규칙을 따르도록 플러그인 내부에서 고정 XML 래퍼(`<turn_context_updates>`, `<update_entry>`, `<retained_references>`)와 마크다운 소제목을 결합해 자동 구조화합니다.
- **삽입 위치**: 동결된 이전 턴 컨텍스트와 새 턴 경계 뒤, 최신 사용자 입력 인접 위치(별도 `user` 참고 블럭 또는 최신 `user` 메시지 말미 중 설정 선택).
- **출력 템플릿 예시**:

```xml
<turn_context_updates turn="6" authority="latest_overrides_earlier">
> System reference block (NOT spoken by the user). These entries are newly activated or updated context for this turn, relocated here to keep the earlier prompt prefix cacheable. If any entry conflicts with earlier context, ALWAYS treat this block as the current authoritative truth.
> Entries with `supersedes` completely replace the referenced earlier entry.

<update_entry id="T6-1" category="status_tracker" origin="<Status> / System #1" priority="high" supersedes="T4-1">
### [상태창 · 출처: `<Status>` · System #1] (`ref: T6-1`, `supersedes: T4-1`)
<Status>
HP: 70/100
위치: 왕도 중앙광장
</Status>
</update_entry>

<update_entry id="T6-2" category="lorebook" origin="아르카디아 기사단 / System #3" priority="normal">
### [로어북 · 출처: `아르카디아 기사단` · System #3] (`ref: T6-2`)
아르카디아 기사단은 왕실 직속 정예 부대로...
</update_entry>

<retained_references>
Still active from earlier updates without change (do not discard): `T3-1` (로어북 · `엘리나`), `T5-2` (상태창 · `퀘스트 목록`)
</retained_references>
</turn_context_updates>
```

- **태그 충돌 방어**: 원문 블럭 안에 `<turn_context_updates>`, `<update_entry>`, `<retained_references>` 여닫는 태그가 포함되어 있으면 안전하게 이스케이프합니다.

---

## 5. LLM 프롬프트 캐싱 안정성 기본 틀

실전 LLM 프롬프트 캐싱 운영에 필요한 4가지 기반 구조를 설계에 반영합니다.

### 5.1 이어붙이기(Append Layout) & Ledger 구조
- 채팅별 Append Ledger(`version`, `firstChatId`, `staticHash`, `turns[]`, `items[]`)로 턴별 재배치 이력을 추적합니다.
- 각 동적 블럭에 안정적 키(`source + 위치/제목/구조 지문`)와 내용 해시(`hash`)를 부여하고 3상태로 관리합니다.
  - **`full` (최초 등장)**: 원문 블럭 전체를 삽입하고 `T{turn}-{seq}` 라벨 부여.
  - **`update` (내용 변경)**: 같은 키의 해시가 바뀌면 `supersedes: T{prev}` 교체 체인을 명시해 최신 원문 삽입.
  - **`ref` (동일 재등장)**: 이전 턴 말미에 이미 보냈고 해시가 같으면 원문을 반복하지 않고 하단 `<retained_references>` 목록에만 `ref` 표기 → 중복 토큰 폭발 방지.
- **참조 무결성 검증**: 이전 `ref`나 `supersedes`가 가리키는 턴이 컨텍스트 창 밖으로 밀려나 사라진 경우, 깨진 참조가 남지 않도록 즉시 **자동 Epoch Reset**을 수행합니다.

### 5.2 실전 엣지케이스 방어
1. **첫 요청 보호 (`first_request_blank`)**: 채팅 첫 전송/오프닝은 비교 기준이 없으므로 재구성 없이 원본 그대로 전송하고 초기 Baseline 스냅샷만 기록.
2. **리롤(Regenerate) 시 중복 누적 방지**: 직전 턴과 동일한 마지막 `user` 메시지 ID(`memo`)로 재요청 시, 같은 턴의 변경 자료 블럭이 두 번 쌓이지 않도록 해당 턴 Ledger 슬롯을 재사용(`reused`)하거나 깔끔히 교체.
3. **이어쓰기(`Continue`) 임시 처리**: `[Continue the last response]` 패턴 감지 시 임시(`transient`) 턴으로 취급해 Ledger에 영구 기록하지 않고 동결 상태 유지.
4. **과거 대화 수정 감지 (`rewrittenMessagesBack`)**: 이전 대화 원문 해시(`sourceHash`)가 바뀐 것을 감지하면 Jev에게 `chat_correction` / `rebase_reset` 판정을 위임하고, 대량 삭제·편집 시 자동 리베이스.
5. **멀티모달 이미지 보존**: 이미지 파트(`multimodals` / `images` / `inlineData`)는 해시로만 동일성을 비교하고 Jev에 이미지를 전송하지 않으며, 재조립 시 원본 멀티모달 구조를 손실 없이 그대로 보존.

### 5.3 자동 리베이스(Epoch Reset) 손익분기 제어 + 수동 초기화
앞쪽을 영원히 동결하면 말미 `<turn_context_updates>` 블럭이 계속 쌓여 **누적 델타 토큰 비용 > 캐시 리베이스 1회 비용**이 되는 지점이 옵니다. 이를 자동으로 제어합니다.
- **자동 리베이스 조건** (어느 하나라도 충족 시 새 기준점으로 리셋):
  1. **변경 비율 상한 초과**: 앞쪽 동결 영역 대비 변경량 비율이 설정 상한(기본 `30%`)을 초과하거나 Jev가 `rebase_reset` 판정.
  2. **누적 델타 토큰 / 턴 상한 초과**: 말미에 누적된 변경 블럭(첫 델타 포함)의 총 추정 토큰(`maxDeltaTokens`, 기본 `16,000 tokens`) 또는 연속 동결 턴 수(`maxFrozenTurns`, 기본 `12턴`)가 임계치를 초과.
  3. **비활성 시간(암시적 캐시 TTL 만료 추정) 초과**: 직전 요청 이후 설정 시간(`implicitTtlSeconds`, 기본 `600초`)이 지났고 누적 델타가 존재하면 동일 재요청(`fast_path_replay`) 및 리롤을 포함해 깨끗하게 리베이스.
  4. **참조 무결성 붕괴 / 배치 예산 초과**: `firstChatId` 이동 등으로 기존 `ref` / `supersedes` 대상 턴이 컨텍스트에서 사라지거나, 단일 턴 변경 Hunk가 배치·UTF-8 바이트 상한(`jev_batch_capacity_exceeded`)을 초과한 경우.
- **수동 초기화 버튼**: 채팅 메뉴 또는 플러그인 설정에 **"캐시 기준점 초기화"** 버튼을 두어 언제든 즉시 수동 리베이스 가능.

### 5.4 비용 통계 · 마스킹 로그 · API 키 로컬 분리
- **`usage.cost` 비용 통계**: 판정 API 응답의 `usage.input_tokens`와 `usage.cost`(USD)를 집계해 총 호출 횟수, Fast Path 스킵 횟수(Jev 0회 호출만 집계), 평균 지연(ms), 누적 Jev 비용(실제 청구액 vs 추정 비용 구분, 부분 배치 실패 시 성공 배치 비용 보존)을 설정 화면에 표시.
- **민감정보 마스킹 진단 로그**: 최근 80건 순환 저장, API 키(`sk-or-...`)·`Authorization` 헤더·민감 URL 쿼리를 자동 마스킹, 복사·비우기 버튼 제공. 통계·로그 저장 실패는 메인 요청 결과와 격리.
- **공급자별 API 키 기기 로컬 저장소 분리**: OpenRouter · TypeSafe · 커스텀 API 키는 `Risuai.getLocalPluginStorage()`(기기 로컬 전용)에만 보관하고 세이브 파일과 동기화되는 `pluginStorage`에는 절대 저장하지 않음(영구 저장소 부재 시 메모리 폴백 경고 표시).

---

## 6. 예상 코드 구조

무의존성(Zero Runtime Dependencies) 단일 `.js` 번들(`dist/jevcache.js`)로 RisuAI에 바로 임포트할 수 있도록 구성합니다.

```text
Jevcache/
├── plan.md                 # 본 설계 문서
├── README.md               # 설치 및 사용 안내
├── package.json            # 빌드(번들링)·테스트 스크립트
├── src/
│   ├── main.js             # 플러그인 헤더(@api 3.0), beforeRequest 등록, 수명주기(onUnload)
│   ├── config.js           # 기본 설정, 임계값, 모델 슬러그(~typesafe/jev-latest), 정규화
│   ├── storage.js          # pluginStorage / getLocalPluginStorage 분리(API 키 로컬), Ledger LRU, 로그 마스킹
│   ├── scope.js            # 캐릭터·채팅 scopeKey 식별, 첫 요청/리롤/수정/Continue 감지
│   ├── lorebook.js         # 동적 로어북 Pre-Diff 패턴 A/B 무손실 분할, 3계층 활성 영역, Content-Addressed Pool
│   ├── diff.js             # 메시지 공통 프리픽스 스캔, 세그먼트 분할(XML/MD/문단/줄), Hunk 및 L0~L4 후보 경계 생성
│   ├── profiler.js         # 최근 3턴 변동 프로파일 압축(stabilityMap·궤적) 및 채팅별 캐싱 청사진(Blueprint) 학습·재사용
│   ├── jev-client.js       # OpenRouter Decisions API 클라이언트, 3턴 프로파일 직렬화, 타임아웃·Fail-Open, usage.cost 집계
│   ├── rebuilder.js        # Frozen Prefix/PreChat 유지, 슬라이딩 윈도우 대응, Ledger(full/update/ref), 청사진 적용, Epoch Reset
│   └── ui.js               # 설정 UI(API 키, 모델, 청사진 토글, 임계값), 수동 리베이스 버튼, usage.cost 통계, 마스킹 로그
├── tools/
│   └── build.mjs           # src/ -> dist/jevcache.js 단일 번들러 (RisuAI 메타 헤더 보존)
├── dist/
│   └── jevcache.js         # 배포용 단일 플러그인 파일
└── tests/
    ├── diff.test.mjs       # 세그먼트 분할, Hunk 추출, L0~L4 후보 경계 테스트
    ├── profiler.test.mjs   # 3턴 변동 프로파일 압축, 청사진 3턴 확정·재사용·이상치 가드 테스트
    ├── rebuilder.test.mjs  # 프리픽스 바이트 동결, 슬라이딩 윈도우, 청사진 학습·재사용, Ledger·Epoch Reset 테스트
    ├── jev-client.test.mjs # Decisions API 요청/응답 파싱, 3턴 프로파일 28KB 예산, 저신뢰 폴백, 타임아웃 Fail-Open 테스트
    ├── pipeline.test.mjs   # 로어북·상태창·리롤·수정·멀티모달·슬라이딩 윈도우·청사진 재사용 종단간(E2E) 시나리오 테스트
    └── lorebook-3tier.test.mjs # 동적 로어북 3계층(패턴 A/B, CBS, 슬라이딩/Continue/Reroll, Content-Addressed Pool) 회귀 테스트
```

---

## 7. 단계별 마일스톤

### Milestone 1 — 플러그인 골격 & OpenRouter Jev 연동
- [x] `package.json`, `tools/build.mjs`, RisuAI API v3 메타 헤더(`//@name jevcache`, `//@api 3.0`) 구성.
- [x] OpenRouter API 키 기기 로컬 저장(`getLocalPluginStorage`) + 민감정보 마스킹 + 설정 UI.
- [x] 기본 모델 `~typesafe/jev-latest` 자동 등록 및 버전 고정(옵션) 지원.
- [x] `src/jev-client.js`: `POST https://openrouter.ai/api/alpha/decisions` 연동, 연결 테스트 버튼(실제 해석 모델명·지연·`usage.cost` 표시), Fail-Open 타임아웃 처리.

### Milestone 2 — 송신 전문 저장 & 계층적 Diff / 후보 경계 엔진
- [x] `addRisuReplacer('beforeRequest', ...)` 메인 모델 선별 캡처(보조·번역 모델 제외).
- [x] `src/scope.js`: 채팅별 `scopeKey` 스냅샷 저장(LRU), 첫 요청 보호, 리롤/수정/Continue/슬라이딩 윈도우 감지, 멀티모달 이미지 보존.
- [x] `src/diff.js`: 메시지 공통 프리픽스 스캔(Fast Path), 내부 세그먼트 분할(XML/마크다운/문단/줄), 변경 Hunk 추출, `L0~L4` 후보 경계 및 출처 힌트 생성.
- [x] 단위 테스트(`diff.test.mjs`) 통과.

### Milestone 3 — Jev 1-Pass 판정 & 프롬프트 재구성 · Ledger · Epoch Reset
- [x] Hunk + 후보 경계 + 출처 힌트를 32KB 예산 내 `state`로 직렬화해 Jev `action` / `boundary` / `source` / `contradiction_risk` / `priority` 병렬 호출.
- [x] `src/rebuilder.js`: 앞쪽 Frozen Prefix(`frozenPreChat`) 바이트 동결 + 말미 `<turn_context_updates>` 마크다운 조립 + 태그 이스케이프.
- [x] Append Ledger(`full` / `update` / `ref` / `replaces`), 참조 무결성 검증, 자동 Epoch Reset(변경 비율·누적 델타 토큰/턴·TTL 만료 추정) + 수동 초기화 버튼.
- [x] 단위·종단간 파이프라인 테스트(`rebuilder.test.mjs`, `pipeline.test.mjs`) 통과.

### Milestone 4 — 3턴 변동 프로파일 · 청사진 학습 & 실전 캘리브레이션 · 배포
- [x] `usage.cost` 비용·호출 통계 패널 및 민감정보 마스킹 진단 로그 UI(복사/비우기).
- [x] 내장 표준 XML+마크다운 스키마(`<turn_context_updates>`, `<update_entry>`, `<retained_references>`) 확정 및 태그 충돌 이스케이프 적용.
- [x] `maxContext` 슬라이딩 윈도우 환경에서 앞쪽 오래된 대화 밀림(`frontTrimmedCount`)과 중간 삭제(`midDeletedCount`)를 구분해 `frozenPreChat`을 바이트 단위로 동결 보존.
- [x] `src/profiler.js`: 최근 3턴 변동 프로파일(`stabilityMap` + Hunk 3턴 궤적)을 Jev에 전달해 **채팅별 캐싱 청사진(Blueprint)** 을 학습하고, 3턴 확정 슬롯은 4턴째부터 **Jev 호출 0회**로 즉시 재사용.
- [ ] 실제 RisuAI 환경에서 실구동 테스트 및 Jev 확률 임계값(`action`, `boundary`, `contradiction_risk`) 캘리브레이션.
- [x] `dist/jevcache.js` 단일 번들 생성 및 `//@update-url` 연결.

---

## 8. 다중 Hunk 호출 전략

- 기본 배치 크기(`maxHunksPerBatch`, 기본 `8`개) 단위로 **단일 Decisions 요청**의 `questions`에 `h0_action`, `h0_boundary`, `h0_source`, `h1_action`, ... 형태로 묶어 호출합니다.
- 변경 Hunk가 배치 크기보다 많으면 `maxJevCallsPerTurn`(기본 `3`회) 한도 내에서 배치당 최대 `16`개(커스텀 공급자/Ollama Cloud는 64문항 상한 준수를 위해 최대 `12`개)까지 자동 확장하며, UTF-8 `maxStateBytes`(기본 `24,000B`) 예산을 초과하면 자동으로 바이트 기반 배치 분할을 수행합니다.
- 모든 가용 배치 및 UTF-8 바이트 예산을 초과하는 대량 변경(예: 49개 이상 동시 변경)은 초과분을 조용히 버리지 않고 `jev_batch_capacity_exceeded`로 안전하게 자동 리베이스합니다.

---

## 9. 3턴 변동 프로파일 & 캐싱 청사진(Blueprint) 학습 구조 (v0.2.0)

- **왜 3턴 원문 통째 전송 대신 "3턴 변동 프로파일"인가?**  
  실전 장문 채팅(예: 84K 토큰 × 3턴 ≈ 252K 토큰 / 1MB)을 원문 그대로 Jev에 보내면 32KB 고속·고정밀 구간을 크게 초과합니다. 대신 `src/profiler.js`가 최근 3턴의 세그먼트 지문을 링 버퍼로 유지하며 연속 고정 구간(`#1..#15: stable_3of3`)과 상습 변동 슬롯(`#16: mutated_every_turn_2of2`), Hunk별 3턴 변화 궤적을 압축해 `maxStateBytes`(기본 `24,000B`) 예산 안에서 Jev의 `state.promptStability3Turns`에 함께 전달합니다.
- **3턴 독립 관측 확정 → 4턴째부터 외부 판정 호출 0회 재사용**:
  1. **1~3턴 (학습 단계)**: 동일 슬롯(`slotKey = role:index:anchor`)이 서로 다른 턴에서 3회 독립 관측·일관 판정되면 최적 `action` / `boundaryLevel` / `sourceCategory` / `priority`를 채팅별 청사진(`blueprint.slots`)에 확정 저장합니다.
  2. **4턴 이후 (재사용 단계)**: 동일 슬롯에 예상 크기 범위 내의 변경만 발생하면 외부 판정 API를 호출하지 않고(`외부 판정 호출 0회 · $0 · 로컬 즉시 처리`) 청사진 규칙을 적용합니다.
  3. **안전 이상치 가드**: 처음 보는 신규 슬롯(새 로어북 발동 등), 변경 크기가 기존 평균 대비 4배 이상 급증한 경우, 또는 학습된 경계 레벨이 사라진 경우에만 해당 Hunk만 Jev로 재검증합니다.
  4. **루틴 리베이스 보존**: 비활성 TTL 만료나 누적 델타 상한 등 루틴 리베이스 시에는 학습된 청사진을 유지하고, 프리셋 전면 교체·과거 대화 삭제·수동 초기화 시에만 청사진을 초기화합니다.

---

## 10. 동적 로어북 3계층 아키텍처 & Content-Addressed Pool (v0.4.0)

조건부 키워드로 수시 발동/비활성화되는 동적 로어북을 영속 상태 델타 원장(`<turn_context_updates>`)에 굽지 않고 물리적으로 분리해, 비활성화 시 잔류 문맥 오염과 불필요한 Jev 호출·`changeRatio` 리베이스를 근본 제거합니다.

```text
[Tier 1: Frozen Prefix (정적 preChat + 상시 활성 로어북 + 이전 대화)]
  -> [Tier 1.5: 선택적 Lorebook Reference Pool (<lorebook_reference_pool>, 대형 정적 반복 항목 1회 동결)]
  -> [Tier 2: 영속 상태 Delta Ledger (<turn_context_updates>, 상태창·장기기억 등 영속 변화)]
  -> [Tier 3: 비영속 현재 활성 동적 로어북 영역 (<active_lorebook_context>, 현재 턴 전용 · 비활성 시 물리 제거)]
  -> [최신 유저 메시지 (before_last_user 기준, deferredTail로 다음 턴에 바이트-정확 편입)]
  -> [Kept Post Messages]
```

- **Pre-Diff 결정적 분할 (`src/lorebook.js`)**:
  - **패턴 A (독립 메시지)**: `preChat`의 동적 로어북 단일 메시지를 diff·`promotePreChatMessages`·Blueprint·`changeRatio` 계산 전에 분리.
  - **패턴 B (단일 메시지 내 무손실 분할)**: 단일 `preChat` 메시지에 합쳐진 1개 이상 동적 로어북을 인접 구분선 최대 1개 단위로 분할하고, 매 분할마다 `reconstructPatternBMessage(residualPieces, extractedSpans) === originalContent`를 자가 검증(불일치 시 분할 중단 후 원문 유지).
  - **CBS 안전 가드**: 선형 시간(`O(n)`) 리터럴 앵커 매칭(`>= 24` 비공백 문자 & `>= 40%` 정적 비율)을 요구하며, 순수 CBS(`{{getvar::...}}`)는 무리하게 분리하지 않고 기존 Jev diff 경로로 안전 폴백.
- **선택적 Content-Addressed Pool**:
  - `logicalKey`(항목 고유 ID), `renderedHash`(실제 렌더링 해시), `contentLabel`(단조 증가 `LP-k` / `LD-m`)을 엄격 분리.
  - 2회 이상 동일 `renderedHash`로 활성화된 비-CBS 대형 항목(`>= lorebookPoolMinTokens`, 기본 `400` 토큰)만 1회 동결하고 이후 `<active_lorebook_ref id="LP-k" />`로 축약. 슬라이딩 윈도우에서도 참조 무결성을 위해 `frozenPreChat` 직후에 풀 메시지를 고정 유지.
  - CBS/내용 변이(`A -> B -> A` 포함) 감지 시 해당 `logicalKey`는 Epoch 동안 영구 `mutated` 처리하고 기존 `LP-k`를 무효화하여 `mode="update"` + `supersedes` 전문만 출력(stale `ref` 금지).
  - 풀 토큰/항목 상한(`maxLorebookPoolTokens` 기본 `12,000`, `maxLorebookPoolEntries` 기본 `24`) 초과 시 루틴 자동 리베이스(`lorebook_pool_limit`)로 Blueprint와 `tailPlan`을 보존한 채 정리.
