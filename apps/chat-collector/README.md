# chat-collector

Fastify API로 스트리머별 수집을 관리하고 `soop-chat`의 모든 프로토콜 이벤트를 SQLite에 저장합니다. Node.js **24.10 이상**이 필요합니다.

이 프로젝트는 OpenAI Codex로 만들어졌습니다.

## 실행

앱 디렉토리에서 `.env.example`을 `.env`로 복사하고 두 키를 설정합니다. 각각 다음 명령으로 생성할 수 있습니다.

```sh
node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('hex'))"
node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('base64'))"
```

첫 번째 결과를 `COLLECTOR_API_KEY`, 두 번째 결과를 `COLLECTOR_SECRET_KEY`에 넣습니다.

| 환경 변수                | 설명                                                                           |
| ------------------------ | ------------------------------------------------------------------------------ |
| `COLLECTOR_API_KEY`      | 모든 API의 Bearer 인증 키, 필수                                                |
| `COLLECTOR_SECRET_KEY`   | SOOP 계정 비밀번호 암호화용 Base64 32바이트 키, 필수                           |
| `COLLECTOR_CORS_ORIGINS` | 브라우저 직접 호출을 허용할 출처 목록. 쉼표로 구분하며 미설정 시 CORS 비활성화 |
| `HOST`                   | 기본 `0.0.0.0`                                                                 |
| `PORT`                   | 기본 `3000`                                                                    |

저장된 계정을 복호화하려면 재시작할 때도 같은 암호화 키를 사용해야 합니다. 키는 DB와 별도로 보관합니다.

저장소 루트에서 실행합니다.

```sh
pnpm --filter chat-collector dev

pnpm --filter chat-collector start

pnpm --filter chat-collector typecheck
pnpm --filter chat-collector test
pnpm --filter chat-collector exec biome check src test package.json tsconfig.json
```

개발 실행은 Node 내장 TypeScript 실행과 `--watch`를 사용합니다. 데이터 경로는 실행 디렉토리에 관계없이 앱의 `data/`입니다. 동일 데이터 디렉토리에 대한 수집기는 한 프로세스로 운영합니다.

SQLite 연결과 쿼리는 전부 메인 스레드 밖에서 실행합니다. 공용 설정 워커가 `_settings.db`를 관리하고, 별도 워커가 `_chat-queue.db`에 수신한 이벤트를 기록합니다. 스트리머별 워커는 각자의 `<streamerId>.db`에서 채팅 저장·방송 통계·일반 조회를 처리합니다. SELECT·다운로드·방송 삭제는 별도 자식 프로세스에서 실행합니다. 메인 스레드는 HTTP API와 SOOP 연결을 처리합니다.

스트리머 워커는 등록 또는 첫 DB 접근 때 생성하고 프로세스 종료까지 재사용합니다. 중지·등록 해제 후에도 보존된 기록을 조회할 수 있도록 유지하며, 대소문자만 다른 ID는 같은 워커를 사용합니다.

채팅은 수신 시점의 데이터와 원본 바이트를 복사해 디스크 대기열에 먼저 커밋합니다. 스트리머 DB는 이벤트를 수신 순서대로 최대 256개씩 묶어 방송 통계와 함께 커밋합니다. DB 쓰기가 실패하면 대기열에 남겨 자동 재시도하며, 재시작할 때도 중복 없이 남은 작업을 이어갑니다. 중지·정상 종료 시 처리 중인 저장을 기다립니다. 대기열 파일도 `data/`에 있으므로 백업 시 함께 보존합니다.

메모리 고갈을 막는 스트리머별 10,000건 한도는 디스크 대기열에 아직 커밋되지 않은 작업에 적용합니다. 대기열 자체에 쓰지 못하거나 이 한도를 초과하면 해당 연결을 `STORAGE_ERROR`로 닫고, 수집이 활성화된 동안 10초 간격으로 다시 시도합니다. 대기열 워커나 프로세스를 재시작하면 디스크 대기열에 커밋된 작업부터 복구합니다.

한 스트리머의 DB 작업이 지연되면 해당 스트리머의 저장·일반 조회가 기다리지만 다른 스트리머의 저장과 설정·제어 API는 계속 처리합니다. 전체 방송 목록과 방송 번호 검색은 모든 스트리머의 결과를 모으므로 느린 대상의 영향을 받을 수 있습니다. 스트리머 워커가 종료되면 진행 중인 요청을 실패 처리하고 다음 DB 접근 때 다시 생성합니다.

## Docker 실행

앱 디렉토리의 `compose.yaml`은 공식 `node:24-bookworm-slim` 이미지를 그대로 사용합니다. Dockerfile, 이미지 빌드, 별도 배포 폴더와 앱 빌드가 필요하지 않습니다. 컨테이너에서 pnpm 12.6.0과 잠금 파일에 지정된 워커의 운영 의존성을 설치한 뒤 `node src/index.ts`로 실행합니다.

`apps/chat-collector/.env`가 없다면 `.env.example`을 복사하고 필수 키 두 개를 설정합니다. `apps/chat-collector` 디렉토리에서 다음 명령을 실행합니다.

```sh
docker compose up -d
docker compose logs -f chat-collector
docker compose down
```

소스는 읽기 전용으로 마운트하고 Linux용 의존성은 별도 Docker 볼륨에 저장합니다. 호스트의 `node_modules`와 공유하지 않습니다. 컨테이너를 시작할 때 설치 명령을 실행하므로 npm 레지스트리에 접근할 수 있어야 합니다. 소스 변경 후에는 `docker compose restart chat-collector`로 적용합니다.

DB는 로컬 `apps/chat-collector/data/`를 컨테이너의 앱 `data/`에 직접 연결해 저장합니다.

API는 호스트의 3000번 포트로 공개합니다. Docker에서는 `HOST=0.0.0.0`, `PORT=3000`을 사용하며 호스트 포트를 바꾸려면 Compose의 `ports` 왼쪽 값을 수정합니다. 환경 변수나 Compose 설정을 변경했으면 `docker compose up -d --force-recreate`로 적용합니다.

Node의 내장 TypeScript 실행은 타입을 제거하고 실행하며 타입 검사를 수행하지 않습니다. 이 워커는 지원되는 문법과 `.ts` 확장자 import를 사용하므로 직접 실행할 수 있습니다. 코드 변경 검증에는 별도로 `pnpm --filter chat-collector typecheck`를 사용합니다.

## 수집 동작

- 채팅방 정보는 먼저 직접 조회합니다. SOOP이 지역 제한(`region`)을 반환하고 프록시가 설정되어 있으면 해당 조회와 필요한 방 비밀번호 검증만 프록시로 다시 요청합니다. 방송 상태 조회, 계정 로그인, 채팅 WebSocket 연결에는 이 프록시를 사용하지 않습니다. 프록시에서도 지역 제한이 확인되면 해당 방송의 자동 접속을 중단합니다.
- 영문·숫자 6~12자 ID로 등록하며 대소문자가 다른 같은 ID는 동일 대상으로 취급합니다. 등록만 하면 수집은 중지 상태입니다.
- 시작 즉시 방송을 확인하고 미연결 상태에서는 10초 간격으로 재시도합니다. 수집 중에는 로그인 없이 공개 방송 상태를 30초 간격으로 확인합니다. 방송 없음이 두 번 연속 확인되면 종료를 기록하고 대기 상태로 전환합니다. 새 방송 번호가 확인되면 즉시 접속을 시도합니다. 조회 오류나 타임아웃은 연속 확인 횟수를 초기화하고 현재 연결을 유지합니다.
- 방송별 첫 이벤트를 저장할 때 접속 직전 공개 방송 조회에서 받은 원문 제목(`broadTitle`)도 기록합니다. 조회한 방송 번호와 실제 접속한 방송 번호가 다르거나 유효한 제목이 없으면 `null`로 기록합니다. 같은 방송에서는 제목이 바뀌거나 수집을 다시 시작해도 최초 기록을 유지합니다.
- SOOP 계정이 설정되어 있으면 성인 인증·구독플러스·로그인 필요 등 접근 제한 응답을 받을 때 재로그인한 뒤 같은 접속 시도에서 한 번 더 요청합니다. 그래도 제한되거나 방 비밀번호 오류가 확인되면 해당 방송에는 자동으로 접속을 재시도하지 않습니다. 10초마다 공개 방송 번호만 확인하며, 다른 번호의 새 방송이 시작하면 최신 설정으로 접속합니다. 조회 실패나 방송 종료만으로는 제한을 해제하지 않습니다.
- SOOP 계정 사용 중 채팅 인증 정보(`TK`·`FTK`) 누락으로 `CHANNEL_RESOLUTION_FAILED`가 발생하면 인증 세션을 갱신하고 같은 접속 시도에서 한 번 더 요청합니다. 갱신 후에도 실패하면 기존의 10초 간격 재시도를 따릅니다.
- 방송 종료 후 다음 방송을 감시하고, 시작 상태는 재시작 후 자동 재개됩니다. 전체 시작은 현재 등록된 대상에만 적용됩니다.
- 일반 채팅, 이모티콘, 후원, 입퇴장, 시스템 이벤트와 `unknown`을 저장합니다. 원본 패킷이 있는 디코딩 오류는 `protocolError`로 저장합니다.
- 새 방송이 확인되면 이전 방송의 DB 쓰기 완료를 기다리지 않고 채팅방에 접속합니다. 이전 방송의 종료 기록은 디스크 대기열에서 이벤트와 함께 순서대로 처리합니다.
- 방 비밀번호와 SOOP 계정 정보의 변경·해제는 현재 연결을 유지하고 다음 연결부터 반영됩니다. 자동 재시도, 중지 후 시작, 프로세스 재시작 시 최신 설정을 사용합니다.
- 설정 변경만으로는 제한된 방송을 재시도하지 않습니다. 접근 제한 상태에서 개별·전체 시작 API를 호출하면 제한 상태를 초기화하고 같은 방송에도 최신 설정으로 즉시 접속을 시도합니다. 수집 중·연결 중인 대상은 현재 작업을 유지하므로 관리자 화면의 재시도 버튼으로 해당 대상만 다시 시도할 수 있습니다. 제한 기록은 현재 수집 세션에서만 유지하며 DB에 저장하지 않습니다. 중지 후 시작이나 프로세스 재시작으로도 다시 시도할 수 있습니다.
- 등록 해제는 기록을 보존합니다. 재등록하면 같은 파일을 사용합니다. 수집 중인 방송을 삭제하려면 먼저 해당 스트리머를 중지합니다.

## 채팅 보존 기간

스트리머별 `retentionDays`로 보존 일수를 설정합니다. 기본값 `0`은 무제한 보존이며 자동 삭제를 하지 않습니다. 신규 등록할 때 지정하거나 기존 스트리머를 수정할 수 있습니다.

```json
{ "streamerId": "streamer123", "retentionDays": 30 }
```

`PATCH /api/streamers/streamer123`으로 보존 기간을 변경합니다. 자동 삭제를 해제하려면 `retentionDays`를 `0`으로 설정합니다.

```json
{ "retentionDays": 30 }
```

- 일수는 0 이상의 정수이며, 밀리초 환산이 JavaScript 안전 정수 범위를 넘는 값은 허용하지 않습니다. `null`, 음수, 소수, 문자열도 허용하지 않습니다.
- 기준은 방송의 최초 채팅 수집 시각인 `first_collected_at`입니다. 1일은 24시간이며, 이 시각으로부터 지정한 기간이 지난 방송을 `broadcast_no` 단위로 관련 이벤트까지 전부 삭제합니다. 최근 채팅 시각과 방송 종료 시각은 기준에 영향을 주지 않습니다.
- 프로세스 시작 시 수집 자동 재개를 시작한 뒤 정리를 한 번 실행하고, 정리가 끝나면 24시간 뒤 다음 정리를 실행합니다. 별도 NAS 예약 작업은 필요하지 않습니다.
- 현재 수집·재접속 중인 방송은 보호합니다. 방송 번호를 확인 중이거나 재접속을 위해 연결을 정리 중인 대상도 삭제를 보류하고 다음 정리 때 다시 확인합니다.
- 중지한 스트리머도 정리 대상입니다. 등록 해제한 스트리머는 자동 삭제에서 제외하며 보존 설정은 유지합니다. 재등록 시 일수를 생략하면 이전 설정을 재사용하고, 지정하면 덮어씁니다.
- 설정 변경은 다음 정리 또는 프로세스 재시작 시 적용됩니다. 보존 일수만 수정하면 채팅 연결을 재시작하지 않습니다. 정리 중 일부 대상의 삭제가 실패하면 로그에 남기고 다른 대상과 다음 정리는 계속 처리합니다.

이 버전은 새 `_settings.db` 스키마를 전제로 합니다. 기존 DB에 `retention_days`를 추가하는 마이그레이션이나 기존 DB 자동 삭제는 수행하지 않습니다.

## API

모든 요청에 `Authorization: Bearer <COLLECTOR_API_KEY>`를 지정합니다. JSON 요청은 `Content-Type: application/json`을 사용합니다.

어드민 웹페이지에서 직접 연결하려면 `COLLECTOR_CORS_ORIGINS=http://localhost:5173,http://localhost:4173`처럼 정확한 출처를 지정하고 서버를 재시작합니다. 출처에는 경로나 마지막 `/`를 넣지 않습니다. 와일드카드는 허용하지 않습니다. CORS OPTIONS 사전 요청은 인증 없이 처리하지만 실제 API 요청에는 Bearer 인증이 필요합니다. 허용한 출처에서 오류 응답도 읽을 수 있습니다. 출처 허용은 인증을 대체하지 않습니다.

| 메서드 | 경로                                               | 요청·동작                                                                                                                  |
| ------ | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/streamers`                                   | `{ "streamerId": "streamer123", "roomPassword": "optional", "retentionDays": 30 }`, 비밀번호·보존 일수는 선택, 등록 후 201 |
| GET    | `/api/streamers`                                   | 등록된 전체 대상과 상태                                                                                                    |
| PATCH  | `/api/streamers/:streamerId`                       | `roomPassword`, `retentionDays` 중 하나 이상 수정, 생략한 값은 유지, 방 비밀번호는 `null`이면 해제                         |
| DELETE | `/api/streamers/:streamerId`                       | 중지·등록 해제, 기록 보존, 204                                                                                             |
| POST   | `/api/collection/start/:streamerId`                | 개별 시작                                                                                                                  |
| POST   | `/api/collection/stop/:streamerId`                 | 개별 중지                                                                                                                  |
| POST   | `/api/collection/start`                            | 현재 등록된 전체 대상 시작                                                                                                 |
| POST   | `/api/collection/stop`                             | 전체 중지                                                                                                                  |
| GET    | `/api/settings`                                    | `username`, `passwordConfigured`, `regionProxyOrigin` (인증 정보를 제외한 프록시 주소 또는 `null`) |
| PATCH  | `/api/settings`                                    | `{ "regionProxyUrl": "http://proxy.example.com:3128" }`, `null`이면 해제. 계정과 별도 요청으로 변경 |
| PATCH  | `/api/settings`                                    | `{ "username": "account", "password": "secret" }`, 둘 다 `null`이면 해제                                                   |
| GET    | `/api/broadcasts`                                  | 등록 해제된 대상까지 포함한 전체 방송                                                                                      |
| GET    | `/api/broadcasts/:streamerId`                      | 해당 스트리머의 전체 방송                                                                                                  |
| DELETE | `/api/broadcasts/:broadcastNo`                     | 방송·관련 이벤트 삭제, 204                                                                                                 |
| GET    | `/api/broadcasts/:broadcastNo/download?format=db`  | 특정 방송의 독립 SQLite 파일 (`.db`)                                                                                       |
| GET    | `/api/broadcasts/:broadcastNo/download?format=csv` | 특정 방송의 CSV                                                                                                            |
| POST   | `/api/query/:streamerId`                           | `{ "sql": "SELECT ..." }`                                                                                                  |

시작·중지는 반복 호출해도 안전합니다. 대상 목록의 `state`는 `stopped`, `waiting`, `connecting`, `collecting`, `error`이며, `enabled`는 저장된 시작 여부입니다. 목록·등록·수정·수집 제어 응답에 `retentionDays`와 평문 방 비밀번호 `roomPassword`를 포함합니다. 방 비밀번호가 없으면 `null`입니다. SOOP 계정 비밀번호는 반환하지 않습니다.

방송 목록은 **페이지네이션 없이 배열 전체**를 반환하며 `first_collected_at` 내림차순, 스트리머 ID·방송 번호 오름차순으로 정렬합니다. 최초 수집 시점의 방송 제목 `title`을 포함한 DB 컬럼에 `collecting`을 추가해 반환합니다.

입력·SQL 오류는 400, API 인증 실패는 401, 없는 대상·방송은 404입니다. 중복 등록·여러 DB에 존재하는 동일 방송 번호·수집 중 방송 삭제는 409입니다. 오류 응답은 `{ "message": "..." }`입니다.

### SELECT 조회

```json
{
  "sql": "SELECT type, COUNT(*) AS count FROM events WHERE broadcast_no = '123456' GROUP BY type"
}
```

```json
[
  { "type": "chatMessage", "count": 1200 },
  { "type": "ogqEmoticon", "count": 30 }
]
```

조회 대상은 지정한 스트리머 DB이며 등록 해제된 대상도 조회할 수 있습니다. `_settings.db`는 조회할 수 없습니다. 단일 SELECT, SELECT 기반 CTE·JOIN·집계를 지원합니다. 쓰기·DDL·복수 문장·PRAGMA·ATTACH·DETACH·확장 로딩은 읽기 전용 연결과 SQLite authorizer로 차단합니다.

결과는 객체 배열이며 중복 컬럼명은 별칭을 지정해야 합니다. BLOB은 Base64 문자열, 안전 정수 범위를 넘는 INTEGER는 십진 문자열, 빈 결과는 `[]`로 반환합니다. 자동 행 제한은 없으므로 필요한 범위는 직접 `WHERE`·`LIMIT`으로 지정합니다.

조회는 별도 **Node 자식 프로세스**에서 실행합니다. SQLite의 동기 네이티브 실행은 `worker_threads.terminate()`로 즉시 중단되지 않으므로, 60초 제한과 실제 실행 중단을 보장하기 위해 프로세스 격리를 사용합니다. 시간 초과는 504이며 클라이언트 연결 종료·서버 종료 시에도 조회 프로세스를 종료합니다.

### 다운로드

수집 중에도 다운로드할 수 있습니다. SQLite에는 해당 방송의 `broadcasts` 한 행과 관련 `events`만 포함합니다. 커밋된 WAL 데이터까지 읽고 단일 파일로 제공하며 완료·취소·실패 후 임시 파일을 정리합니다.

CSV 헤더는 `events` 컬럼명과 순서 그대로입니다.

```text
id,broadcast_no,type,opcode,received_at,data,raw_flags,raw_payload
```

이벤트 ID 순서로 출력하며 UTF-8 BOM·CRLF·CSV 이스케이프를 적용합니다. `data`는 JSON 문자열이고 `raw_payload`는 Base64 문자열입니다. CSV 읽기는 시작 시점의 스냅샷을 유지합니다.

SQLite 파일 생성과 CSV 읽기는 별도 프로세스에서 수행합니다. CSV는 전체 결과를 메모리에 만들지 않고 스트리밍하며, 클라이언트가 연결을 끊거나 서버가 종료되면 내보내기 프로세스와 임시 파일을 정리합니다.

## 데이터 스키마

`data/_settings.db`:

- `settings`: 단일 `id=1`, `soop_username`, `soop_password_ciphertext`, `soop_password_iv`, `soop_password_tag`, `region_proxy_url`, `updated_at`. 기존 DB에는 시작 시 `region_proxy_url`을 추가합니다.
- `streamers`: `streamer_id`(대소문자 무시 PK), `room_password`, `retention_days`(INTEGER, NOT NULL, 기본값 0, 0 이상), `registered`, `enabled`, `created_at`, `updated_at`.

`data/<streamerId>.db`:

- `broadcasts`: `broadcast_no`(PK), `streamer_id`, `first_collected_at`, `last_collected_at`, `ended_at`, `event_count`, `title`(TEXT, NULL 허용).
- `events`: `id`(PK), `broadcast_no`(외래 키·연관 삭제), `type`, `opcode`, `received_at`, `data`(유효 JSON), `raw_flags`, `raw_payload`(BLOB).
- 인덱스: 방송 수집 시각과 방송별 이벤트 ID. 모든 테이블은 `STRICT`입니다.

스트리머 DB를 처음 열 때 `broadcasts`에 `title` 컬럼이 없으면 자동으로 추가합니다. 기존 방송의 제목은 `NULL`로 유지합니다.

시각은 UTC Unix epoch 밀리초, 방송 번호는 TEXT입니다. `ended_at`은 실제 종료 확인 시각으로 수동 중지·일시적 연결 끊김에는 설정하지 않습니다. 최초·최근 수집 시각은 이벤트 수신 시각이며 실제 방송 시작 시각과 다릅니다.

계정 비밀번호만 AES-256-GCM으로 암호화합니다. 계정 ID·방 비밀번호·인증 정보를 포함한 프록시 URL은 평문으로 저장합니다. 설정 DB와 백업에 대한 접근을 제한하세요. 인증 티켓은 메모리에만 보관합니다. `raw_flags`는 헤더의 두 자리 플래그이며 사용자 권한 플래그와는 다릅니다. `raw_payload`는 헤더를 제외한 본문의 원본 바이트로 다시 해석할 때 사용합니다.

운영 DB의 쓰기 연결에는 `auto_vacuum=FULL`, `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON`, `busy_timeout=5000`, `wal_autocheckpoint=1000`을 적용합니다. 삭제 후 체크포인트는 활성 읽기를 기다리지 않고 시도하며, 지연된 공간은 읽기가 끝난 후 재사용·회수됩니다. 자동 삭제는 스트리머별 보존 일수에 따르며 용량에 따른 자동 삭제는 없습니다.

방송 삭제는 별도 프로세스에서 실행합니다. 삭제가 끝날 때까지 같은 스트리머 DB의 후속 쓰기는 대기하며, SOOP 접속과 디스크 대기열 기록은 계속됩니다. 삭제 대상 방송에 디스크 대기열 작업이 남아 있으면 409로 응답하고 자동 정리는 해당 방송을 건너뜁니다.
