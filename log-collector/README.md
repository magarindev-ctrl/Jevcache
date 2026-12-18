# Jevcache 로그 수집기

Node.js 20 이상에서 외부 패키지 없이 실행되는 Cloudflare Worker 증분 로그 수집기입니다.

## 실행

```bash
cd log-collector
node --test
node collector.mjs --dry-run
node collector.mjs --once
node collector.mjs --status
node collector.mjs --reconcile-date 2026-12-01
```

## 설정

- `WORKER_BASE_URL`과 `PULL_API_TOKEN`은 각각 환경 변수를 우선합니다.
- 빠진 값은 `../log-worker/.env.pull` 또는 `--env-file <경로>`에서 읽습니다.
- 저장 경로의 우선순위는 `--data-dir <경로>`, 환경 변수 `COLLECTOR_DATA_DIR`, 이 스크립트 옆의 `data/` 순입니다.
- 운영에서는 HTTPS를 사용하고 인증 파일 권한은 `0600`으로 제한하세요.

## 수집 방식

기본 실행과 `--once`는 최초에 전체 목록을 읽고 이후에는 마지막 키 시각보다 2분 앞에서 시작합니다. 일반 증분 조회에는 날짜 필터를 사용하지 않아 UTC 자정 경계를 처리할 수 있습니다.

2분 이상 지연된 배치는 `--reconcile-date`로 해당 UTC 날짜를 다시 조회하세요. 이때 증분 체크포인트는 유지됩니다.

| 옵션 | 동작 |
|---|---|
| `--once` | 증분 수집 1회 실행. 기본 동작 |
| `--dry-run` | 목록만 조회하고 미저장 객체 수를 집계 |
| `--status` | 인증 없이 마지막 성공 상태 출력 |
| `--reconcile-date YYYY-MM-DD` | 지정한 UTC 날짜의 누락 배치 수집 |
| `--env-file <경로>` | 인증 설정 파일 지정 |
| `--data-dir <경로>` | 저장 디렉터리 지정 |

`--dry-run`은 날짜 옵션과 함께 사용할 수 있습니다. 파일 생성, 상태 갱신, 배치 다운로드를 수행하지 않습니다.

실행 결과는 한 줄 JSON으로 출력합니다.

```json
{"dryRun":false,"reconcileDate":null,"listed":12,"unseen":3,"savedBatches":3,"savedEvents":42}
```

실패하면 종료 코드 `1`을 반환합니다.

## 저장 구조

```text
data/
├── raw/
│   └── YYYY-MM-DD/
│       └── HHmmssSSS-<uuid>.json
├── events/
│   └── YYYY-MM-DD.ndjson
├── state.json
├── .pending.json
└── .lock
```

- `raw/`에는 원본 배치를 저장합니다. 같은 키의 파일이 있으면 다시 받지 않습니다.
- `events/`에는 키의 UTC 날짜별로 이벤트를 한 줄씩 추가합니다. 각 줄에 `_key`, `_batchId`, `_receivedAt`, `_client`, `_meta`를 붙입니다.
- `state.json`에는 전체 순회 성공 후 체크포인트, 실행 시각, 누적 건수를 기록합니다.
- `.pending.json`은 마지막 배치 추가 전의 바이트 위치와 누적 건수를 기록하는 임시 복구 파일입니다.
- `.lock`은 동시 쓰기를 막습니다. PID가 종료됐거나 30분 넘게 갱신되지 않은 잠금은 회수합니다.

## 중단 후 복구

같은 명령을 다시 실행하면 저장된 원본에서 NDJSON의 빠진 부분을 이어 씁니다. 이미 저장한 배치는 다시 다운로드하지 않습니다.

복구를 위해 저장 파일을 직접 수정하거나 개별 삭제하지 마세요.

## 5분마다 실행

아래 두 방법 중 하나를 선택하세요. 경로는 `pwd`와 `command -v node` 결과에 맞게 바꾸세요.

### systemd 사용자 타이머

`~/.config/systemd/user/`에 다음 두 파일을 만드세요.

```ini
# jevcache-collector.service
[Unit]
Description=Jevcache log collector

[Service]
Type=oneshot
ExecStart=/usr/bin/node %h/workspace/Jevcache/Jevcache/log-collector/collector.mjs --once
```

```ini
# jevcache-collector.timer
[Unit]
Description=Run Jevcache log collector every five minutes

[Timer]
OnStartupSec=1min
OnUnitInactiveSec=5min

[Install]
WantedBy=timers.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now jevcache-collector.timer
systemctl --user list-timers jevcache-collector.timer
journalctl --user -u jevcache-collector.service -n 20
```

로그아웃 후에도 실행해야 한다면 `loginctl enable-linger "$USER"`를 사용하세요.

### cron

`crontab -e`로 다음 줄을 추가하세요.

```cron
*/5 * * * * /usr/bin/node "$HOME/workspace/Jevcache/Jevcache/log-collector/collector.mjs" --once
```

필요하면 전날 UTC 로그를 매일 재조회하도록 추가할 수 있습니다.

```cron
15 1 * * * /usr/bin/node "$HOME/workspace/Jevcache/Jevcache/log-collector/collector.mjs" --reconcile-date "$(date -u -d yesterday +\%F)"
```

cron 실행 시각은 서버의 cron 시간대 설정을 따릅니다.
