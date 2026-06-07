#!/usr/bin/env node
/**
 * FTC 가맹사업 정보 + HBS 가맹 대시보드 MCP 서버
 * FTC API: data.go.kr  |  HBS DB: Supabase (HBS_CK)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "http";
import { z } from "zod";

// ── FTC 설정 ──────────────────────────────────────────────────────────────────
const SERVICE_KEY  = process.env.FTC_SERVICE_KEY ?? "";
const FTC_ENDPOINT = "https://apis.data.go.kr/1130000/FftcBrandFrcsStatsService/getBrandFrcsStats";
const DEFAULT_ROWS = 20;
const CURRENT_YEAR = 2024;

// ── Supabase 설정 ─────────────────────────────────────────────────────────────
const SUPABASE_URL = process.env.SUPABASE_URL ?? "https://frnhmosscrxunsshrssv.supabase.co";
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY ?? "";

// ── FTC 타입 ──────────────────────────────────────────────────────────────────
interface FrcsItem {
  yr: string; indutyLclasNm: string; indutyMlsfcNm: string;
  corpNm: string; brandNm: string; frcsCnt: number;
  newFrcsRgsCnt: number; ctrtEndCnt: number; ctrtCncltnCnt: number;
  nmChgCnt: number; avrgSlsAmt: number; arUnitAvrgSlsAmt: number;
}
interface ApiResponse {
  resultCode: string; resultMsg: string; numOfRows: string;
  pageNo: string; totalCount: number; items: FrcsItem[];
}

// ── HBS 타입 ──────────────────────────────────────────────────────────────────
interface Brand      { br_id: string; br_name: string; is_active: boolean; }
interface Store      { st_id: string; store_name: string; br_id: string | null; region_code: string | null; operation_status: string; opened_at: string | null; }
interface PosSale    { store_id: string | null; txn_date: string; txn_month: string | null; external_store_name: string | null; external_item_name: string | null; qty: number | null; sales_amount: number; total_amount: number | null; }
interface Purchase   { purchase_date: string; purchase_month: string | null; supplier_name: string | null; item_name: string | null; supply_amount: number | null; total_amount: number | null; }
interface HqSale     { sales_date: string; customer: string | null; item_name: string | null; supply_amount: number | null; total_amount: number | null; }
interface LogSale    { sales_date: string; store_name: string | null; product_name: string | null; release_qty: number | null; supply_amount: number | null; total_amount: number | null; }
interface Recipe     { rp_id: string; name: string; br_id: string | null; category_large: string | null; category_mid: string | null; is_active: boolean; current_version_id: string | null; }
interface RecipeVer  { rv_id: string; rp_id: string | null; price_dine_in: number | null; price_takeout: number | null; price_delivery: number | null; calculated_cost: number | null; is_current: boolean | null; }
interface EventRec   { event_id: string; event_name: string; br_id: string | null; event_type: string; start_date: string; end_date: string; is_active: boolean; }

// ── 공통 유틸 ─────────────────────────────────────────────────────────────────
function fmtAmt(val: number): string {
  if (!val) return "-";
  return `${val.toLocaleString()}만원`;
}

function fmtKrw(val: number | null | undefined): string {
  if (!val) return "-";
  if (val >= 100_000_000) return `${(val / 100_000_000).toFixed(1)}억원`;
  if (val >= 10_000)      return `${Math.round(val / 10_000).toLocaleString()}만원`;
  return `${val.toLocaleString()}원`;
}

function todayStr(): string {
  return new Date().toISOString().split("T")[0];
}

function monthsAgo(n: number): string {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return d.toISOString().split("T")[0];
}

function handleError(e: unknown): string {
  if (e instanceof Error) {
    if (e.message.includes("_KEY"))  return `⚠️ 설정 오류: ${e.message}`;
    if (e.message.includes("401"))   return "⚠️ 인증 오류: API 키가 올바르지 않습니다.";
    if (e.message.includes("429"))   return "⚠️ 호출 한도 초과: 잠시 후 다시 시도하세요.";
    return `⚠️ ${e.message}`;
  }
  return `⚠️ 알 수 없는 오류: ${String(e)}`;
}

// ── FTC API 헬퍼 ──────────────────────────────────────────────────────────────
async function callFtcApi(params: Record<string, string | number>): Promise<ApiResponse> {
  if (!SERVICE_KEY) throw new Error("FTC_SERVICE_KEY 환경변수가 설정되지 않았습니다.");
  const query = new URLSearchParams({
    serviceKey: SERVICE_KEY,
    resultType: "json",
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
  });
  const resp = await fetch(`${FTC_ENDPOINT}?${query}`, { signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json() as ApiResponse;
  if (data.resultCode !== "00") throw new Error(`API 오류 ${data.resultCode}: ${data.resultMsg}`);
  return data;
}

async function searchByBrandName(brandNm: string, yr: string, maxResults = 20): Promise<{ items: FrcsItem[], searched: number, total: number }> {
  const results: FrcsItem[] = [];
  let page = 1;
  let total = 0;
  const keyword = brandNm.toLowerCase();
  while (results.length < maxResults) {
    const data = await callFtcApi({ pageNo: page, numOfRows: 100, yr });
    total = data.totalCount;
    const items = data.items ?? [];
    if (!items.length) break;
    for (const item of items) {
      if (item.brandNm.toLowerCase().includes(keyword)) {
        results.push(item);
        if (results.length >= maxResults) break;
      }
    }
    const fetched = (page - 1) * 100 + items.length;
    if (fetched >= total) break;
    page++;
  }
  return { items: results, searched: Math.min(page * 100, total), total };
}

// ── Supabase REST 헬퍼 ────────────────────────────────────────────────────────
async function sb<T>(table: string, q: URLSearchParams): Promise<T[]> {
  if (!SUPABASE_KEY) throw new Error("SUPABASE_ANON_KEY 환경변수가 설정되지 않았습니다.");
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${q}`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!resp.ok) throw new Error(`Supabase ${resp.status}: ${await resp.text()}`);
  return resp.json() as Promise<T[]>;
}

function sbQ(cols: string, filters: Record<string, string> = {}, extra: Record<string, string> = {}): URLSearchParams {
  const q = new URLSearchParams({ select: cols, ...extra });
  Object.entries(filters).forEach(([k, v]) => q.set(k, v));
  return q;
}

function sbDateRangeQ(cols: string, dateCol: string, start: string, end: string, extra: Record<string, string> = {}): URLSearchParams {
  const q = new URLSearchParams({ select: cols, order: `${dateCol}.asc`, limit: "3000", ...extra });
  q.append(dateCol, `gte.${start}`);
  q.append(dateCol, `lte.${end}`);
  return q;
}

// ── 공통 스키마 ───────────────────────────────────────────────────────────────
const yrSchema  = z.string().regex(/^\d{4}$/).default(String(CURRENT_YEAR))
  .describe(`기준연도 (예: '2023'). 기본값: ${CURRENT_YEAR}년`);
const fmtSchema = z.enum(["markdown", "json"]).default("markdown")
  .describe("출력 형식: markdown(기본) 또는 json");
const pageSchema = {
  page_no:     z.number().int().min(1).default(1).describe("페이지 번호"),
  num_of_rows: z.number().int().min(1).max(100).default(DEFAULT_ROWS).describe("페이지당 건수 (최대 100)"),
};

// ── MCP 서버 팩토리 ───────────────────────────────────────────────────────────
function createMcpServer() {
  const srv = new McpServer({ name: "ftc-franchise-mcp-server", version: "1.0.0" });

  // ────────────────────────────────────────────────────────────────────────────
  //  FTC 공정거래위원회 도구 (data.go.kr)
  // ────────────────────────────────────────────────────────────────────────────

  srv.registerTool(
    "ftc_search_franchise_stats",
    {
      title: "브랜드별 가맹점 현황 검색",
      description:
        "공정거래위원회 브랜드별 가맹점 현황을 조회합니다. " +
        "브랜드명·업종·연도로 필터링할 수 있으며, 가맹점 수·신규개점·폐점·평균매출액 등을 반환합니다.",
      inputSchema: {
        brand_nm:        z.string().max(100).optional().describe("브랜드명 검색어 (부분 검색, 예: '치킨', '맥도날드')"),
        induty_lclas_nm: z.string().max(20).optional().describe("업종대분류 필터 (예: '외식', '도소매', '서비스')"),
        yr: yrSchema, ...pageSchema, response_format: fmtSchema,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ brand_nm, induty_lclas_nm, yr, page_no, num_of_rows, response_format }) => {
      try {
        let items: FrcsItem[];
        let total: number;
        let hasMore = false;
        let searchNote = "";

        if (brand_nm) {
          const result = await searchByBrandName(brand_nm, yr, num_of_rows);
          items = result.items;
          total = result.items.length;
          searchNote = `\n> 최대 ${result.searched.toLocaleString()}건 탐색 (전체 ${result.total.toLocaleString()}건 중)\n`;
        } else {
          const data = await callFtcApi({ pageNo: page_no, numOfRows: num_of_rows, yr });
          items = data.items ?? [];
          total = data.totalCount;
          hasMore = (page_no - 1) * num_of_rows + items.length < total;
        }
        if (induty_lclas_nm) items = items.filter(i => i.indutyLclasNm?.includes(induty_lclas_nm));
        if (!items.length) return { content: [{ type: "text", text: "검색 결과가 없습니다." }] };

        if (response_format === "json") {
          return { content: [{ type: "text", text: JSON.stringify({ total, count: items.length, page_no, yr, items }, null, 2) }] };
        }

        const lines: string[] = [
          `## 브랜드별 가맹점 현황 (${yr}년)\n`,
          `총 **${total.toLocaleString()}건** | ${items.length}건 표시${hasMore ? `\n> 다음 페이지: \`page_no=${page_no + 1}\`` : ""}${searchNote}`,
          "",
        ];
        for (const item of items) {
          lines.push(
            `### ${item.brandNm}`,
            `- **법인명**: ${item.corpNm}`,
            `- **업종**: ${item.indutyLclasNm} > ${item.indutyMlsfcNm}`,
            `- **가맹점 수**: ${item.frcsCnt.toLocaleString()}개`,
            `- **신규 등록**: ${item.newFrcsRgsCnt}개 | **계약 종료**: ${item.ctrtEndCnt}개 | **계약 취소**: ${item.ctrtCncltnCnt}개`,
            `- **평균 매출액**: ${fmtAmt(item.avrgSlsAmt)} | **면적단위 평균**: ${fmtAmt(item.arUnitAvrgSlsAmt)}`,
            "",
          );
        }
        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return { content: [{ type: "text", text: handleError(e) }], isError: true };
      }
    },
  );

  srv.registerTool(
    "ftc_get_industry_summary",
    {
      title: "업종별 가맹점 집계 현황",
      description:
        "특정 연도의 업종별 가맹점 통계를 집계해 반환합니다. " +
        "외식·도소매·서비스 등 업종별 전체 브랜드 수, 총 가맹점 수, 평균 매출액 등을 요약합니다.",
      inputSchema: { yr: yrSchema, response_format: fmtSchema },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ yr, response_format }) => {
      try {
        const allItems: FrcsItem[] = [];
        let page = 1; let total = 0;
        do {
          const data = await callFtcApi({ pageNo: page, numOfRows: 100, yr });
          allItems.push(...(data.items ?? []));
          total = data.totalCount;
          page++;
        } while (allItems.length < total);

        if (!allItems.length) return { content: [{ type: "text", text: "데이터가 없습니다." }] };

        const byInduty = new Map<string, { brands: Set<string>, frcsCnt: number, avrgSlsAmts: number[], newCnt: number, endCnt: number }>();
        for (const item of allItems) {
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
            업종: induty, 브랜드수: g.brands.size, 총가맹점수: g.frcsCnt,
            신규: g.newCnt, 종료: g.endCnt,
            평균매출액: g.avrgSlsAmts.length ? Math.round(g.avrgSlsAmts.reduce((a, b) => a + b, 0) / g.avrgSlsAmts.length) : 0,
          }))
          .sort((a, b) => b.총가맹점수 - a.총가맹점수);

        if (response_format === "json") {
          return { content: [{ type: "text", text: JSON.stringify({ yr, note: `${allItems.length}건 기준`, summary }, null, 2) }] };
        }

        const lines = [
          `## 업종별 가맹점 집계 (${yr}년)\n`,
          `*${allItems.length.toLocaleString()}개 브랜드 기준 (전체 ${total.toLocaleString()}건)*\n`,
          "| 업종 | 브랜드 수 | 총 가맹점 | 신규 | 종료 | 평균매출(만원) |",
          "|------|--------:|--------:|----:|----:|------------:|",
          ...summary.map(s => `| ${s.업종} | ${s.브랜드수.toLocaleString()} | ${s.총가맹점수.toLocaleString()} | ${s.신규} | ${s.종료} | ${s.평균매출액 ? s.평균매출액.toLocaleString() : "-"} |`),
        ];
        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return { content: [{ type: "text", text: handleError(e) }], isError: true };
      }
    },
  );

  srv.registerTool(
    "ftc_get_franchise_overview",
    {
      title: "가맹본부·브랜드·가맹점 개요 통계",
      description:
        "가맹본부 수, 브랜드 수, 가맹점 수의 전체 현황과 당해 연도 신규 등록 수를 한눈에 보여줍니다. " +
        "전년도 데이터와 비교해 신규 등록 가맹본부 수·신규 등록 브랜드 수를 산출합니다.",
      inputSchema: { yr: yrSchema, response_format: fmtSchema },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ yr, response_format }) => {
      try {
        async function fetchAll(year: string): Promise<FrcsItem[]> {
          const all: FrcsItem[] = []; let page = 1; let total = 0;
          do {
            const data = await callFtcApi({ pageNo: page, numOfRows: 100, yr: year });
            all.push(...(data.items ?? [])); total = data.totalCount; page++;
          } while (all.length < total);
          return all;
        }

        const prevYr = String(Number(yr) - 1);
        const [curItems, prevItems] = await Promise.all([fetchAll(yr), fetchAll(prevYr)]);
        if (!curItems.length) return { content: [{ type: "text", text: `${yr}년 데이터가 없습니다.` }] };

        const curCorps   = new Set(curItems.map(i => i.corpNm));
        const curBrands  = new Set(curItems.map(i => `${i.corpNm}::${i.brandNm}`));
        const totalFrcs  = curItems.reduce((s, i) => s + i.frcsCnt, 0);
        const newFrcs    = curItems.reduce((s, i) => s + i.newFrcsRgsCnt, 0);
        const endFrcs    = curItems.reduce((s, i) => s + i.ctrtEndCnt + i.ctrtCncltnCnt, 0);
        const prevCorps  = new Set(prevItems.map(i => i.corpNm));
        const prevBrands = new Set(prevItems.map(i => `${i.corpNm}::${i.brandNm}`));
        const newCorpSet  = new Set([...curCorps].filter(c => !prevCorps.has(c)));
        const newBrandSet = new Set([...curBrands].filter(b => !prevBrands.has(b)));

        const stats = {
          yr, prevYr,
          가맹본부: { 전체: curCorps.size, 신규: newCorpSet.size },
          브랜드:   { 전체: curBrands.size, 신규: newBrandSet.size },
          가맹점:   { 전체: totalFrcs, 신규등록: newFrcs, 계약종료: endFrcs },
        };
        if (response_format === "json") {
          return { content: [{ type: "text", text: JSON.stringify(stats, null, 2) }] };
        }

        const lines = [
          `## ${yr}년 가맹사업 전체 현황\n`,
          `> 전년도(${prevYr}) 대비 신규 등록 수 포함\n`,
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
    },
  );

  srv.registerTool(
    "ftc_compare_brands",
    {
      title: "브랜드 가맹점 현황 비교",
      description:
        "여러 브랜드의 가맹점 현황을 나란히 비교합니다. " +
        "브랜드명 목록을 쉼표로 구분해 입력하면 각 브랜드의 가맹점 수·매출·성장률을 비교 표로 반환합니다.",
      inputSchema: {
        brand_names:     z.string().describe("비교할 브랜드명 목록 (쉼표 구분, 예: '맥도날드,버거킹,롯데리아')"),
        yr:              yrSchema,
        response_format: fmtSchema,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ brand_names, yr, response_format }) => {
      try {
        const names = brand_names.split(",").map(n => n.trim()).filter(Boolean);
        if (!names.length) return { content: [{ type: "text", text: "브랜드명을 입력해주세요." }] };

        const results: FrcsItem[] = [];
        for (const name of names) {
          const { items } = await searchByBrandName(name, yr, 5);
          const match = items.find(i => i.brandNm === name) ?? items[0];
          if (match) results.push(match);
        }
        if (!results.length) return { content: [{ type: "text", text: "검색된 브랜드가 없습니다." }] };

        if (response_format === "json") {
          return { content: [{ type: "text", text: JSON.stringify({ yr, brands: results }, null, 2) }] };
        }

        const lines = [
          `## 브랜드 비교 (${yr}년)\n`,
          "| 브랜드 | 업종 | 법인명 | 가맹점 수 | 신규 | 종료 | 평균매출 |",
          "|--------|------|--------|--------:|----:|----:|-------:|",
          ...results.map(r => `| **${r.brandNm}** | ${r.indutyLclasNm} | ${r.corpNm} | ${r.frcsCnt.toLocaleString()} | ${r.newFrcsRgsCnt} | ${r.ctrtEndCnt + r.ctrtCncltnCnt} | ${fmtAmt(r.avrgSlsAmt)} |`),
        ];
        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return { content: [{ type: "text", text: handleError(e) }], isError: true };
      }
    },
  );

  // ────────────────────────────────────────────────────────────────────────────
  //  HBS 대시보드 도구 (Supabase HBS_CK)
  //  환경변수: SUPABASE_URL, SUPABASE_ANON_KEY
  // ────────────────────────────────────────────────────────────────────────────

  srv.registerTool(
    "hbs_dashboard_overview",
    {
      title: "HBS 전체 대시보드 개요",
      description:
        "HBS 가맹 시스템의 전체 현황을 한눈에 요약합니다. " +
        "브랜드 수, 매장별 운영 현황, 최근 3개월 POS 매출 추이, 진행 중인 이벤트를 보여줍니다. " +
        "예) 'HBS 현황 알려줘', '브랜드별 매장 수', '현재 진행 중인 이벤트'",
      inputSchema: { response_format: fmtSchema },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ response_format }) => {
      try {
        const today = todayStr();
        const threeMonthsAgo = monthsAgo(3);

        const [brands, stores, recentSales, events] = await Promise.all([
          sb<Brand>("brand_master_v2", sbQ("br_id,br_name,is_active", {}, { order: "br_name.asc" })),
          sb<Store>("store_master_v2", sbQ("st_id,store_name,br_id,region_code,operation_status")),
          sb<PosSale>("sc_pos_sales", (() => {
            const q = new URLSearchParams({ select: "txn_month,store_id,sales_amount", order: "txn_month.desc", limit: "5000" });
            q.append("txn_date", `gte.${threeMonthsAgo}`);
            q.append("txn_date", `lte.${today}`);
            return q;
          })()),
          sb<EventRec>("event_master", (() => {
            const q = new URLSearchParams({ select: "event_id,event_name,br_id,event_type,start_date,end_date", order: "start_date.asc", limit: "20" });
            q.set("is_active", "eq.true");
            q.append("end_date", `gte.${today}`);
            return q;
          })()),
        ]);

        const brandMap = new Map(brands.map(b => [b.br_id, b.br_name]));

        // 매장 집계
        const storeByStatus: Record<string, number> = {};
        const storeByBrand:  Record<string, number> = {};
        for (const s of stores) {
          storeByStatus[s.operation_status] = (storeByStatus[s.operation_status] ?? 0) + 1;
          if (s.br_id) storeByBrand[s.br_id] = (storeByBrand[s.br_id] ?? 0) + 1;
        }

        // 월별 매출 집계
        const salesByMonth: Record<string, { txns: number; sales: number }> = {};
        for (const s of recentSales) {
          const m = s.txn_month ?? s.txn_date.slice(0, 7);
          if (!salesByMonth[m]) salesByMonth[m] = { txns: 0, sales: 0 };
          salesByMonth[m].txns++;
          salesByMonth[m].sales += Number(s.sales_amount) || 0;
        }
        const monthRows = Object.entries(salesByMonth).sort(([a], [b]) => b.localeCompare(a)).slice(0, 3);

        if (response_format === "json") {
          return { content: [{ type: "text", text: JSON.stringify({ asOf: today, brands: brands.length, activeBrands: brands.filter(b => b.is_active).length, stores: { total: stores.length, byStatus: storeByStatus }, recentSales: monthRows, activeEvents: events.length }, null, 2) }] };
        }

        const STATUS_LABEL: Record<string, string> = {
          operating: "✅ 운영중", temporary_closed: "⏸ 임시휴업",
          closed: "❌ 폐점", pending: "⏳ 준비중",
        };

        const lines: string[] = [
          `# HBS 가맹 대시보드`,
          `> 기준일: **${today}**\n`,

          `## 브랜드 현황`,
          `| 브랜드 ID | 브랜드명 | 상태 | 매장 수 |`,
          `|-----------|----------|:----:|------:|`,
          ...brands.map(b =>
            `| \`${b.br_id}\` | **${b.br_name}** | ${b.is_active ? "✅ 활성" : "⏸ 비활성"} | ${(storeByBrand[b.br_id] ?? 0)}개 |`
          ),
          ``,
          `> 총 **${brands.length}개** 브랜드 (활성: **${brands.filter(b => b.is_active).length}개**)`,
          ``,

          `## 매장 현황 (총 ${stores.length}개)`,
          `| 운영 상태 | 매장 수 |`,
          `|-----------|------:|`,
          ...Object.entries(storeByStatus).map(([status, cnt]) =>
            `| ${STATUS_LABEL[status] ?? status} | **${cnt}개** |`
          ),
          ``,

          monthRows.length > 0
            ? [
                `## POS 매출 추이 (최근 3개월)`,
                `| 월 | 거래 건수 | 매출 합계 |`,
                `|-----|--------:|--------:|`,
                ...monthRows.map(([m, d]) => `| **${m}** | ${d.txns.toLocaleString()}건 | ${fmtKrw(d.sales)} |`),
                ``,
              ].join("\n")
            : `## POS 매출 추이\n> 최근 3개월 데이터 없음\n`,

          events.length > 0
            ? [
                `## 진행 중 이벤트 (${events.length}건)`,
                `| 이벤트명 | 브랜드 | 유형 | 기간 |`,
                `|----------|--------|------|------|`,
                ...events.map(ev =>
                  `| **${ev.event_name}** | ${brandMap.get(ev.br_id ?? "") ?? ev.br_id ?? "-"} | ${ev.event_type} | ${ev.start_date} ~ ${ev.end_date} |`
                ),
                ``,
              ].join("\n")
            : `## 진행 중 이벤트\n> 현재 진행 중인 이벤트 없음\n`,
        ];

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return { content: [{ type: "text", text: handleError(e) }], isError: true };
      }
    },
  );

  srv.registerTool(
    "hbs_store_sales_report",
    {
      title: "HBS 매장별 POS 매출 현황",
      description:
        "기간별·매장별 POS 매출을 집계합니다. " +
        "상위 매출 매장, 상위 판매 메뉴, 월별 추이를 한눈에 확인할 수 있습니다. " +
        "예) '이번 달 매출 상위 매장', '지난 3개월 POS 매출 현황'",
      inputSchema: {
        start_date:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("시작일 (YYYY-MM-DD, 기본: 1개월 전)"),
        end_date:        z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("종료일 (YYYY-MM-DD, 기본: 오늘)"),
        store_id:        z.string().optional().describe("특정 매장 ID 필터 (예: 'ST001')"),
        top_n:           z.number().int().min(1).max(50).default(10).describe("상위 N개 매장 표시 (기본 10)"),
        response_format: fmtSchema,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ start_date, end_date, store_id, top_n, response_format }) => {
      try {
        const sd = start_date ?? monthsAgo(1);
        const ed = end_date   ?? todayStr();

        const q = new URLSearchParams({
          select: "store_id,txn_date,txn_month,external_store_name,external_item_name,qty,sales_amount,total_amount",
          order: "txn_date.asc",
          limit: "5000",
        });
        q.append("txn_date", `gte.${sd}`);
        q.append("txn_date", `lte.${ed}`);
        if (store_id) q.set("store_id", `eq.${store_id}`);

        const sales = await sb<PosSale>("sc_pos_sales", q);

        if (!sales.length) {
          return { content: [{ type: "text", text: `> **${sd} ~ ${ed}** 기간 POS 매출 데이터가 없습니다.` }] };
        }

        // 매장별 집계
        const byStore: Record<string, { name: string; txns: number; sales: number; itemSales: Record<string, number> }> = {};
        for (const s of sales) {
          const key = s.store_id ?? "unknown";
          if (!byStore[key]) byStore[key] = { name: s.external_store_name ?? key, txns: 0, sales: 0, itemSales: {} };
          byStore[key].txns++;
          byStore[key].sales += Number(s.sales_amount) || 0;
          if (s.external_item_name) {
            byStore[key].itemSales[s.external_item_name] = (byStore[key].itemSales[s.external_item_name] ?? 0) + (Number(s.sales_amount) || 0);
          }
        }

        const ranked = Object.entries(byStore)
          .sort(([, a], [, b]) => b.sales - a.sales)
          .slice(0, top_n);

        const totalSales = Object.values(byStore).reduce((s, v) => s + v.sales, 0);

        // 전체 상위 메뉴
        const allItemSales: Record<string, number> = {};
        for (const s of sales) {
          if (s.external_item_name) {
            allItemSales[s.external_item_name] = (allItemSales[s.external_item_name] ?? 0) + (Number(s.sales_amount) || 0);
          }
        }
        const topItems = Object.entries(allItemSales).sort(([, a], [, b]) => b - a).slice(0, 5);

        if (response_format === "json") {
          return { content: [{ type: "text", text: JSON.stringify({ period: `${sd}~${ed}`, totalSales, totalTxns: sales.length, storeCount: Object.keys(byStore).length, topStores: ranked.map(([id, d]) => ({ id, name: d.name, txns: d.txns, sales: d.sales })), topItems }, null, 2) }] };
        }

        const lines: string[] = [
          `## HBS 매장별 POS 매출 현황`,
          `> 기간: **${sd} ~ ${ed}** | 총 매출: **${fmtKrw(totalSales)}** | 거래 **${sales.length.toLocaleString()}건** | 매장 **${Object.keys(byStore).length}개**\n`,
          `| 순위 | 매장 | 거래 건수 | 매출 합계 | 비중 |`,
          `|-----:|------|--------:|--------:|----:|`,
          ...ranked.map(([id, d], i) => {
            const pct = totalSales > 0 ? ((d.sales / totalSales) * 100).toFixed(1) : "0.0";
            return `| ${i + 1} | **${d.name}** \`(${id})\` | ${d.txns.toLocaleString()}건 | ${fmtKrw(d.sales)} | ${pct}% |`;
          }),
        ];

        if (topItems.length) {
          lines.push(
            ``,
            `### 상위 판매 메뉴 Top ${topItems.length}`,
            `| 순위 | 메뉴명 | 매출 합계 |`,
            `|-----:|--------|--------:|`,
            ...topItems.map(([name, amt], i) => `| ${i + 1} | ${name} | ${fmtKrw(amt)} |`),
          );
        }

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return { content: [{ type: "text", text: handleError(e) }], isError: true };
      }
    },
  );

  srv.registerTool(
    "hbs_supply_chain_report",
    {
      title: "HBS 공급망 현황 (구매·판매·물류)",
      description:
        "HBS 본사의 구매(입고), 판매(출고), 물류 납품 현황을 요약합니다. " +
        "공급업체별 구매 금액, 고객사별 판매 금액, 매장별 물류 납품 금액을 확인할 수 있습니다. " +
        "예) '이번 달 구매 현황', '공급업체별 납품 금액', '물류 납품 상위 매장'",
      inputSchema: {
        start_date:      z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("시작일 (YYYY-MM-DD, 기본: 1개월 전)"),
        end_date:        z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("종료일 (YYYY-MM-DD, 기본: 오늘)"),
        report_type:     z.enum(["all", "purchase", "hq_sales", "logistics"]).default("all").describe("조회 유형: all / purchase / hq_sales / logistics"),
        top_n:           z.number().int().min(1).max(20).default(5).describe("공급업체·고객사 상위 N개 (기본 5)"),
        response_format: fmtSchema,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ start_date, end_date, report_type, top_n, response_format }) => {
      try {
        const sd = start_date ?? monthsAgo(1);
        const ed = end_date   ?? todayStr();

        const needPurchase  = report_type === "all" || report_type === "purchase";
        const needHqSales   = report_type === "all" || report_type === "hq_sales";
        const needLogistics = report_type === "all" || report_type === "logistics";

        const [purchases, hqSales, logSales] = await Promise.all([
          needPurchase  ? sb<Purchase>("sc_purchases",       sbDateRangeQ("purchase_date,supplier_name,item_name,supply_amount,total_amount", "purchase_date", sd, ed)) : Promise.resolve([] as Purchase[]),
          needHqSales   ? sb<HqSale>("sc_hq_sales",          sbDateRangeQ("sales_date,customer,item_name,supply_amount,total_amount",         "sales_date",    sd, ed)) : Promise.resolve([] as HqSale[]),
          needLogistics ? sb<LogSale>("sc_logistics_sales",  sbDateRangeQ("sales_date,store_name,product_name,release_qty,supply_amount,total_amount", "sales_date", sd, ed)) : Promise.resolve([] as LogSale[]),
        ]);

        if (response_format === "json") {
          return { content: [{ type: "text", text: JSON.stringify({ period: `${sd}~${ed}`, purchases, hqSales, logSales }, null, 2) }] };
        }

        function topBy<T>(arr: T[], keyFn: (v: T) => string, amtFn: (v: T) => number, n: number) {
          const m: Record<string, number> = {};
          for (const v of arr) { const k = keyFn(v) ?? "미상"; m[k] = (m[k] ?? 0) + amtFn(v); }
          return Object.entries(m).sort(([, a], [, b]) => b - a).slice(0, n);
        }

        const lines: string[] = [
          `## HBS 공급망 현황`,
          `> 기간: **${sd} ~ ${ed}**\n`,
        ];

        if (needPurchase) {
          const total = purchases.reduce((s, p) => s + (Number(p.total_amount) || 0), 0);
          lines.push(`### 구매(입고) 현황`);
          if (purchases.length) {
            const top = topBy(purchases, p => p.supplier_name ?? "미상", p => Number(p.total_amount) || 0, top_n);
            lines.push(
              `총 **${purchases.length.toLocaleString()}건** | 총액: **${fmtKrw(total)}**\n`,
              `| 공급업체 | 구매 금액 |`, `|----------|--------:|`,
              ...top.map(([sup, amt]) => `| ${sup} | ${fmtKrw(amt)} |`),
              ``,
            );
          } else { lines.push(`> 데이터 없음\n`); }
        }

        if (needHqSales) {
          const total = hqSales.reduce((s, p) => s + (Number(p.total_amount) || 0), 0);
          lines.push(`### 본사 판매(출고) 현황`);
          if (hqSales.length) {
            const top = topBy(hqSales, p => p.customer ?? "미상", p => Number(p.total_amount) || 0, top_n);
            lines.push(
              `총 **${hqSales.length.toLocaleString()}건** | 총액: **${fmtKrw(total)}**\n`,
              `| 고객사 | 판매 금액 |`, `|--------|--------:|`,
              ...top.map(([cust, amt]) => `| ${cust} | ${fmtKrw(amt)} |`),
              ``,
            );
          } else { lines.push(`> 데이터 없음\n`); }
        }

        if (needLogistics) {
          const total = logSales.reduce((s, p) => s + (Number(p.total_amount) || 0), 0);
          lines.push(`### 물류 납품 현황`);
          if (logSales.length) {
            const top = topBy(logSales, p => p.store_name ?? "미상", p => Number(p.total_amount) || 0, top_n);
            lines.push(
              `총 **${logSales.length.toLocaleString()}건** | 총액: **${fmtKrw(total)}**\n`,
              `| 매장 | 납품 금액 |`, `|------|--------:|`,
              ...top.map(([store, amt]) => `| ${store} | ${fmtKrw(amt)} |`),
              ``,
            );
          } else { lines.push(`> 데이터 없음\n`); }
        }

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return { content: [{ type: "text", text: handleError(e) }], isError: true };
      }
    },
  );

  srv.registerTool(
    "hbs_recipe_cost_report",
    {
      title: "HBS 레시피 원가 분석",
      description:
        "메뉴별 레시피 원가·판매가·원가율을 분석합니다. " +
        "원가율이 높은 메뉴를 파악해 수익성을 개선하는 데 활용할 수 있습니다. " +
        "예) '원가율 높은 메뉴 알려줘', '브랜드별 메뉴 원가 비교', '카테고리별 원가율'",
      inputSchema: {
        br_id:           z.string().optional().describe("브랜드 ID 필터 (예: 'BR001')"),
        category:        z.string().optional().describe("카테고리 필터 (category_large 부분 검색, 예: '음료', '식사')"),
        sort_by:         z.enum(["cost_rate_desc", "cost_desc", "cost_asc", "name"]).default("cost_rate_desc").describe("정렬: cost_rate_desc(원가율↓), cost_desc/asc(원가), name(이름)"),
        top_n:           z.number().int().min(1).max(100).default(20).describe("표시 건수 (기본 20)"),
        response_format: fmtSchema,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ br_id, category, sort_by, top_n, response_format }) => {
      try {
        const recipeFilter: Record<string, string> = { is_active: "eq.true" };
        if (br_id) recipeFilter["br_id"] = `eq.${br_id}`;

        const [recipes, versions, brands] = await Promise.all([
          sb<Recipe>("recipe_master_v2", sbQ("rp_id,name,br_id,category_large,category_mid,is_active,current_version_id", recipeFilter, { order: "name.asc", limit: "1000" })),
          sb<RecipeVer>("recipe_version", sbQ("rv_id,rp_id,price_dine_in,price_takeout,price_delivery,calculated_cost", { is_current: "eq.true" }, { limit: "1000" })),
          sb<Brand>("brand_master_v2", sbQ("br_id,br_name")),
        ]);

        const brandMap  = new Map(brands.map(b  => [b.br_id, b.br_name]));
        const versionByRv = new Map(versions.map(v => [v.rv_id, v]));
        const versionByRp = new Map(versions.map(v => [v.rp_id ?? "", v]));

        type Row = { name: string; brName: string; category: string; cost: number; price: number; costRate: number };
        let rows: Row[] = recipes
          .filter(r => !category || (r.category_large ?? "").includes(category))
          .map(r => {
            const ver = (r.current_version_id ? versionByRv.get(r.current_version_id) : null) ?? versionByRp.get(r.rp_id);
            const cost  = Number(ver?.calculated_cost) || 0;
            const price = Number(ver?.price_dine_in) || Number(ver?.price_takeout) || Number(ver?.price_delivery) || 0;
            return {
              name: r.name,
              brName: brandMap.get(r.br_id ?? "") ?? r.br_id ?? "-",
              category: [r.category_large, r.category_mid].filter(Boolean).join(" > "),
              cost,
              price,
              costRate: price > 0 ? (cost / price) * 100 : 0,
            };
          });

        if      (sort_by === "cost_rate_desc") rows.sort((a, b) => b.costRate - a.costRate);
        else if (sort_by === "cost_desc")      rows.sort((a, b) => b.cost - a.cost);
        else if (sort_by === "cost_asc")       rows.sort((a, b) => a.cost - b.cost);
        else                                   rows.sort((a, b) => a.name.localeCompare(b.name));

        rows = rows.slice(0, top_n);
        if (!rows.length) return { content: [{ type: "text", text: "> 레시피 데이터가 없습니다." }] };

        if (response_format === "json") {
          return { content: [{ type: "text", text: JSON.stringify({ totalRecipes: recipes.length, displayed: rows.length, rows }, null, 2) }] };
        }

        const ratedRows   = rows.filter(r => r.costRate > 0);
        const avgCostRate = ratedRows.length ? ratedRows.reduce((s, r) => s + r.costRate, 0) / ratedRows.length : 0;

        const lines: string[] = [
          `## HBS 레시피 원가 분석`,
          `> 활성 레시피 **${recipes.length}건** 중 **${rows.length}건** 표시 | 평균 원가율: **${avgCostRate.toFixed(1)}%**\n`,
          `| 메뉴명 | 브랜드 | 카테고리 | 원가 | 판매가(홀) | 원가율 |`,
          `|--------|--------|----------|----:|----------:|------:|`,
          ...rows.map(r => {
            const rateStr  = r.costRate > 0 ? `${r.costRate.toFixed(1)}%` : "-";
            const rateFlag = r.costRate > 40 ? " ⚠️" : r.costRate > 30 ? " 🔶" : "";
            return `| **${r.name}** | ${r.brName} | ${r.category || "-"} | ${fmtKrw(r.cost)} | ${fmtKrw(r.price)} | ${rateStr}${rateFlag} |`;
          }),
          ``,
          `> ⚠️ 원가율 40% 초과 &nbsp; 🔶 원가율 30~40%`,
        ];

        return { content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return { content: [{ type: "text", text: handleError(e) }], isError: true };
      }
    },
  );

  return srv;
}

// ── 서버 실행 ─────────────────────────────────────────────────────────────────
const transport_arg = process.argv[2];

if (transport_arg === "http") {
  const port = parseInt(process.env.PORT ?? process.argv[3] ?? "8765", 10);
  const httpServer = createServer(async (req, res) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const srv = createMcpServer();
    await srv.connect(transport);
    await transport.handleRequest(req, res, await new Promise(resolve => {
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => resolve(JSON.parse(body || "{}")));
    }));
  });
  httpServer.listen(port, "0.0.0.0", () => {
    process.stderr.write(`FTC+HBS MCP server running on port ${port}\n`);
  });
} else {
  const transport = new StdioServerTransport();
  await createMcpServer().connect(transport);
}
