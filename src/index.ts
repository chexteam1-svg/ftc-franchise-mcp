#!/usr/bin/env node
/**
 * 공정거래위원회(FTC) 가맹사업 정보 MCP 서버
 *
 * data.go.kr 기관코드 1130000 서비스 (2026-08-28 확인)
 *  - FftcBrandFrcsStatsService/getBrandFrcsStats   브랜드별 가맹점 현황      [활용신청 완료]
 *  - FftcBrandRlsInfo2_Service/getBrandinfo        브랜드 목록·본부 식별정보  [활용신청 필요]
 *  - FftcAreaIndutyAvrStatsService/getAreaInduty*  지역별 업종별 평균매출     [활용신청 필요]
 *
 * 정보공개서 목록/본문 조회는 API 유형이 LINK(XML 전용, 공정위 자체 시스템 제공)라
 * apis.data.go.kr 로 직접 호출할 수 없다. data.go.kr 활용신청 후 제공되는
 * 명세를 받아야 도구로 붙일 수 있다 — README 의 "정보공개서 API" 절 참고.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "http";
import { z } from "zod";

// ── 설정 ──────────────────────────────────────────────────────────────────────
const VERSION = "1.2.3";
const SERVICE_KEY = process.env.FTC_SERVICE_KEY ?? "";
const BASE = "https://apis.data.go.kr/1130000";
const DEFAULT_ROWS = 20;
const CURRENT_YEAR = 2025; // 2026-09-14 확인: 2020~2025 조회 가능, 2026은 0건
// ⚠ yr=N 은 N년에 등록된 정보공개서라 매출은 N-1 사업연도 실적이다.
// 검증: 교촌치킨 yr=2025 평균매출 7.27억 = 정보공개서 분석 보도의 2024년 실적과 일치,
//       보돌미역 yr=2025 가맹점 50개 = 정보공개서 열람값 50개와 일치 (2026-09-14)

// API 가 한 번에 허용하는 최대 건수. 11,834 는 INVALID_REQUEST_PARAMETER_ERROR,
// 10,000 은 정상 — 전체 데이터(약 11.8천 건)를 2회 호출로 받는다.
const MAX_ROWS = 10_000;

// 연도별 데이터는 확정 통계라 자주 바뀌지 않는다. 6시간 캐시로 재조회를 없앤다.
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

interface ServiceMeta {
  url: string;
  name: string;
  dataset: string; // data.go.kr 데이터셋 ID (활용신청 링크용)
  /** 연도 질의 파라미터명. 대부분 `yr` 이지만 brandInfo 는 `jngBizCrtraYr` 다. */
  yrParam?: string;
}

const SVC: Record<string, ServiceMeta> = {
  frcsStats: {
    url: `${BASE}/FftcBrandFrcsStatsService/getBrandFrcsStats`,
    name: "브랜드별 가맹점 현황 제공 서비스",
    dataset: "15110241",
  },
  brandInfo: {
    url: `${BASE}/FftcBrandRlsInfo2_Service/getBrandinfo`,
    name: "브랜드 목록 정보 제공 서비스",
    dataset: "15125467",
    // ⚠ 이 서비스만 연도 파라미터가 `yr` 이 아니라 `jngBizCrtraYr`(가맹사업기준년도) 다.
    // 틀리게 보내면 code 11 ESSENTIAL_PARAMETER_ERROR 가 떨어진다 (2026-09-14 확인).
    yrParam: "jngBizCrtraYr",
  },
  areaOut: {
    url: `${BASE}/FftcAreaIndutyAvrStatsService/getAreaIndutyAvrOutStats`,
    name: "지역별 업종별 평균 매출액 현황 (외식)",
    dataset: "15110302",
  },
  areaWhrt: {
    url: `${BASE}/FftcAreaIndutyAvrStatsService/getAreaIndutyAvrWhrtStats`,
    name: "지역별 업종별 평균 매출액 현황 (도소매)",
    dataset: "15110302",
  },
  areaSrvc: {
    url: `${BASE}/FftcAreaIndutyAvrStatsService/getAreaIndutyAvrSrvcStats`,
    name: "지역별 업종별 평균 매출액 현황 (서비스)",
    dataset: "15110302",
  },
};

// ── 응답 타입 ─────────────────────────────────────────────────────────────────
interface FrcsItem {
  yr: string;
  indutyLclasNm: string;  // 업종 대분류
  indutyMlsfcNm: string;  // 업종 중분류
  corpNm: string;         // 법인명
  brandNm: string;
  frcsCnt: number;        // 가맹점 수
  newFrcsRgsCnt: number;  // 신규 등록
  ctrtEndCnt: number;     // 계약 종료
  ctrtCncltnCnt: number;  // 계약 취소
  nmChgCnt: number;       // 상호 변경
  avrgSlsAmt: number;     // 가맹점 평균 매출액 (단위: 천원)
  arUnitAvrgSlsAmt: number; // 면적단위(3.3㎡=1평)당 평균 매출액 (단위: 천원)
}

// data.go.kr 게이트웨이 단계에서 반환하는 오류(활용신청 누락·트래픽 초과 등)
class ApiAccessError extends Error {
  constructor(public svc: ServiceMeta, public code: string, public errMsg: string) {
    super(`${svc.name}: ${errMsg} (code ${code})`);
    this.name = "ApiAccessError";
  }
}

// ── 공통 유틸 ──────────────────────────────────────────────────────────────────
async function callApi(svc: ServiceMeta, params: Record<string, string | number>): Promise<any> {
  if (!SERVICE_KEY) throw new Error("FTC_SERVICE_KEY 환경변수가 설정되지 않았습니다.");

  const query = new URLSearchParams({
    serviceKey: SERVICE_KEY,
    resultType: "json",
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
  });

  const resp = await fetch(`${svc.url}?${query}`, { signal: AbortSignal.timeout(60_000) });
  const text = await resp.text();

  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* JSON 이 아니면 아래에서 XML/상태코드로 판정한다 */
  }

  // 활용신청 누락은 HTTP 403 + 오류 봉투로 온다. 상태코드보다 봉투를 먼저 봐야
  // "HTTP 403" 대신 실제 원인(활용신청 필요)을 안내할 수 있다.
  const hdr = data?.OpenAPI_ServiceResponse?.cmmMsgHeader;
  if (hdr) {
    throw new ApiAccessError(svc, String(hdr.returnReasonCode ?? "?"), String(hdr.errMsg ?? "알 수 없는 오류"));
  }
  // XML 로만 응답하는 서비스의 같은 봉투 대비
  const xmlCode = text.match(/<returnReasonCode>\s*([0-9]+)\s*<\/returnReasonCode>/);
  const xmlMsg = text.match(/<errMsg>\s*([^<]+)\s*<\/errMsg>/);
  if (xmlCode) {
    throw new ApiAccessError(svc, xmlCode[1], xmlMsg ? xmlMsg[1].trim() : "알 수 없는 오류");
  }

  if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${text.slice(0, 200)}`);
  if (!data) throw new Error(`JSON 파싱 실패 (XML 응답일 수 있음): ${text.slice(0, 200)}`);

  if (data.resultCode !== undefined && data.resultCode !== "00") {
    throw new Error(`API 오류 ${data.resultCode}: ${data.resultMsg}`);
  }
  return data;
}

// 서비스마다 응답 껍데기가 달라서 관용적으로 items 를 꺼낸다
function extractItems(data: any): any[] {
  const cands = [
    data?.items,
    data?.items?.item,
    data?.body?.items,
    data?.body?.items?.item,
    data?.response?.body?.items,
    data?.response?.body?.items?.item,
  ];
  for (const c of cands) {
    if (Array.isArray(c)) return c;
    if (c && typeof c === "object") return [c]; // 1건일 때 배열로 안 감싸는 서비스 대비
  }
  return [];
}

function extractTotal(data: any): number {
  const raw = data?.totalCount ?? data?.body?.totalCount ?? data?.response?.body?.totalCount ?? 0;
  return Number(raw) || 0;
}

function handleError(e: unknown): string {
  if (e instanceof ApiAccessError) {
    const link = `https://www.data.go.kr/data/${e.svc.dataset}/openapi.do`;
    if (e.code === "30") {
      return [
        `⚠️ **${e.svc.name}** 는 이 API 키에 활용신청이 되어 있지 않습니다 (등록되지 않은 서비스키).`,
        "",
        "data.go.kr 은 서비스마다 활용신청이 따로 필요합니다. 해결 방법:",
        `1. ${link} 접속`,
        "2. **[활용신청]** 클릭 — 개발단계는 자동승인이라 즉시 사용 가능",
        "3. 승인 후 같은 인증키로 다시 호출",
        "",
        "> 이미 신청했다면 발급 직후 몇 분간 반영이 늦을 수 있습니다.",
      ].join("\n");
    }
    if (e.code === "22") return `⚠️ 호출 한도 초과 (${e.svc.name}). 개발계정 일일 10,000건이 소진됐습니다. 자정 이후 재시도하거나 운영계정 신청이 필요합니다.`;
    if (e.code === "31") return `⚠️ 활용신청 기간 만료 (${e.svc.name}). ${link} 에서 연장 신청하세요.`;
    if (e.code === "32") return `⚠️ 등록되지 않은 IP (${e.svc.name}). 활용신청 시 등록한 IP 와 호출 IP 가 다릅니다.`;
    if (e.code === "20") return `⚠️ 서비스 접근 거부 (${e.svc.name}). ${link} 에서 승인 상태를 확인하세요.`;
    if (e.code === "12") return `⚠️ 폐기된 서비스입니다 (${e.svc.name}). 엔드포인트가 변경됐을 수 있습니다.`;
    return `⚠️ ${e.svc.name} 오류: ${e.errMsg} (code ${e.code})`;
  }
  if (e instanceof Error) {
    if (e.message.includes("FTC_SERVICE_KEY")) return `⚠️ 설정 오류: ${e.message}`;
    if (e.message.includes("HTTP 401")) return "⚠️ 인증 오류: API 키가 올바르지 않습니다.";
    if (e.message.includes("HTTP 429")) return "⚠️ 호출 한도 초과: 잠시 후 다시 시도하세요.";
    if (e.name === "TimeoutError") return "⚠️ 응답 시간 초과 (60초). data.go.kr 이 느린 상태일 수 있습니다.";
    return `⚠️ ${e.message}`;
  }
  return `⚠️ 알 수 없는 오류: ${String(e)}`;
}

// API 가 내려주는 금액은 모두 천원 단위다 (교촌치킨 2024 avrgSlsAmt 694,300 = 6.94억).
// 이걸 만원으로 읽으면 10배 부풀려진다.
function fmtAmt(val: number): string {
  if (!val) return "-";
  const man = val / 10;                       // 천원 → 만원
  if (man >= 10000) return `${(man / 10000).toFixed(2)}억원`;
  return `${Math.round(man).toLocaleString()}만원`;
}

// 응답 필드명을 모르는 서비스용 — 값이 있는 필드만 그대로 나열한다
function renderFields(item: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(item)) {
    if (v === null || v === undefined || v === "" || v === 0) continue;
    out.push(`- **${k}**: ${String(v)}`);
  }
  return out;
}

// ── 연도별 전체 데이터 캐시 ────────────────────────────────────────────────────
// API 가 brandNm·corpNm·indutyLclasNm 필터를 전혀 지원하지 않아(2026-08-28 검증)
// 검색은 전량을 받아 클라이언트에서 필터링해야 한다. 과거에는 100건씩 119회를
// 순차 호출해 약 50초가 걸렸다 — MAX_ROWS 페이징 + 캐시로 2회 호출·수초로 줄인다.
interface YearData {
  items: FrcsItem[];
  total: number;
  loadedAt: number;
  apiCalls: number;
}

const yearCache = new Map<string, YearData>();
const inflight = new Map<string, Promise<YearData>>();

async function loadYear(yr: string): Promise<YearData> {
  const hit = yearCache.get(yr);
  if (hit && Date.now() - hit.loadedAt < CACHE_TTL_MS) return { ...hit, apiCalls: 0 };

  // 같은 연도를 동시에 요청하면 진행 중인 호출에 합류한다 (추가 호출 0회)
  const pending = inflight.get(yr);
  if (pending) return { ...(await pending), apiCalls: 0 };

  const task = (async (): Promise<YearData> => {
    const first = await callApi(SVC.frcsStats, { pageNo: 1, numOfRows: MAX_ROWS, yr });
    const total = extractTotal(first);
    const items: FrcsItem[] = [...(extractItems(first) as FrcsItem[])];
    let apiCalls = 1;

    const pages = total > 0 ? Math.ceil(total / MAX_ROWS) : 1;
    if (pages > 1) {
      const rest = await Promise.all(
        Array.from({ length: pages - 1 }, (_, k) => k + 2).map(p =>
          callApi(SVC.frcsStats, { pageNo: p, numOfRows: MAX_ROWS, yr })
        )
      );
      apiCalls += rest.length;
      for (const r of rest) items.push(...(extractItems(r) as FrcsItem[]));
    }

    const entry: YearData = { items, total, loadedAt: Date.now(), apiCalls };
    yearCache.set(yr, entry);
    return entry;
  })();

  inflight.set(yr, task);
  try {
    return await task;
  } finally {
    inflight.delete(yr);
  }
}

function cacheNote(d: YearData, matched?: number): string {
  const src = d.apiCalls === 0 ? "캐시" : `API ${d.apiCalls}회 호출`;
  const scope = `전체 ${d.total.toLocaleString()}건 전수 검색`;
  return matched === undefined
    ? `> ${scope} · ${src}`
    : `> ${scope} → ${matched.toLocaleString()}건 일치 · ${src}`;
}

// ── 공통 입력 스키마 ───────────────────────────────────────────────────────────
const yrSchema = z.string().regex(/^\d{4}$/).default(String(CURRENT_YEAR))
  .describe(`기준연도 (예: '2023'). 기본값: ${CURRENT_YEAR}년`);
const fmtSchema = z.enum(["markdown", "json"]).default("markdown")
  .describe("출력 형식: markdown(기본) 또는 json");
const pageSchema = {
  page_no: z.number().int().min(1).default(1).describe("페이지 번호"),
  num_of_rows: z.number().int().min(1).max(1000).default(DEFAULT_ROWS)
    .describe("표시 건수 (최대 1000). 전체 데이터를 캐시해두고 잘라 보여주므로 크게 줘도 추가 호출이 없습니다."),
};

// ── MCP 서버 생성 함수 ─────────────────────────────────────────────────────────
// HTTP 모드에서 요청마다 새 인스턴스를 생성해야 "Already connected" 오류를 방지할 수 있음
function createMcpServer() {
  const srv = new McpServer({ name: "ftc-franchise-mcp-server", version: VERSION });

// ── 도구 1: 브랜드별 가맹점 현황 검색 ──────────────────────────────────────────
  srv.registerTool(
  "ftc_search_franchise_stats",
  {
    title: "브랜드별 가맹점 현황 검색",
    description:
      "공정거래위원회 브랜드별 가맹점 현황을 조회합니다. " +
      "브랜드명·업종·연도로 필터링할 수 있으며, 가맹점 수·신규개점·폐점·평균매출액 등을 반환합니다. " +
      "브랜드명 검색은 해당 연도 전체 데이터를 전수 대조합니다. " +
      "예) '치킨' 브랜드의 2024년 가맹점 현황, 외식업 전체 현황 등.",
    inputSchema: {
      brand_nm: z.string().max(100).optional().describe("브랜드명 검색어 (부분 검색, 예: '치킨', '맥도날드')"),
      corp_nm: z.string().max(100).optional().describe("법인명 검색어 (부분 검색, 예: '보돌')"),
      induty_lclas_nm: z.string().max(20).optional().describe("업종대분류 필터 (예: '외식', '도소매', '서비스')"),
      yr: yrSchema,
      ...pageSchema,
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ brand_nm, corp_nm, induty_lclas_nm, yr, page_no, num_of_rows, response_format }) => {
    try {
      const data = await loadYear(yr);
      let rows = data.items;

      if (brand_nm) {
        const kw = brand_nm.toLowerCase();
        rows = rows.filter(i => i.brandNm?.toLowerCase().includes(kw));
      }
      if (corp_nm) {
        const kw = corp_nm.toLowerCase();
        rows = rows.filter(i => i.corpNm?.toLowerCase().includes(kw));
      }
      if (induty_lclas_nm) {
        rows = rows.filter(i => i.indutyLclasNm?.includes(induty_lclas_nm));
      }

      const matched = rows.length;
      const start = (page_no - 1) * num_of_rows;
      const items = rows.slice(start, start + num_of_rows);
      const hasMore = start + items.length < matched;

      if (!items.length) {
        return { content: [{ type: "text", text: `검색 결과가 없습니다.\n\n${cacheNote(data, matched)}` }] };
      }

      if (response_format === "json") {
        return { content: [{ type: "text", text: JSON.stringify({ yr, total: data.total, matched, count: items.length, page_no, items }, null, 2) }] };
      }

      const lines: string[] = [
        `## 브랜드별 가맹점 현황 (${yr}년)\n`,
        `**${matched.toLocaleString()}건** 중 ${items.length}건 표시${hasMore ? ` — 다음 페이지: \`page_no=${page_no + 1}\`` : ""}`,
        cacheNote(data, matched),
        "",
      ];

      for (const item of items) {
        lines.push(
          `### ${item.brandNm}`,
          `- **법인명**: ${item.corpNm}`,
          `- **업종**: ${item.indutyLclasNm} > ${item.indutyMlsfcNm}`,
          `- **가맹점 수**: ${item.frcsCnt.toLocaleString()}개`,
          `- **신규 등록**: ${item.newFrcsRgsCnt}개 | **계약 종료**: ${item.ctrtEndCnt}개 | **계약 취소**: ${item.ctrtCncltnCnt}개`,
          `- **가맹점 평균매출**: ${fmtAmt(item.avrgSlsAmt)} | **평당(3.3㎡) 매출**: ${fmtAmt(item.arUnitAvrgSlsAmt)}`,
          "",
        );
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      return { content: [{ type: "text", text: handleError(e) }], isError: true };
    }
  }
);

// ── 도구 2: 업종별 집계 현황 ──────────────────────────────────────────────────
  srv.registerTool(
  "ftc_get_industry_summary",
  {
    title: "업종별 가맹점 집계 현황",
    description:
      "특정 연도의 업종별 가맹점 통계를 집계해 반환합니다. " +
      "외식·도소매·서비스 등 업종별 전체 브랜드 수, 총 가맹점 수, 평균 매출액 등을 요약합니다. " +
      "해당 연도 전체 데이터를 전수 집계합니다.",
    inputSchema: {
      yr: yrSchema,
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ yr, response_format }) => {
    try {
      const data = await loadYear(yr);
      if (!data.items.length) return { content: [{ type: "text", text: "데이터가 없습니다." }] };

      const byInduty = new Map<string, { brands: Set<string>, frcsCnt: number, avrgSlsAmts: number[], newCnt: number, endCnt: number }>();
      for (const item of data.items) {
        const key = item.indutyLclasNm;
        if (!byInduty.has(key)) byInduty.set(key, { brands: new Set(), frcsCnt: 0, avrgSlsAmts: [], newCnt: 0, endCnt: 0 });
        const g = byInduty.get(key)!;
        g.brands.add(item.brandNm);
        g.frcsCnt += item.frcsCnt;
        if (item.avrgSlsAmt > 0) g.avrgSlsAmts.push(item.avrgSlsAmt);
        g.newCnt += item.newFrcsRgsCnt;
        g.endCnt += item.ctrtEndCnt + item.ctrtCncltnCnt;
      }

      const summary = Array.from(byInduty.entries())
        .map(([induty, g]) => ({
          업종: induty,
          브랜드수: g.brands.size,
          총가맹점수: g.frcsCnt,
          신규: g.newCnt,
          종료: g.endCnt,
          평균매출액_천원: g.avrgSlsAmts.length ? Math.round(g.avrgSlsAmts.reduce((a, b) => a + b, 0) / g.avrgSlsAmts.length) : 0,
        }))
        .sort((a, b) => b.총가맹점수 - a.총가맹점수);

      if (response_format === "json") {
        return { content: [{ type: "text", text: JSON.stringify({ yr, rows: data.items.length, total: data.total, summary }, null, 2) }] };
      }

      const lines = [
        `## 업종별 가맹점 집계 (${yr}년)\n`,
        cacheNote(data),
        "",
        "| 업종 | 브랜드 수 | 총 가맹점 | 신규 | 종료 | 가맹점 평균매출 |",
        "|------|--------:|--------:|----:|----:|------------:|",
      ];
      for (const s of summary) {
        lines.push(`| ${s.업종} | ${s.브랜드수.toLocaleString()} | ${s.총가맹점수.toLocaleString()} | ${s.신규.toLocaleString()} | ${s.종료.toLocaleString()} | ${fmtAmt(s.평균매출액_천원)} |`);
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      return { content: [{ type: "text", text: handleError(e) }], isError: true };
    }
  }
);

// ── 도구 3: 가맹본부·브랜드·가맹점 개요 (전체 + 신규) ───────────────────────────
  srv.registerTool(
  "ftc_get_franchise_overview",
  {
    title: "가맹본부·브랜드·가맹점 개요 통계",
    description:
      "가맹본부 수, 브랜드 수, 가맹점 수의 전체 현황과 당해 연도 신규 등록 수를 한눈에 보여줍니다. " +
      "전년도 데이터와 비교해 신규 등록 가맹본부 수·신규 등록 브랜드 수를 산출합니다. " +
      "예) '2024년 신규 가맹본부는 몇 개?', '전체 브랜드 수와 신규 브랜드 수 알려줘'",
    inputSchema: {
      yr: yrSchema,
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ yr, response_format }) => {
    try {
      const prevYr = String(Number(yr) - 1);
      const [cur, prev] = await Promise.all([loadYear(yr), loadYear(prevYr)]);

      if (!cur.items.length) return { content: [{ type: "text", text: `${yr}년 데이터가 없습니다.` }] };

      const curCorps  = new Set(cur.items.map(i => i.corpNm));
      const curBrands = new Set(cur.items.map(i => `${i.corpNm}::${i.brandNm}`));
      const totalFrcs = cur.items.reduce((s, i) => s + i.frcsCnt, 0);
      const newFrcs   = cur.items.reduce((s, i) => s + i.newFrcsRgsCnt, 0);
      const endFrcs   = cur.items.reduce((s, i) => s + i.ctrtEndCnt + i.ctrtCncltnCnt, 0);

      const prevCorps  = new Set(prev.items.map(i => i.corpNm));
      const prevBrands = new Set(prev.items.map(i => `${i.corpNm}::${i.brandNm}`));

      const newCorpSet  = new Set([...curCorps].filter(c => !prevCorps.has(c)));
      const newBrandSet = new Set([...curBrands].filter(b => !prevBrands.has(b)));

      const stats = {
        yr,
        prevYr,
        가맹본부: { 전체: curCorps.size, 신규: newCorpSet.size },
        브랜드:   { 전체: curBrands.size, 신규: newBrandSet.size },
        가맹점:   { 전체: totalFrcs, 신규등록: newFrcs, 계약종료: endFrcs },
      };

      if (response_format === "json") {
        return { content: [{ type: "text", text: JSON.stringify(stats, null, 2) }] };
      }

      const lines = [
        `## ${yr}년 가맹사업 전체 현황\n`,
        `> 전년도(${prevYr}) 대비 신규 등록 수 포함`,
        `> ${yr}년 ${cur.total.toLocaleString()}건 · ${prevYr}년 ${prev.total.toLocaleString()}건 전수 대조 · API ${(cur.apiCalls + prev.apiCalls)}회 호출`,
        "",
        "| 구분 | 전체 | 신규 등록 | 비고 |",
        "|------|-----:|--------:|------|",
        `| 가맹본부 수 | **${curCorps.size.toLocaleString()}개** | **${newCorpSet.size.toLocaleString()}개** | ${prevYr}년에 없던 법인 기준 |`,
        `| 브랜드 수   | **${curBrands.size.toLocaleString()}개** | **${newBrandSet.size.toLocaleString()}개** | ${prevYr}년에 없던 브랜드 기준 |`,
        `| 가맹점 수   | **${totalFrcs.toLocaleString()}개** | **${newFrcs.toLocaleString()}개** | 당해 연도 신규 개점 |`,
        "",
        `> 계약 종료·취소: ${endFrcs.toLocaleString()}개`,
      ];

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      return { content: [{ type: "text", text: handleError(e) }], isError: true };
    }
  }
);

// ── 도구 4: 브랜드 비교 ────────────────────────────────────────────────────────
  srv.registerTool(
  "ftc_compare_brands",
  {
    title: "브랜드 가맹점 현황 비교",
    description:
      "여러 브랜드의 가맹점 현황을 나란히 비교합니다. " +
      "브랜드명 목록을 쉼표로 구분해 입력하면 각 브랜드의 가맹점 수·매출·성장률을 비교 표로 반환합니다.",
    inputSchema: {
      brand_names: z.string().describe("비교할 브랜드명 목록 (쉼표 구분, 예: '맥도날드,버거킹,롯데리아')"),
      yr: yrSchema,
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ brand_names, yr, response_format }) => {
    try {
      const names = brand_names.split(",").map(n => n.trim()).filter(Boolean);
      if (!names.length) return { content: [{ type: "text", text: "브랜드명을 입력해주세요." }] };

      const data = await loadYear(yr);
      const results: FrcsItem[] = [];
      const missing: string[] = [];

      for (const name of names) {
        const kw = name.toLowerCase();
        const hits = data.items.filter(i => i.brandNm?.toLowerCase().includes(kw));
        // 정확 일치 우선, 없으면 가맹점 수가 가장 많은 후보
        const match = hits.find(i => i.brandNm === name)
          ?? hits.sort((a, b) => b.frcsCnt - a.frcsCnt)[0];
        if (match) results.push(match);
        else missing.push(name);
      }

      if (!results.length) return { content: [{ type: "text", text: `검색된 브랜드가 없습니다.\n\n${cacheNote(data)}` }] };

      if (response_format === "json") {
        return { content: [{ type: "text", text: JSON.stringify({ yr, brands: results, missing }, null, 2) }] };
      }

      const lines = [
        `## 브랜드 비교 (${yr}년)\n`,
        cacheNote(data),
        "",
        "| 브랜드 | 업종 | 법인명 | 가맹점 수 | 신규 | 종료 | 평균매출 |",
        "|--------|------|--------|--------:|----:|----:|-------:|",
      ];
      for (const r of results) {
        lines.push(`| **${r.brandNm}** | ${r.indutyLclasNm} | ${r.corpNm} | ${r.frcsCnt.toLocaleString()} | ${r.newFrcsRgsCnt} | ${r.ctrtEndCnt + r.ctrtCncltnCnt} | ${fmtAmt(r.avrgSlsAmt)} |`);
      }
      if (missing.length) lines.push("", `> 찾지 못한 브랜드: ${missing.join(", ")}`);

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      return { content: [{ type: "text", text: handleError(e) }], isError: true };
    }
  }
);

// ── 도구 5: 브랜드 등록 정보 (가맹본부 식별정보) ─────────────────────────────────
  srv.registerTool(
  "ftc_get_brand_registry",
  {
    title: "브랜드 등록 정보 (가맹본부 식별정보)",
    description:
      "공정위 가맹정보 브랜드 목록에서 가맹본부의 식별정보를 조회합니다. " +
      "사업자등록번호·법인등록번호·가맹본부대표자명·브랜드관리번호·가맹사업개시일자·주요상품명 등 " +
      "정보공개서의 '가맹본부 일반현황'에 해당하는 항목입니다. " +
      "가맹 검토·제휴 실사에서 등록 여부와 본부 실체를 확인할 때 사용합니다.",
    inputSchema: {
      keyword: z.string().max(100).optional()
        .describe("브랜드명·법인명·대표자명 등 아무 항목에나 부분 일치하는 검색어 (예: '보돌', '미역')"),
      yr: yrSchema,
      scan_rows: z.number().int().min(1).max(10_000).default(10_000)
        .describe("한 번에 받아 훑을 최대 건수 (기본 10,000 = API 1회 최대치)"),
      ...pageSchema,
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ keyword, yr, scan_rows, page_no, num_of_rows, response_format }) => {
    try {
      // ⚠ 1페이지만 받으면 안 된다. 2024년 기준 11,683건인데 numOfRows 상한이 10,000 이라
      // 마지막 1,683건을 조용히 놓쳐 “검색 결과가 없습니다” 로 답했다 (2026-09-14 확인: '바다칼국수').
      // 미등록과 구분이 안 되므로 전수를 받는다. 추가 비용은 연도당 1회뿐이다.
      const yrKey = SVC.brandInfo.yrParam ?? "yr";
      const first = await callApi(SVC.brandInfo, { pageNo: 1, numOfRows: scan_rows, [yrKey]: yr });
      const total = extractTotal(first);
      let rows = extractItems(first);

      const pages = total > scan_rows ? Math.ceil(total / scan_rows) : 1;
      if (pages > 1) {
        const rest = await Promise.all(
          Array.from({ length: pages - 1 }, (_, k) => k + 2).map(pg =>
            callApi(SVC.brandInfo, { pageNo: pg, numOfRows: scan_rows, [yrKey]: yr })
          )
        );
        for (const r of rest) rows.push(...extractItems(r));
      }
      const scanned = rows.length;

      if (keyword) {
        const kw = keyword.toLowerCase();
        rows = rows.filter(r => JSON.stringify(r).toLowerCase().includes(kw));
      }

      const matched = rows.length;
      const start = (page_no - 1) * num_of_rows;
      const items = rows.slice(start, start + num_of_rows);

      if (!items.length) return { content: [{ type: "text", text: `검색 결과가 없습니다. (${yr}년 전체 ${total.toLocaleString()}건 전수 대조, ${scanned.toLocaleString()}건 수신)` }] };

      if (response_format === "json") {
        return { content: [{ type: "text", text: JSON.stringify({ yr, total, matched, count: items.length, items }, null, 2) }] };
      }

      const lines = [
        `## 브랜드 등록 정보 (${yr}년)\n`,
        `**${matched.toLocaleString()}건** 중 ${items.length}건 표시 · 전체 ${total.toLocaleString()}건 전수 대조`,
        "",
      ];
      for (const item of items) {
        const name = (item.brandNm ?? item.brandName ?? item.BRAND_NM ?? "(브랜드명 미확인)") as string;
        lines.push(`### ${name}`, ...renderFields(item as Record<string, unknown>), "");
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      return { content: [{ type: "text", text: handleError(e) }], isError: true };
    }
  }
);

// ── 도구 6: 지역별 업종별 평균 매출액 ──────────────────────────────────────────
  srv.registerTool(
  "ftc_get_area_avg_sales",
  {
    title: "지역별 업종별 평균 매출액 현황",
    description:
      "연도·업종대분류 기준으로 지역별 가맹점 평균매출액과 면적단위 평균매출액을 조회합니다. " +
      "정보공개서의 '지역별 가맹점 평균매출액' 항목에 대응하는 통계로, 상권·입지 비교에 사용합니다. " +
      "연도별로 값이 다르며 전국 17시도 × 업종중분류 조합이라 연도마다 건수는 같습니다.",
    inputSchema: {
      induty: z.enum(["외식", "도소매", "서비스"]).default("외식")
        .describe("업종 대분류 — 외식/도소매/서비스 중 하나 (서비스별로 오퍼레이션이 다릅니다)"),
      yr: yrSchema,
      induty_lclas_cd: z.string().max(20).optional()
        .describe("업종 대분류코드 (API 가 요구할 경우 지정)"),
      num_of_rows: z.number().int().min(1).max(1000).default(100).describe("조회 건수"),
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ induty, yr, induty_lclas_cd, num_of_rows, response_format }) => {
    const svc = induty === "외식" ? SVC.areaOut : induty === "도소매" ? SVC.areaWhrt : SVC.areaSrvc;
    try {
      const params: Record<string, string | number> = { pageNo: 1, numOfRows: num_of_rows, [svc.yrParam ?? "yr"]: yr };
      if (induty_lclas_cd) params.indutyLclasCd = induty_lclas_cd;

      const data = await callApi(svc, params);
      const items = extractItems(data);
      const total = extractTotal(data) || items.length;

      if (!items.length) return { content: [{ type: "text", text: `${yr}년 ${induty} 데이터가 없습니다.` }] };

      if (response_format === "json") {
        return { content: [{ type: "text", text: JSON.stringify({ yr, induty, total, count: items.length, items }, null, 2) }] };
      }

      const lines = [
        `## 지역별 평균 매출액 — ${induty} (${yr}년)\n`,
        `전체 ${total.toLocaleString()}건 중 ${items.length}건 표시`,
        "",
      ];
      lines.push(
        "| 지역 | 업종중분류 | 가맹점 평균매출 | 평당(3.3㎡) 매출 |",
        "|------|----------|----------:|------------:|",
      );
      for (const item of items) {
        const area = (item.areaNm ?? item.ctprvnNm ?? item.arNm ?? "(지역 미확인)") as string;
        // ⚠ 이 서비스의 `frcsCnt` 는 필드명과 달리 가맹점 수가 아니라
        // 평균매출금액(천원)이다 — 공식 명세의 description 도 "평균매출금액" 이다.
        // 그대로 뿌리면 "서울 한식 가맹점 445,418개" 로 읽힌다 (2026-09-14 확인).
        const avg = Number(item.frcsCnt ?? 0);
        const arUnit = Number(item.arUnitAvrgSlsAmt ?? 0);
        lines.push(`| ${area} | ${item.indutyMlsfcNm ?? "-"} | ${fmtAmt(avg)} | ${fmtAmt(arUnit)} |`);
      }
      lines.push("", "> 금액 단위는 API 응답의 `crrncyUnitCdNm` 기준 천원이며, 억원/만원으로 환산해 표시했습니다.");

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      return { content: [{ type: "text", text: handleError(e) }], isError: true };
    }
  }
);

// ── 도구 7: API 접근 상태 진단 ─────────────────────────────────────────────────
  srv.registerTool(
  "ftc_check_api_access",
  {
    title: "API 접근 상태 진단",
    description:
      "이 서버가 쓰는 data.go.kr 서비스별로 인증키가 실제로 통하는지 하나씩 호출해 확인합니다. " +
      "'MCP 가 안 된다' 싶을 때 서버 연결 문제인지, 특정 서비스 활용신청 누락인지, " +
      "트래픽 초과인지 구분하는 데 사용합니다.",
    inputSchema: {
      yr: yrSchema,
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ yr, response_format }) => {
    const targets: Array<[string, ServiceMeta]> = [
      ["브랜드별 가맹점 현황", SVC.frcsStats],
      ["브랜드 목록 정보", SVC.brandInfo],
      ["지역별 평균매출 (외식)", SVC.areaOut],
      ["지역별 평균매출 (도소매)", SVC.areaWhrt],
      ["지역별 평균매출 (서비스)", SVC.areaSrvc],
    ];

    const results: Array<{ 서비스: string; 상태: string; 상세: string; 활용신청: string }> = [];

    for (const [label, svc] of targets) {
      let 상태 = "✅ 정상";
      let 상세 = "";
      try {
        const d = await callApi(svc, { pageNo: 1, numOfRows: 1, [svc.yrParam ?? "yr"]: yr });
        상세 = `전체 ${extractTotal(d).toLocaleString()}건`;
      } catch (e) {
        if (e instanceof ApiAccessError) {
          상태 = e.code === "30" ? "❌ 활용신청 필요" : `❌ ${e.errMsg}`;
          상세 = `code ${e.code}`;
        } else {
          상태 = "❌ 호출 실패";
          상세 = e instanceof Error ? e.message.slice(0, 120) : String(e);
        }
      }
      results.push({
        서비스: label,
        상태,
        상세,
        활용신청: `https://www.data.go.kr/data/${svc.dataset}/openapi.do`,
      });
    }

    const keyState = SERVICE_KEY
      ? `설정됨 (${SERVICE_KEY.slice(0, 6)}…${SERVICE_KEY.slice(-4)}, ${SERVICE_KEY.length}자)`
      : "**미설정** — FTC_SERVICE_KEY 환경변수를 확인하세요";

    if (response_format === "json") {
      return { content: [{ type: "text", text: JSON.stringify({ yr, serviceKey: keyState, results }, null, 2) }] };
    }

    const lines = [
      `## FTC MCP API 접근 상태 (${yr}년 기준)\n`,
      `- 서버 버전: **Ver ${VERSION}**`,
      `- 인증키: ${keyState}`,
      `- 연도 캐시: ${yearCache.size}개 연도 적재 (TTL 6시간)`,
      "",
      "| 서비스 | 상태 | 상세 |",
      "|--------|------|------|",
    ];
    for (const r of results) lines.push(`| ${r.서비스} | ${r.상태} | ${r.상세} |`);

    const needApply = results.filter(r => r.상태.includes("활용신청"));
    if (needApply.length) {
      lines.push("", "### 활용신청이 필요한 서비스", "");
      for (const r of needApply) lines.push(`- ${r.서비스} → ${r.활용신청} 에서 **[활용신청]** (개발단계 자동승인)`);
    }
    lines.push(
      "",
      "> 정보공개서 목록/본문 조회 API 는 유형이 LINK(XML 전용, 공정위 자체 시스템 제공)라",
      "> apis.data.go.kr 로 직접 호출할 수 없습니다. data.go.kr 활용신청 후 받는 명세가 있어야 도구로 붙습니다.",
    );

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);


// ── 도구 8: 브랜드 연도별 추이 + 자동 검증 ──────────────────────────────────────
// 한 해만 보면 조용히 틀린다. 2020~2025 를 훑어 결측·급변을 자동으로 표시한다.
// 검증 근거는 README §6 참고 (연도 라벨, 0 결측, 면적 기준 변동).
  srv.registerTool(
  "ftc_get_brand_timeline",
  {
    title: "브랜드 연도별 추이 + 이상치 검증",
    description:
      "한 브랜드의 가맹점 수·평균매출·평당매출을 연도별로 나란히 보여주고, 그대로 쓰면 틀리는 값에 경고를 답니다. " +
      "자동으로 잡아내는 것: (1) 값이 전부 0 인 해(폐업이 아니라 자료 누락), " +
      "(2) 매출 대비 평당매출로 역산한 매장 면적이 급변한 해(가맹본부가 신고한 면적 기준이 바뀐 것), " +
      "(3) 매출·가맹점 수 급변, (4) 통계에 아예 없는 해. " +
      "숫자를 보고서에 옮기기 전에 이 도구로 먼저 확인하세요. " +
      "연도 라벨 주의: API 의 yr=N 은 N년에 등록된 정보공개서라 매출은 N-1 사업연도 실적입니다.",
    inputSchema: {
      brand_nm: z.string().min(1).max(100)
        .describe("브랜드명 (부분 일치, 예: '교촌치킨', '보돌미역')"),
      corp_nm: z.string().max(100).optional()
        .describe("같은 브랜드명이 여러 법인에 있을 때 법인명으로 좁히기"),
      from_yr: z.string().regex(/^[0-9]{4}$/).default("2020").describe("시작 연도 (기본 2020)"),
      to_yr: z.string().regex(/^[0-9]{4}$/).default(String(CURRENT_YEAR)).describe(`끝 연도 (기본 ${CURRENT_YEAR})`),
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ brand_nm, corp_nm, from_yr, to_yr, response_format }) => {
    try {
      const y0 = Number(from_yr);
      const y1 = Number(to_yr);
      if (y1 < y0) return { content: [{ type: "text", text: "끝 연도가 시작 연도보다 앞섭니다." }], isError: true };
      if (y1 - y0 > 10) return { content: [{ type: "text", text: "연도 범위는 최대 11년까지 지정하세요." }], isError: true };

      const years = Array.from({ length: y1 - y0 + 1 }, (_, k) => String(y0 + k));
      const kw = brand_nm.toLowerCase();
      const corpKw = corp_nm ? corp_nm.toLowerCase() : "";

      type Row = {
        yr: string;
        salesYr: string;
        brandNm: string | null;
        corpNm: string | null;
        frcsCnt: number | null;
        avrgSlsAmt: number | null;
        arUnitAvrgSlsAmt: number | null;
        areaPy: number | null;   // 매출 ÷ 평당매출 = 매장 면적(평). 면적 기준 변동 탐지용
        flags: string[];
      };

      const rows: Row[] = [];
      const candidates = new Set<string>();
      let apiCalls = 0;

      for (const yr of years) {
        const data = await loadYear(yr);
        apiCalls += data.apiCalls;

        let hits = data.items.filter(i => (i.brandNm ?? "").toLowerCase().includes(kw));
        if (corpKw) hits = hits.filter(i => (i.corpNm ?? "").toLowerCase().includes(corpKw));
        for (const h of hits) candidates.add(`${h.brandNm} / ${h.corpNm}`);

        // 부분 일치가 여러 건이면 정확히 같은 이름을 우선한다 (예: '교촌치킨' vs '교촌치킨딜리버리')
        const exact = hits.filter(i => (i.brandNm ?? "").toLowerCase() === kw);
        const pick = exact.length ? exact[0] : hits[0];

        const salesYr = String(Number(yr) - 1);
        if (!pick) {
          rows.push({ yr, salesYr, brandNm: null, corpNm: null, frcsCnt: null, avrgSlsAmt: null,
                      arUnitAvrgSlsAmt: null, areaPy: null, flags: ["미수록"] });
          continue;
        }

        const area = pick.avrgSlsAmt > 0 && pick.arUnitAvrgSlsAmt > 0
          ? pick.avrgSlsAmt / pick.arUnitAvrgSlsAmt
          : null;

        rows.push({
          yr, salesYr,
          brandNm: pick.brandNm, corpNm: pick.corpNm,
          frcsCnt: pick.frcsCnt, avrgSlsAmt: pick.avrgSlsAmt, arUnitAvrgSlsAmt: pick.arUnitAvrgSlsAmt,
          areaPy: area, flags: [],
        });
      }

      // ── 이상치 판정 ──
      // 직전 "정상" 행과만 비교한다. 결측 행을 기준으로 삼으면 경고가 줄줄이 번진다.
      let prev: Row | null = null;
      for (const r of rows) {
        if (r.flags.includes("미수록")) continue;

        if (!r.frcsCnt && !r.avrgSlsAmt) {
          r.flags.push("결측(값 전부 0)");
          continue;   // 결측 행은 비교 기준으로 쓰지 않는다
        }
        if (r.avrgSlsAmt === 0) r.flags.push("매출 0");
        if (r.frcsCnt === 0) r.flags.push("가맹점 0");

        // 같은 브랜드명을 다른 법인이 쓰는 경우가 있다 (예: '보돌미역' 2020년은 다른 법인).
        // 그런 행끼리 증감을 계산하면 전부 가짜 경고가 된다 — 비교를 아예 건너뛴다.
        if (prev && prev.corpNm !== r.corpNm) {
          r.flags.push(`법인 다름 (앞해: ${prev.corpNm}) — 전년 비교 생략`);
          prev = r;
          continue;
        }

        if (prev) {
          const chg = (a: number | null, b: number | null) =>
            a && b ? (a - b) / b : null;

          const dArea = chg(r.areaPy, prev.areaPy);
          if (dArea !== null && Math.abs(dArea) >= 0.4) {
            r.flags.push(`면적기준 변동 ${(dArea * 100).toFixed(0)}% (${prev.areaPy!.toFixed(1)}평 → ${r.areaPy!.toFixed(1)}평)`);
          }
          const dSls = chg(r.avrgSlsAmt, prev.avrgSlsAmt);
          if (dSls !== null && Math.abs(dSls) >= 0.3) {
            r.flags.push(`매출 급변 ${(dSls * 100).toFixed(0)}%`);
          }
          const dCnt = chg(r.frcsCnt, prev.frcsCnt);
          if (dCnt !== null && Math.abs(dCnt) >= 0.5) {
            r.flags.push(`가맹점 급변 ${(dCnt * 100).toFixed(0)}%`);
          }
        }
        prev = r;
      }

      const found = rows.filter(r => !r.flags.includes("미수록"));
      if (!found.length) {
        return { content: [{ type: "text", text: [
          `## ${brand_nm} — ${y0}~${y1}년 통계에 없습니다`,
          "",
          "가맹점 현황 통계에 수록되지 않은 브랜드입니다. **미등록이라는 뜻은 아닙니다** —",
          "두 데이터셋의 수록 브랜드가 다릅니다 (2024년 기준 브랜드 목록 11,683건 / 가맹점 현황 11,834건,",
          "브랜드명 정규화 후 겹치는 것은 10,183개). 파리바게뜨가 이 경우입니다.",
          "",
          "→ `ftc_get_brand_registry` 로 브랜드 목록 쪽에 있는지 교차 확인하세요.",
        ].join("\n") }] };
      }

      const warned = rows.filter(r => r.flags.length).length;

      if (response_format === "json") {
        return { content: [{ type: "text", text: JSON.stringify({
          brand_nm, corp_nm: corp_nm ?? null,
          note: "yr=N 은 N년 등록 정보공개서 기준이므로 매출은 salesYr(N-1) 사업연도 실적입니다. 금액 단위는 천원.",
          candidates: [...candidates], rows,
        }, null, 2) }] };
      }

      const lines = [
        `## ${found[found.length - 1].brandNm} — 연도별 추이 (${y0}~${y1})`,
        "",
        (() => {
          const corps = [...new Set(found.map(f => f.corpNm))];
          return corps.length === 1
            ? `법인: ${corps[0]}`
            : `법인: ${corps.join(" / ")} — ⚠️ **연도마다 법인이 다릅니다.** 동명의 다른 브랜드가 섞였으니 \`corp_nm\` 으로 지정하세요`;
        })(),
        `> ${apiCalls === 0 ? "전부 캐시" : `API ${apiCalls}회 호출`} · 경고 ${warned}건`,
        "",
        "| 등록연도 | 실적연도 | 법인 | 가맹점 수 | 평균매출 | 평당매출 | 역산 면적 | 확인 |",
        "|--------:|--------:|------|--------:|--------:|--------:|--------:|------|",
      ];
      for (const r of rows) {
        if (r.flags.includes("미수록")) {
          lines.push(`| ${r.yr} | ${r.salesYr} | — | — | — | — | — | 통계 미수록 |`);
          continue;
        }
        lines.push(
          `| ${r.yr} | ${r.salesYr} | ${r.corpNm} | ${r.frcsCnt!.toLocaleString()}개 | ${fmtAmt(r.avrgSlsAmt!)} | ${fmtAmt(r.arUnitAvrgSlsAmt!)} | ` +
          `${r.areaPy ? r.areaPy.toFixed(1) + "평" : "—"} | ${r.flags.length ? "⚠️ " + r.flags.join("; ") : "정상"} |`
        );
      }

      lines.push(
        "",
        "**읽는 법**",
        "- `등록연도`는 정보공개서가 등록된 해, `실적연도`가 그 매출이 실제로 발생한 사업연도입니다.",
        "  보고서에는 실적연도로 적으세요 (예: \"2024 사업연도 평균매출\").",
        "- `역산 면적` = 평균매출 ÷ 평당매출. 이 값이 상식 밖이거나 해마다 튀면",
        "  평당매출을 **쓰지 마세요** — 가맹본부가 신고한 면적 기준이 바뀐 것입니다.",
        "- `결측(값 전부 0)` 인 해는 폐업이 아니라 자료 누락입니다. 평균 계산에서 빼세요.",
      );

      if (candidates.size > 1) {
        lines.push("", `> 이름이 비슷한 브랜드가 ${candidates.size}건 있습니다 — ${[...candidates].join(", ")}`,
                       "> 다른 브랜드를 보려면 `corp_nm` 으로 법인을 지정하세요.");
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (e) {
      return { content: [{ type: "text", text: handleError(e) }], isError: true };
    }
  }
);

  return srv;
}

// ── 서버 실행 ──────────────────────────────────────────────────────────────────
const transport_arg = process.argv[2];

if (transport_arg === "http") {
  const port = parseInt(process.env.PORT ?? process.argv[3] ?? "8765", 10);

  // 공개 호스트에 올릴 때는 반드시 토큰을 걸어야 한다. 토큰이 없으면 누구나
  // 이 서버를 통해 인증키의 일일 트래픽을 소진시킬 수 있다.
  const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN ?? "";
  if (!AUTH_TOKEN) {
    process.stderr.write(
      "[경고] MCP_AUTH_TOKEN 이 없습니다 — 인증 없이 열립니다. " +
      "공개 호스트에 배포할 때는 MCP_AUTH_TOKEN 을 설정하세요.\n"
    );
  }

  const httpServer = createServer(async (req, res) => {
    const path = (req.url ?? "/").split("?")[0].replace(/\/+$/, "") || "/";

    // 헬스체크는 인증 없이 응답한다 — Traefik·로드밸런서가 찔러볼 수 있어야 한다
    if (req.method === "GET" && path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: VERSION, cachedYears: [...yearCache.keys()] }));
      return;
    }

    // MCP 는 "/mcp"(Render) 와 "/"(VPS — Traefik 이 /ftc-mcp 를 떼고 넘긴다) 에서만 받는다.
    // 1.2.2 까지는 모든 경로를 MCP 로 넘겨 /.well-known/oauth-* 에도 200(SSE)을 돌려줬고,
    // claude.ai 가 이를 OAuth 서버로 착각해 "로그인 서비스에 등록하지 못했습니다" 로
    // 연결이 막혔다 (2026-11-27). 그 밖의 경로는 404 여야 "로그인 없음" 으로 읽힌다.
    if (path !== "/mcp" && path !== "/") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    if (AUTH_TOKEN) {
      const auth = req.headers["authorization"];
      if (auth !== `Bearer ${AUTH_TOKEN}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }

    if (req.method !== "POST") {
      // 상태 없는(stateless) 모드라 GET 스트림·DELETE 세션은 쓰지 않는다.
      // 예전엔 GET 에 SSE 를 열어 둔 채 1분씩 붙잡고 있었다.
      res.writeHead(405, { "content-type": "application/json", allow: "POST" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null }));
      return;
    }

    let body = "";
    req.on("data", chunk => body += chunk);
    await new Promise(resolve => req.on("end", resolve));
    let parsed: unknown;
    try {
      parsed = JSON.parse(body || "{}");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null }));
      return;
    }

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const srv = createMcpServer(); // 요청마다 새 인스턴스 생성
    await srv.connect(transport);
    await transport.handleRequest(req, res, parsed);
  });
  httpServer.listen(port, "0.0.0.0", () => {
    process.stderr.write(`FTC MCP server v${VERSION} running on port ${port}\n`);
  });
} else {
  const transport = new StdioServerTransport();
  await createMcpServer().connect(transport);
}
