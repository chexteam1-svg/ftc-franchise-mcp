# 공정거래위원회 가맹사업 정보 MCP 서버

공공데이터포털(data.go.kr) 공정거래위원회 가맹사업 API를 MCP 도구로 노출합니다.

버전 **1.2.1** · 최종 점검 2026-09-14

---

## 1. 도구 목록

| 도구 | 하는 일 | 필요한 활용신청 |
|---|---|---|
| `ftc_search_franchise_stats` | 브랜드별 가맹점 현황 검색 (브랜드명·법인명·업종 부분일치, 전수 검색) | ✅ 완료 |
| `ftc_get_industry_summary` | 업종대분류별 브랜드 수·가맹점 수·평균매출 전수 집계 | ✅ 완료 |
| `ftc_get_franchise_overview` | 가맹본부·브랜드·가맹점 전체 및 신규 등록 수 (전년 대비) | ✅ 완료 |
| `ftc_compare_brands` | 여러 브랜드 나란히 비교 | ✅ 완료 |
| `ftc_get_brand_registry` | 가맹본부 식별정보 (사업자등록번호·법인등록번호·대표자명·주요상품명) | ✅ 완료 |
| `ftc_get_area_avg_sales` | 지역별 업종별 평균 매출액 / 평당 매출 | ✅ 완료 |
| `ftc_get_brand_timeline` | 브랜드 연도별 추이 + 결측·급변·법인불일치 자동 경고 | ✅ 완료 |
| `ftc_check_api_access` | 서비스별로 인증키가 실제 통하는지 진단 | — |

**"MCP가 안 된다" 싶을 때 먼저 `ftc_check_api_access` 를 호출하세요.** 서버 연결
문제인지, 특정 서비스 활용신청 누락인지, 트래픽 초과인지 구분해줍니다.

---

## 2. 사용하는 API (기관코드 1130000)

| 서비스 | 엔드포인트 | 유형 | 상태 |
|---|---|---|---|
| 브랜드별 가맹점 현황 | `FftcBrandFrcsStatsService/getBrandFrcsStats` | REST | ✅ 활용신청 완료 |
| 브랜드 목록 정보 | `FftcBrandRlsInfo2_Service/getBrandinfo` | REST | ✅ 활용신청 완료 (2026-09-14) |
| 지역별 업종별 평균매출 | `FftcAreaIndutyAvrStatsService/getAreaIndutyAvr{Out,Whrt,Srvc}Stats` | REST | ✅ 활용신청 완료 (2026-09-14) |

data.go.kr은 **서비스마다 활용신청이 따로 필요**합니다. 인증키는 하나여도, 신청하지
않은 서비스는 `HTTP 403` + `SERVICE_KEY_IS_NOT_REGISTERED_ERROR (code 30)`을
반환합니다. 개발단계는 자동승인이라 신청 즉시 쓸 수 있습니다.

### 정보공개서 API (아직 붙이지 못한 것)

| 데이터셋 | 유형 | 왜 못 붙었나 |
|---|---|---|
| [정보공개서 목록 조회](https://www.data.go.kr/data/15125569/openapi.do) | LINK, XML 전용 | `apis.data.go.kr` 로 직접 호출 불가 |
| [정보공개서 본문 조회](https://www.data.go.kr/data/15125571/openapi.do) | LINK, XML 전용 | 같음 |

두 API는 유형이 **LINK**입니다. data.go.kr이 게이트웨이 역할을 하지 않고 공정위
자체 시스템이 직접 제공하기 때문에, 데이터셋 페이지에 엔드포인트가 표시되지
않습니다. 활용신청 후 제공되는 명세를 받아야 도구로 붙일 수 있습니다.

**즉, 가맹본부 재무상황·가맹점 부담금·인테리어 비용 같은 정보공개서 상세는
현재 이 MCP로 조회할 수 없습니다.** franchise.ftc.go.kr 열람 화면에서 직접 확인해야
합니다. 통계 API 수치와 정보공개서 수치는 기준이 달라 한 표에 섞으면 안 됩니다
(예: 보돌미역 2024년 가맹점 수 — 통계 API 46개 vs 정보공개서 50개).

---

## 3. 성능 — 왜 예전엔 50초가 걸렸나

이 API는 **서버측 필터를 전혀 지원하지 않습니다.** `brandNm`·`corpNm`·
`indutyLclasNm`·`indutyMlsfcNm` 을 넣어도 무시하고 전체를 반환합니다 (2026-08-28 검증).
그래서 브랜드명 검색은 전량을 받아 클라이언트에서 필터링해야 합니다.

| | 1.0.0 | 1.1.0 |
|---|---|---|
| 페이지 크기 | 100건 | **10,000건** (API 상한, 11,834는 거부됨) |
| 브랜드 검색 1회 | 119회 순차 호출, **약 50초** | **2회 호출, 약 2초** |
| 같은 연도 재검색 | 다시 119회 | **0회** (6시간 캐시) |
| 개요 통계 (2개 연도) | 최대 238회 | 4회, 이후 캐시 |
| 검색 범위 | `num_of_rows` 도달 시 조기 중단 → 조용히 누락 | 항상 전수 |

일일 트래픽은 개발계정 10,000건입니다. 1.0.0에서는 브랜드 검색 84번이면 하루치가
소진됐습니다.

50초는 MCP 클라이언트의 도구 타임아웃을 넘겨 **"MCP 연결 오류"로 보이는** 원인이
되기도 했습니다.

---

## 4. 실행 방법

### stdio (Claude Code / Claude Desktop — 권장)

프로젝트 `.mcp.json` 이 직접 실행합니다. 별도 서버를 띄울 필요가 없습니다.

```json
{
  "mcpServers": {
    "ftc-franchise": {
      "command": "node",
      "args": ["C:\\Users\\chext\\mcp-servers\\ftc-franchise\\dist\\index.js"],
      "env": { "FTC_SERVICE_KEY": "..." }
    }
  }
}
```

### 빌드

```
npm run build
```

⚠️ **`dist/` 는 gitignore 대상이고 자동 빌드되지 않습니다.** `src` 를 고친 뒤 빌드를
잊으면 낡은 `dist` 가 계속 돕니다 — 실제로 2026-05-19~08-28 사이 `dist` 가 커밋
2개(`0cf6d7a` 2024년 반영, `f61239f` overview 도구 추가)만큼 뒤처져서, 로컬 서버에
`ftc_get_franchise_overview` 도구가 없고 기본 연도가 2023으로 남아 있었습니다.
`start.bat` 이 실행 시 src/dist 시각을 찍어주니 확인하세요.

### HTTP (로컬 확인용)

```
start.bat
```

`http://127.0.0.1:8765` 에 뜹니다. `GET /healthz` 로 상태를 볼 수 있습니다.

---

## 5. 고정 호스트명 확보 (원격 커넥터용)

claude.ai 커넥터로 쓰려면 공개 HTTPS 주소가 필요합니다.

### 하지 말 것 — 퀵 터널

이전 `start.bat` 은 `cloudflared tunnel --url` 을 썼습니다. 이 방식은

- 재시작마다 `*.trycloudflare.com` 호스트명이 **새로 발급**되고
- 창을 닫거나 PC를 끄면 끊기며
- 한번 등록한 커넥터 URL이 **영구히 죽습니다**

즉 "어제는 됐는데 오늘 연결 안 됨"의 구조적 원인입니다. legacy 백업:
`start.bat.legacy-quicktunnel-*`

### 방법 A — Cloudflare named tunnel (`start-tunnel.bat`)

호스트명이 고정됩니다. 다만 **Cloudflare에 등록된 도메인(존)이 필요**합니다.

```
cloudflared tunnel login                              # 브라우저 로그인 + 존 선택
cloudflared tunnel create ftc-mcp
cloudflared tunnel route dns ftc-mcp ftc-mcp.<도메인>
```

현재 `hbscom.com` 은 가비아 네임서버(`ns.gabia.co.kr`)라 Cloudflare 존이 아닙니다.
이 방법을 쓰려면 도메인을 Cloudflare로 옮기거나 별도 도메인이 필요합니다.

### 현재 운영 중인 주소 (2026-09-14 v1.2.1 재배포)

```
https://srv1686595.hstgr.cloud/ftc-mcp
```

- 헬스체크: `GET /ftc-mcp/healthz` (무인증) → `{"ok":true,"version":"1.2.1",...}`
- ⚠ `deploy/.env` 가 env 파일입니다. compose 는 자기 디렉터리의 `.env` 를 읽으므로
  반드시 `cd /opt/ftc-mcp/deploy` 후에 `docker compose up -d --build` 를 실행하세요.
  `/opt/ftc-mcp` 에서 `-f deploy/docker-compose.yml` 로 돌리면 키를 못 찾습니다.
- MCP 호출: 헤더 `Authorization: Bearer <MCP_AUTH_TOKEN>` 필요 (없으면 401)
- 토큰 확인: `ssh root@srv1686595.hstgr.cloud "grep MCP_AUTH_TOKEN /opt/ftc-mcp/deploy/.env"`
- 소스 갱신: VPS에서 `cd /opt/ftc-mcp && git pull && cd deploy && docker compose up -d --build`
- `restart: unless-stopped` 이므로 VPS 재부팅 후에도 자동 기동됩니다.

### 방법 B — VPS Traefik 배포 (`deploy/`, 권장)

`srv1686595.hstgr.cloud` 에 Traefik이 이미 80/443을 잡고 Let's Encrypt로 인증서를
발급하고 있습니다. 여기에 붙이면 터널도, Cloudflare 계정도, PC 상시 가동도 필요
없습니다. 새 DNS 레코드 없이 기존 호스트명 + `/ftc-mcp` 경로로 라우팅합니다.

```
scp -r . root@srv1686595.hstgr.cloud:/opt/ftc-mcp
ssh root@srv1686595.hstgr.cloud
cd /opt/ftc-mcp && printf 'FTC_SERVICE_KEY=...\nMCP_AUTH_TOKEN=...\n' > .env
docker compose -f deploy/docker-compose.yml up -d --build
curl https://srv1686595.hstgr.cloud/ftc-mcp/healthz
```

⚠️ **이 VPS는 다른 사용자의 컨테이너(`buzz-*`, `hermes-agent-3wig`)와 공유합니다.**
올리기 전에 확인을 받으세요.

### 인증은 필수

HTTP 모드는 `MCP_AUTH_TOKEN` 이 설정되면 `Authorization: Bearer <token>` 을
요구합니다 (`/healthz` 만 예외). 토큰이 없으면 경고만 내고 무인증으로 열리는데,
공개 주소에 그렇게 두면 아무나 인증키의 일일 트래픽을 소진시킬 수 있습니다.

---

## 5.5 숫자를 쓰기 전에 — 연도 라벨과 검증

**`yr = N` 은 N년에 등록된 정보공개서라, 매출은 `N-1` 사업연도 실적입니다.**
보고서에는 실적연도로 적으세요. 검증 근거 (2026-09-14):

| 항목 | API | 외부 발표 | 결과 |
|---|---|---|---|
| 교촌치킨 `yr=2025` 평균매출 | 7.27억 | 정보공개서 분석 보도 “연평균 7.27억” | 일치 |
| 보돌미역 `yr=2025` 가맹점수 | 50개 | 정보공개서 열람값 50개 | 일치 |

조회 가능 범위는 **2020~2025** 입니다 (2026은 0건). 기본값 `CURRENT_YEAR` 는 2025.

`ftc_get_brand_timeline` 이 아래를 자동으로 잡아줍니다:

- **결측** — 행은 있는데 값이 전부 0 인 해 (폐업이 아니라 자료 누락). 예: 메가엠지씨커피 2023
- **면적기준 변동** — `평균매출 ÷ 평당매출` 로 역산한 면적이 ±40% 이상 변한 해.
  예: 보돌미역 2024년 39.7평 → 2025년 12.1평 (매출은 6%만 증가). 이런 해의 평당매출은 쓰지 마세요
- **법인 불일치** — 같은 브랜드명을 다른 법인이 쓰는 해. 예: '보돌미역' 2020년은 다른 법인이라
  증감률을 계산하면 가짜 경고가 된다 — 비교를 건너뛰고 표시만 합니다
- **통계 미수록** — 그 해만 빠진 경우. 예: 파리바게또는 2020~2023·2025 는 있고 **2024년만** 없습니다

---

## 6. 알려진 제약

- 브랜드명 검색은 전수 대조라 첫 호출에 해당 연도 전체(약 11.8천 건)를 받습니다.
- 지역별 가맹점 수가 적으면 평균매출액이 `0` 으로 내려옵니다 — 추정이 아니라 시행령 별표1 제3호 사목의 “직전 사업연도 말 현재 5명 미만의
  가맹점사업자가 영업 중인 지역은 기재를 생략할 수 있다” 규정입니다.
- `avrgSlsAmt`·`arUnitAvrgSlsAmt` 의 단위는 **천원**입니다 (1.1.0까지 소스에 "만원"으로 잘못 적혀 markdown 출력이 **10배 부풀려졌습니다** — 1.1.1에서 수정). `fmtAmt()` 가 억원/만원으로 환산해 출력하고, `response_format="json"` 은 API 원값(천원)을 그대로 돌려줍니다.
- `arUnitAvrgSlsAmt` 는 **매장 전용 면적 3.3㎡(1평)당** 매출입니다 (시행령 별표1 제3호 사목에 명시). 검증: 메가엠지씨커피 362,621 ÷ 20,908 × 3.3 ≈ 57㎡(17평), 교촌치킨 694,300 ÷ 31,830 × 3.3 ≈ 72㎡(22평).
- ⛔ **같은 행 안에서도 `frcsCnt` 와 `avrgSlsAmt` 의 기준 시점이 다릅니다.** 정보공개서
  변경등록 기한이 다르기 때문입니다(시행령 별표1의2) — 가맹점 수는 **매 분기 끝난 후 30일**,
  지역별 연간 평균매출은 **매 사업연도 끝난 후 120일**(개인사업자 180일)입니다.
  공정위 발표문도 가맹점 수는 “’24년 말”, 평균매출액은 “’23년” 으로 다르게 적습니다.
  그래서 `frcsCnt × avrgSlsAmt` 로 브랜드 총매출을 계산하면 안 됩니다.
- **두 데이터셋의 수록 브랜드가 다릅니다.** 2024년 기준 브랜드 목록 11,683건 / 가맹점 현황
  11,834건이고, 브랜드명을 정규화해 맞춰도 곹치는 것은 10,183개뿐입니다. 파리바게또는
  **2024년에만** 가맹점 현황에서 빠져 있습니다(2024 전수 11,834건 대조 0건, 2020~2023·2025 는 수록).
  누락은 브랜드 단위가 아니라 **브랜드×연도 단위**로 생깁니다.
  통계에 없다고 “가맹점 0개” 로 읽으면 안 됩니다.
- 면적단위 평균매출액은 브랜드 간 비교에 쓸 수 없습니다 (실제 영업면적 기준과
  기준점포면적 기준이 섞인 것으로 보임).
- **연도 파라미터명이 서비스마다 다릅니다.** `brandInfo` 만 `jngBizCrtraYr`(가맹사업기준년도)이고
  나머지는 `yr` 입니다. 틀리면 `code 11 ESSENTIAL_PARAMETER_ERROR` 가 떨어집니다 — 활용신청
  누락(code 30)과 헷갈리기 쉬우니 코드를 구분하세요. `ServiceMeta.yrParam` 에 선언해 둡니다.
- **지역별 평균매출 API 의 `frcsCnt` 는 가맹점 수가 아니라 평균매출금액(천원)입니다.**
  공식 명세의 필드 설명도 "평균매출금액" 이에요. 그대로 뿌리면 "세종 한식 가맹점 445,418개"
  로 읽힙니다. 1.1.2 부터 표로 렌더링하며 라벨을 고쳤습니다.
- 지역별 평균매출은 **연도마다 `totalCount` 가 같습니다** (외식 255 = 17시도 × 업종중분류).
  필터가 안 먹는 것처럼 보이지만 응답 `yr` 과 값은 정상적으로 달라집니다 (2026-09-14 확인).
- 금액 단위는 지역별 API 응답의 `crrncyUnitCdNm` 이 `(단위 :천원)` 으로 직접 확인해줍니다.
