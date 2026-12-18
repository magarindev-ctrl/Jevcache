# Jevcache 로그 수집 Worker

Jevcache 진단 로그 요청 한 건을 비공개 Cloudflare R2 버킷에 JSON 객체 하나로 저장하고, 이 서버가 증분 수집할 수 있는 Pull API를 제공합니다.

## 준비 및 배포

Node.js 20 이상과 Wrangler CLI를 사용합니다. Cloudflare 대시보드에서 R2를 활성화한 뒤 진행하세요.

```bash
cd log-worker
node --test
npx wrangler login
npx wrangler r2 bucket create jevcache-logs
```

### 로컬 실행 (`wrangler dev`)

`log-worker/.dev.vars` 파일에 **서로 다른 난수 토큰**을 설정합니다(`openssl rand -hex 32` 등 사용, Git 커밋 금지).

```dotenv
PULL_API_TOKEN=<서버 전용 Pull 토큰>
# INGEST_TOKEN=<선택 사항: 설정 시 수집 요청에도 토큰 필요>
```

```bash
npx wrangler dev
```

### 프로덕션 배포

```bash
npx wrangler deploy
npx wrangler secret put PULL_API_TOKEN
# 선택 사항: 수집 토큰을 적용할 경우에만 실행
npx wrangler secret put INGEST_TOKEN
```

공개 수집으로 전환하려면 `npx wrangler secret delete INGEST_TOKEN`을 실행하세요.

- `INGEST_TOKEN`이 없거나 공백이면 공개 수집(`POST /v1/logs`)으로 동작합니다. 설정한 경우 `X-Ingest-Token` 또는 `Authorization: Bearer <token>`이 필요합니다.
- Pull 조회(`GET /v1/logs`, `GET /v1/logs/object`)는 `PULL_API_TOKEN`을 Bearer로만 받습니다. 값이 비었거나 `INGEST_TOKEN`과 같으면 `503`, 인증이 틀리면 `401`을 반환합니다. `PULL_API_TOKEN`은 절대 브라우저나 플러그인에 넣지 마세요.

## 전송 예시 (Ingest)

배포 후에는 `BASE`를 Worker의 HTTPS 주소로 바꾸세요.

```bash
BASE=http://localhost:8787
curl -fsS "$BASE/health"

headers=(-H 'Content-Type: application/json')
if [[ -n "${INGEST_TOKEN:-}" ]]; then
  headers+=(-H "X-Ingest-Token: $INGEST_TOKEN")
fi

# 1) 현재 Jevcache UI "복사" 결과(JSON 배열)를 logs.json으로 저장해 전송
curl -fsS "${headers[@]}" \
  --data-binary @logs.json \
  "$BASE/v1/logs"

# 2) 단일 로그 항목 전송
curl -fsS "${headers[@]}" \
  -d '{"event":"scope.clear_all","severity":"warn","details":{}}' \
  "$BASE/v1/logs"

# 3) 배치 엔벨로프 전송 (logs 대신 entries도 허용)
curl -fsS "${headers[@]}" \
  -d '{"client":{"version":"0.6.4"},"meta":{"platform":"PocketRisu"},"logs":[{"event":"request.fast_path"}]}' \
  "$BASE/v1/logs"
```

- 제한: 요청 본문 최대 **2 MiB**, 배치당 최대 **200건**.
- 각 항목은 비어 있지 않은 문자열 `event`를 가져야 하며, `logs`와 `entries`를 동시에 보낼 수 없습니다.
- 응답 코드: 저장 성공 `201`, 빈 배열(저장 없음) `200`, JSON/형식 오류 `400`, 인증 실패 `401`, 크기/건수 초과 `413`.

## 서버에서 조회 (Pull API)

```bash
auth=(-H "Authorization: Bearer $PULL_API_TOKEN")

# 전체 목록
curl -fsS "${auth[@]}" "$BASE/v1/logs?limit=100"

# UTC 날짜별 목록
curl -fsS "${auth[@]}" "$BASE/v1/logs?date=2026-12-01"

# 아래 KEY를 목록 응답의 objects[].key 값으로 교체
KEY='logs/v1/2026-12-01/010203004-550e8400-e29b-41d4-a716-446655440000.json'

# 저장된 배치 본문 조회
curl -fsSG "${auth[@]}" \
  --data-urlencode "key=$KEY" \
  "$BASE/v1/logs/object"

# 특정 키 이후 목록 (증분 시작점)
curl -fsSG "${auth[@]}" \
  --data-urlencode "startAfter=$KEY" \
  "$BASE/v1/logs"

# 다음 페이지 (CURSOR는 이전 응답의 cursor 값)
curl -fsSG "${auth[@]}" \
  --data-urlencode "cursor=$CURSOR" \
  "$BASE/v1/logs"
```

- 키 형식: `logs/v1/YYYY-MM-DD/HHmmssSSS-<uuid>.json` (UTC 기준 오름차순).
- `limit`은 `1..1000`, 기본값 `100`입니다.
- 목록 응답: `{ objects: [{ key, size, uploaded, etag }], truncated, cursor }`.
- 저장된 배치 형식: `{ schemaVersion: 1, id, receivedAt, count, client, meta, logs }` (전송 순서 보존).

### 증분 수집 절차 (서버 수집기 구현 시 참고)

1. 최초 수집은 전체 목록에서 시작합니다. 다음 수집부터는 마지막 체크포인트 시각에서 **2분을 뺀** 시각의 스템을 `startAfter`에 넣습니다(예: `2026-12-01T01:02:03.004Z` → `logs/v1/2026-12-01/010003004`). 자정 경계를 넘을 수 있도록 일반 증분 수집에서는 `date` 필터를 생략합니다.
2. `truncated`가 `true`이면 `startAfter`를 빼고 응답의 `cursor`를 전달해 끝까지 순회합니다(`cursor`와 `startAfter`를 동시에 보내면 `400`).
3. 전체 `key` 기준으로 중복을 제거하며 새 객체만 내려받아 로컬에 저장합니다. 모든 페이지가 안전하게 저장된 뒤에만 가장 큰 키의 시각을 새 체크포인트로 갱신합니다.

겹쳐 읽기는 동시 업로드 완료 순서 차이를 보완하며, 2분 이상 지연된 쓰기는 일별 재조회로 보완할 수 있습니다. 같은 내용을 다시 `POST`하면 새 키로 저장됩니다.

## 운영 및 개인정보

- 요청 IP, 쿠키, 인증 헤더는 저장하지 않습니다. 본문의 알려진 비밀키·인증 문자열·`endpoint`를 가리고 `scopeKey`는 배치 내부에서만 일관된 별칭(`scope-1`, `scope-2`, …)으로 치환합니다. 단, 자유 텍스트 에러 메시지에 포함된 개인정보까지 자동 보장할 수는 없으므로 전송 전 확인하세요.
- 브라우저/플러그인에서 호출할 때는 `credentials: 'omit'`을 사용하세요.
- 공개 수집 시 Cloudflare 관리 도메인에 `POST /v1/logs` 대상 Rate Limiting 규칙을 설정하는 것을 권장합니다.
- R2 버킷 공개 접근은 비활성화 상태로 유지하고, 서버 수집 주기와 복구 여유 기간을 고려해 R2 Object Lifecycle(예: 30일 만료)을 설정하세요.
