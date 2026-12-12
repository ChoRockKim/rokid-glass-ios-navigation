# route server

Slack `/route` → 카카오 지오코딩 + 도보 경로 → 안경 WebSocket 으로 한 단계씩 전달.

```
Slack /route ─(Socket Mode)─> server ─> dapi.kakao.com (keyword, routing/walk)
                                 └─ ws://host:PORT/glass ─> 안경 앱
```

## 실행
```bash
cd server
npm install
cp .env.example .env   # 값 채우기 (또는 환경 변수로 직접)
npm run dev            # tsx watch
npm test               # 단위 테스트
npx tsx scripts/smoke-kakao.ts 강남역 선릉역   # 카카오 실 API 확인
```
`.env` 는 자동으로 읽지 않는다. `node --env-file=.env` 를 쓰거나 셸에서 export 할 것.

## Slack 명령 (선택)
`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` 이 둘 다 있을 때만 켜진다 (`src/slack.ts`). 지금은 iPhone 단축어가 같은 일을 하므로 없어도 된다.

| 명령 | 동작 |
|---|---|
| `/route 강남역 > 선릉역` | 경로 시작 (`->`, `→`, `강남역에서 선릉역` 도 됨) |
| `/route next` / `prev` | 다음/이전 단계 |
| `/route status` | 현재 단계 |
| `/route stop` | 종료 |

출발지를 안 쓰면(`/route 선릉역`) 폰에서 받은 마지막 위치(`POST /location`)에서 출발한다. 받은 위치가 없으면 출발지 필수.

Slack 앱 설정에 필요한 것: Socket Mode 켜기, App-Level Token(`connections:write`), 슬래시 커맨드 `/route`, 봇 스코프 `commands`.

## 폰 HTTP API (`API_TOKEN` 이 있을 때만 켜짐)
인증: `Authorization: Bearer <API_TOKEN>` 또는 `?token=`

| 요청 | 본문 | 설명 |
|---|---|---|
| `POST /location` | Overland `{"locations":[GeoJSON…]}` / `{"lat","lon","acc"}` / OwnTracks | 위치 반영. 응답 `{"result":"ok", index, offset, offRoute…}` |
| `POST /route` | `{"to":"왕십리역","lat":..,"lon":..}` 또는 `{"to","from"}` | 경로 시작. 출발지가 없으면 마지막 받은 위치. 응답에 `speech` |
| `POST /transit` | `{"to","lat","lon"}` 또는 `{"to","from"}` | 대중교통 후보 최대 5개 (`options`, `speech`). 안경에서 경로를 고르는 경우(`choosing: true`)엔 안경에 띄운 것과 같은 카드 `routes`(RouteCard[], 경로선 포함·실시간 없음)도 |
| `POST /transit/select` | `{"option":1}` | 후보 선택(1부터) → 안경 안내 시작 |

길찾기 흐름은 **새로 누른 요청이 이긴다** (`src/api.ts` 흐름 번호):
- 안경 `go`·`POST /route`·`POST /transit`·음성 검색이 올 때마다 새 흐름이 시작되고, 떠 있는 고르기는 바로 닫힌다(`choose-done`). 앞 흐름은 고르기를 띄우거나 안내를 시작하기 전에 자기가 최신인지 보고, 아니면 **아무것도 시작하지 않고 알림도 없이** 끝난다(로그 `flow N superseded`). 카카오 응답 순서가 뒤집혀도 마지막에 보낸 요청만 남는다. 찾는 사이 대체된 HTTP 요청은 `200 {"superseded":true,"speech":"새 요청으로 바뀌었습니다."}`.
- **대체된 고르기는 0번으로 가지 않는다.** 고르기 시간 초과(60초)만 지금처럼 0번(가장 빠른 길)으로 진행한다. 옛 `choose` id 로 온 `chosen` 은 무시.
- 같은 `/route`·`/transit` 본문이 30초 안에 다시 오면 단축어 재시도로 보고 지난 응답을 준다(새 흐름 아님). 본문에 `"fresh": true` 가 있으면(폰 앱이 다시 누름) 이것을 건너뛰고 새로 계산한다.
- 안내 중 새 길찾기가 오면 새 안내로 바뀌는 것은 그대로.
| `POST /nav` | `{"action":"next"\|"prev"\|"stop"}` | 수동 진행 |
| `GET /status` | | 현재 상태와 단계 목록 |

위치 추적 규칙 (`src/navigation.ts`):
- 경로선에 투영해 진행 거리를 구하고, 다음 회전 지점 12m 안이면 다음 단계로 넘긴다.
- 정확도 60m 초과, 이전보다 오래된 시각의 위치는 버린다.
- 경로선에서 35m(또는 정확도×1.5) 넘게 떨어지면 이탈. 3번 연속이면 현재 위치에서 재탐색 (30초 간격 제한).
- 수동 next/prev 후 60초 동안은 위치가 단계를 되돌리지 않는다.
- 안경에는 단계·이탈이 바뀌거나 남은 거리가 10m 단위로 바뀔 때만 보낸다.

대중교통 (`src/transit.ts`, `src/realtime.ts`):
- 카카오 `routing/publictraffic` 후보 → 고르면 [앞 도보(카카오 도보 API)] + [구간별 도보/버스/지하철] + [뒤 도보] 로 안경 단계를 만든다.
- 버스·지하철 단계: 타기 전 `🚌 421 3분 후 · 421 9분 후`, 탄 뒤(정류장에서 80m+ 진행) `🚌 421 탑승 중 / 성동구청 하차 · 약 2정거장`. 남은 정거장은 거리 비율 추정(정류장 좌표가 응답에 없음).
- 실시간 도착: 현재 또는 다음 단계의 아직 안 탄 구간만 `REALTIME_POLL_MS`(기본 20초)마다 조회. 키 없으면 꺼짐. **서울 지하철·버스 API 명세는 미검증** → 키를 받으면 `npx tsx scripts/probe-realtime.ts` 로 실제 응답 확인.
- 대중교통 중 이탈은 표시만 하고 도보 재탐색은 하지 않는다. 지하철 안에서는 GPS 가 안 잡혀 진행이 멈출 수 있다 (탭으로 넘김).
- Slack: `/route 대중교통 외대앞역 > 왕십리역` → `/route pick 3`

단축어 만드는 법: `../docs/ios-shortcuts.md`

```bash
API_TOKEN=... npx tsx scripts/simulate-walk.ts 37.5962 127.0633 왕십리역 20       # 경로 따라 걷기
API_TOKEN=... npx tsx scripts/simulate-walk.ts 37.5962 127.0633 왕십리역 20 600   # 600m 지점에서 이탈
```

## 안경 WebSocket 프로토콜
- 주소: `ws://HOST:PORT/glass`
- 인증: `Authorization: Bearer <GLASS_TOKEN>` (헤더를 못 넣는 클라이언트는 `?token=`)
- 서버 → 안경 (연결 직후 + 상태가 바뀔 때마다):
  ```json
  {"type":"step","index":1,"total":14,"turn":"left","line1":"← 외국어대교차로에서 좌회전","line2":"회기역앞교차로까지 662m · 이문로",
   "text":"← 외국어대교차로에서 좌회전 · 회기역앞교차로까지 662m · 이문로","distance":795,"remaining":662,"offRoute":false,"destination":"왕십리역 2호선"}
  {"type":"arrived","destination":"선릉역","text":"도착: 선릉역"}
  {"type":"idle","text":"경로 없음"}
  ```
  - step 의 선택 필드 (모든 클라이언트에 보냄, `map=1` 아니어도. 예전 클라이언트는 무시하면 된다):
    ```json
    {"type":"step", …, "snapped":true,"routeHeading":358,"nextPoint":{"lon":127.0628,"lat":37.5969}}
    ```
    - `snapped`: 실제 위치가 경로선 위에 붙었는지. 이탈 중이거나 위치를 아직 못 받았으면 `false`.
    - `routeHeading`: `snapped` 일 때만. 붙은 지점에서 경로 진행 방위(정수 도, 0~359, 북=0, 시계 방향). 미리보기 중이어도 **실제 위치** 기준. 안경이 "지금 보는 방향"을 길 방향으로 보정할 때 쓴다.
    - `nextPoint`: 지금 보여 주는 단계(미리보기면 **그 단계**)가 끝나는 지점 = 다음 동작 지점. 도보는 다음 회전 지점, 버스·지하철은 타기 전이면 탈 정류장, 탄 뒤면 내릴 곳. 모르면 없음.
    - step 은 위치가 올 때마다가 아니라 내용이 바뀔 때만 다시 나간다(남은 거리 10m 단위, 단계·이탈·실시간 등). `routeHeading` 은 15° 칸이 바뀔 때 다시 보낸다(359°와 1°는 같은 칸). 그 사이 값은 직전 step 의 값이 남는다.
- 안경 → 서버: `{"type":"next"}`, `{"type":"prev"}`, `{"type":"sync"}`
- 고르기 화면(`/glass?choose=1`): 서버 → `{"type":"choose","id":3,"title":"경로 선택 · 왕십리역","items":["① 18분 …"],"timeoutSec":60,"routes":[RouteCard…]}`,
  안경 → `{"type":"chosen","id":3,"index":0}` (취소 -1). `routes` 는 대중교통 후보일 때만 (`src/transit.ts` `RouteCard`):
  ```json
  {"minutes":18,"transfers":0,"fare":1500,"walkMinutes":6,
   "legs":[{"kind":"walk","minutes":3,"label":"","board":""},
           {"kind":"bus","minutes":12,"label":"146번 외 1","board":"외대앞",
            "live":[{"line":"341","etaSec":0,"text":"곧 도착"},{"line":"146","etaSec":192,"text":"4분"},{"line":"146","etaSec":540,"text":"9분"}],
            "liveAt":1765500000000},
           {"kind":"walk","minutes":3,"label":"","board":""}]}
  ```
  - `live`, `liveAt` 은 **선택 필드**. 첫 탑승 구간(첫 bus/subway leg)에만, 실시간 조회에 성공하고 도착 예정이 있을 때만 붙는다. 예전 클라이언트는 무시하면 된다.
  - `live`: 그 구간에서 탈 수 있는 노선(지하철은 진행 방향까지)만, 노선마다 가까운 2개, 빨리 오는 노선부터. `etaSec` 는 **choose 를 보내는 시각 기준** 남은 초(모르면 `null`, 예: 지하철 "2역 전"), `text` 도 같은 기준의 짧은 표시. 기억해 둔 값을 다시 쓸 때는 지난 시간만큼 빼서 보낸다(0 아래로는 안 감). 클라이언트는 받은 시각부터 `etaSec` 로 카운트다운하면 된다.
  - `liveAt`: 원래 조회 시각(ms, 서버 시계, **참고용**). 정류장별로 버스 1분·지하철 20초(`REALTIME_POLL_MS`) 동안 기억한 값을 다시 쓸 수 있어 보낸 시각보다 이를 수 있다. `etaSec` 는 이미 보내는 시각 기준으로 맞춰 있으므로 계산에 쓰지 않는다 (폰과 서버 시계가 어긋날 수 있음).
  - 경로선 (선택 필드, 폰 화면이 지도에 경로마다 선을 그린다):
    - `legs[].path`: 그 구간의 경로선 `[[경도, 위도], …]` (카카오 대중교통 응답의 구간 좌표).
    - `walkBefore`, `walkAfter` (카드 최상위): 카카오 대중교통 응답에 없는 앞뒤 도보(출발지 → 첫 탑승지, 마지막 하차지 → 도착지)의 경로선. 고르면 안내가 쓰는 것과 **같은** 카카오 도보 경로다(같은 조건으로 구하고 10분 기억해서 안내 시작 때 그대로 쓴다). 그래서 지도 선 순서는 `walkBefore` → `legs[0].path` … → `walkAfter`. 짧거나(30m 미만) 못 구했으면(카카오 실패·3초 초과) 없음. `legs` 에는 넣지 않는다(예전 화면의 막대·`walkMinutes` 가 바뀌지 않게).
    - 크기: Douglas–Peucker(허용 오차 4m) 뒤 소수 5자리(약 1m). 카드 하나의 선(앞뒤 도보 포함) 점 합이 400개를 넘으면 허용 오차를 두 배씩 키워 다시 줄인다. 실제 응답 fixture 카드 하나 약 1 KB, 아주 구불구불한 경로 5장도 약 16 KB.
    - `walkBeforeMin`/`walkBeforeM`, `walkAfterMin`/`walkAfterM` (카드 최상위, 선택): 앞뒤 도보를 구했을 때 카카오 도보 길찾기의 시간(분, `max(1, round(초/60))` — 다른 구간과 같은 식)과 거리(m, 정수). 선이 짧아 `walkBefore` 가 빠져도 시간은 있다. 앞뒤 도보를 안 구했거나(30m 미만) 못 구했으면(실패·3초 초과) 없음. `minutes`·`walkMinutes`·단축어 문장에는 **넣지 않는다**(예전 클라이언트 그대로).
    - 예: `"path":[[127.06283,37.59692],[127.05891,37.58017]]`, `"walkBefore":[[127.0629,37.5949],[127.0631,37.5958],[127.06283,37.59692]]`
  - choose 를 보내기 직전에 경로들의 첫 탑승지를 한꺼번에 조회한다(같은 정류장·역은 한 번). 최대 3초 기다리고, 늦거나 실패하거나(버스 한도 초과 포함) 키가 없으면 그 카드만 `live` 없이 보낸다. 길안내 실시간과 같은 조회 코드·버스 하루 한도를 쓴다 (`src/cardlive.ts`).
- 헬스 체크: `GET /healthz`
- **브라우저 안경 화면: `GET /viewer`** — 페이지 전체가 480×282 dp. 화면은 칠하지 않고 얇은 테두리만, 페이지 바탕은 검정. 화면 탭·Enter·↓ 다음, ↑ 이전. `/viewer?token=…` 로 한 번 열면 토큰을 그 브라우저에 저장하고 주소창에서 지운다. `?geo=1` 이면 브라우저 위치 전송.
  - **미니맵(배경 SVG):** 나는 아래 가운데, 진행 방향이 위, 1m=0.75px. 내 경로(녹색, 버스·지하철은 점선), 다음 회전 ◆, 주변 도로(흐린 선, OpenStreetMap Overpass, 반경 250m, 120m 이동 시 재조회). 도로 조회가 실패해도 경로는 그린다.
  - 미니맵 메시지(`map-route`, `map-pos`, `map-roads`)는 `/glass?map=1` 로 연결한 클라이언트에만 보낸다. AIUI 앱은 모르는 type 을 "경로 없음"으로 처리하므로 보내지 않는다.
  - 좌표 정리(`src/wire.ts`, 보내기 직전 한 곳): 선 안에서 **같은 점이 연달아 나오지 않는다**(길이 0 구간 없음). 카카오 도보 단계를 이어 붙이면 이음매 점이 두 번 들어가고, 소수 6자리 반올림 뒤 같아지는 점도 있어서 서버가 뺀다. 위치 추적에 쓰는 내부 점은 그대로다.
    - `map-route`: `segments[i]` 는 `steps[i]`·`turns[i]`·`stops[].step` 과 번호로 짝이라 **구간을 빼지 않는다**. 서로 다른 점이 1개뿐인 구간은 `[p, p+경도 0.000001]`(약 0.09 m) 두 점으로 보낸다. 점이 없던 구간은 앞 구간 끝점(없으면 뒤 구간 첫 점)으로 같은 방식.
    - `map-roads`: 점 2개 미만인 도로선은 빼고 `major`·`kinds` 도 같은 번호로 함께 뺀다. 서로 다른 점 3개 미만인 건물은 뺀다(닫는 끝점이 첫 점과 같은 것은 그대로).
    - `choose`·`/transit` 의 `RouteCard` 경로선(`path`, `walkBefore`, `walkAfter`): 중복을 빼고 2점 미만이면 그 필드를 뺀다.
  - Overpass 호출은 클라우드 개발 세션에서 연결이 끊겨(TLS 단계 reset) 미확인. Railway 에서 `roads:` 로그로 확인할 것.

## 프록시
`HTTPS_PROXY` 가 있으면 카카오 fetch 와 Slack Socket Mode WebSocket 을 그 프록시로 보낸다 (`src/proxy.ts`). Node 기본 fetch 와 Slack WebSocket 은 프록시 환경 변수를 스스로 읽지 않는다.

## 검증 상태 (2026-11-04)
| 항목 | 상태 |
|---|---|
| 카카오 키워드 검색, 도보 경로 (서버 코드로) | 직접 실행 확인 |
| 안경 WS 인증(정상 토큰 연결, 틀린 토큰 401), 초기 메시지 | 로컬 클라이언트로 확인 |
| Slack Socket Mode 연결 | 확인 |
| Slack `/route 외대앞역 > 왕십리역` → 카카오 32단계 → 안경 WS 1단계 push | 실제 Slack 에서 확인 |
| `/route next` → 안경 WS 2단계 | 확인 |
| 단계 병합·회전 방향 (외대앞→왕십리 32→14~15단계) | 실제 카카오 응답으로 확인 |
| `/location` 자동 진행·남은 거리·이탈·재탐색 | 실제 경로 좌표로 만든 가짜 위치로 확인 (`simulate-walk.ts`). 실제 걸어 본 것 아님 |
| 대중교통 후보·선택·안경 단계 (외대앞→왕십리, 273번→경의중앙선) | 실제 카카오 응답으로 확인 |
| 실시간 도착 폴링 | 지하철: Railway 에서 실제 호출 성공 (실시간 전용 키 필요). 버스: 키 없음, 미호출 |
| Railway 배포 + Slack `/route`·대중교통 | 실제 확인 (`https://route-server-production.up.railway.app`) |
| iPhone 단축어 "길안내" (현재 위치 → /route → 음성) | 실기 확인 |
| iPhone 단축어 "대중교통" (후보 선택 → 안내 시작) | 실기 확인 |
| 버스 실시간 | 호출은 나감. 키 미활성으로 401 `등록되지 않은 서비스키` (2026-11-04 06:01) |
| Overland 실기 | 미확인 |
| 안경 앱 연동 | 로컬 검증 필요 (안경) |

클라우드 세션(프록시 환경)에서 돌릴 때 허용 도메인에 필요한 것: `dapi.kakao.com`, `slack.com`, `wss-primary.slack.com`, `hooks.slack.com`(슬래시 커맨드 응답).

Slack 앱 DM에서 쓰려면 App Home → Messages Tab 켜고 "Allow users to send Slash commands and messages from the messages tab" 체크.
