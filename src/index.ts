#!/usr/bin/env node
/**
 * 공정거래위원회(FTC) 가맹사업 정보 MCP 서버
 * API: FftcBrandFrcsStatsService / getBrandFrcsStats (data.go.kr)
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "http";
import { z } from "zod";

// ── 설정 ──────────────────────────────────────────────────────────────────────
const SERVICE_KEY = process.env.FTC_SERVICE_KEY ?? "";
const ENDPOINT = "https://apis.data.go.kr/1130000/FftcBrandFrcsStatsService/getBrandFrcsStats";
const DEFAULT_ROWS = 20;
const CURRENT_YEAR = 2024; // 공정위 데이터는 보통 1~2년 전 기준이 최신

// ── 공통 유틸 ──────────────────────────────────────────────────────────────────
interface FrcsItem {
  yr: string;
  indutyLclasNm: string;
  indutyMlsfcNm: string;
  corpNm: string;
  brandNm: string;
  frcsCnt: number;        // 가맹점 수
  newFrcsRgsCnt: number;  // 신규 등록
  ctrtEndCnt: number;     // 계약 종료
  ctrtCncltnCnt: number;  // 계약 취소
  nmChgCnt: number;       // 상호 변경
  avrgSlsAmt: number;     // 평균 매출액 (만원)
  arUnitAvrgSlsAmt: number; // 면적단위 평균 매출액
}

interface ApiResponse {
  resultCode: string;
  resultMsg: string;
  numOfRows: string;
  pageNo: string;
  totalCount: number;
  items: FrcsItem[];
}

async function callApi(params: Record<string, string | number>): Promise<ApiResponse> {
  if (!SERVICE_KEY) throw new Error("FTC_SERVICE_KEY 환경변수가 설정되지 않았습니다.");

  const query = new URLSearchParams({
    serviceKey: SERVICE_KEY,
    resultType: "json",
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])),
  });

  const resp = await fetch(`${ENDPOINT}?${query}`, { signal: AbortSignal.timeout(30_000) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

  const data = await resp.json() as ApiResponse;
  if (data.resultCode !== "00") throw new Error(`API 오류 ${data.resultCode}: ${data.resultMsg}`);
  return data;
}

// 브랜드명으로 클라이언트 사이드 검색 (API가 brandNm 필터 미지원)
async function searchByBrandName(brandNm: string, yr: string, maxResults = 20): Promise<{ items: FrcsItem[], searched: number, total: number }> {
  const results: FrcsItem[] = [];
  let page = 1;
  let total = 0;
  const keyword = brandNm.toLowerCase();

  while (results.length < maxResults) {
    const data = await callApi({ pageNo: page, numOfRows: 100, yr });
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
    if (fetched >= total) break; // 전체 데이터 탐색
    page++;
  }

  return { items: results, searched: Math.min(page * 100, total), total };
}

function handleError(e: unknown): string {
  if (e instanceof Error) {
    if (e.message.includes("FTC_SERVICE_KEY")) return `⚠️ 설정 오류: ${e.message}`;
    if (e.message.includes("HTTP 401")) return "⚠️ 인증 오류: API 키가 올바르지 않습니다.";
    if (e.message.includes("HTTP 429")) return "⚠️ 호출 한도 초과: 잠시 후 다시 시도하세요.";
    return `⚠️ ${e.message}`;
  }
  return `⚠️ 알 수 없는 오류: ${String(e)}`;
}

function fmtAmt(val: number): string {
  if (!val) return "-";
  return `${val.toLocaleString()}만원`;
}

// ── MCP 서버 팩토리 ────────────────────────────────────────────────────────────
// HTTP 모드에서 요청마다 새 인스턴스를 생성해야 "Already connected" 오류를 방지할 수 있음

const yrSchema = z.string().regex(/^\d{4}$/).default(String(CURRENT_YEAR))
  .describe(`기준연도 (예: '2023'). 기본값: ${CURRENT_YEAR}년`);
const fmtSchema = z.enum(["markdown", "json"]).default("markdown")
  .describe("출력 형식: markdown(기본) 또는 json");
const pageSchema = {
  page_no: z.number().int().min(1).default(1).describe("페이지 번호"),
  num_of_rows: z.number().int().min(1).max(100).default(DEFAULT_ROWS).describe("페이지당 건수 (최대 100)"),
};

// ── MCP 서버 생성 함수 ─────────────────────────────────────────────────────────
function createMcpServer() {
  const srv = new McpServer({ name: "ftc-franchise-mcp-server", version: "1.0.0" });

// ── 도구 1: 브랜드별 가맹점 현황 검색 ──────────────────────────────────────────
  srv.registerTool(
  "ftc_search_franchise_stats",
  {
    title: "브랜드별 가맹점 현황 검색",
    description:
      "공정거래위원회 브랜드별 가맹점 현황을 조회합니다. " +
      "브랜드명·업종·연도로 필터링할 수 있으며, 가맹점 수·신규개점·폐점·평균매출액 등을 반환합니다. " +
      "예) '치킨' 브랜드의 2023년 가맹점 현황, 외식업 전체 현황 등.",
    inputSchema: {
      brand_nm: z.string().max(100).optional().describe("브랜드명 검색어 (부분 검색, 예: '치킨', '맥도날드')"),
      induty_lclas_nm: z.string().max(20).optional().describe("업종대분류 필터 (예: '외식', '도소매', '서비스')"),
      yr: yrSchema,
      ...pageSchema,
      response_format: fmtSchema,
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
        // 브랜드명 검색: 클라이언트 사이드 필터링
        const result = await searchByBrandName(brand_nm, yr, num_of_rows);
        items = result.items;
        total = result.items.length;
        searchNote = `\n> 최대 ${result.searched.toLocaleString()}건 탐색 (전체 ${result.total.toLocaleString()}건 중)\n`;
      } else {
        // 브랜드명 없으면 페이지 조회
        const data = await callApi({ pageNo: page_no, numOfRows: num_of_rows, yr });
        items = data.items ?? [];
        total = data.totalCount;
        hasMore = (page_no - 1) * num_of_rows + items.length < total;
      }

      // 업종 필터 (클라이언트 사이드)
      if (induty_lclas_nm) {
        items = items.filter(i => i.indutyLclasNm?.includes(induty_lclas_nm));
      }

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
  }
);

// ── 도구 2: 업종별 집계 현황 ──────────────────────────────────────────────────
  srv.registerTool(
  "ftc_get_industry_summary",
  {
    title: "업종별 가맹점 집계 현황",
    description:
      "특정 연도의 업종별 가맹점 통계를 집계해 반환합니다. " +
      "외식·도소매·서비스 등 업종별 전체 브랜드 수, 총 가맹점 수, 평균 매출액 등을 요약합니다.",
    inputSchema: {
      yr: yrSchema,
      response_format: fmtSchema,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async ({ yr, response_format }) => {
    try {
      // 전체 데이터를 모아서 집계 (최대 1000건씩 페이지)
      const allItems: FrcsItem[] = [];
      let page = 1;
      let total = 0;
      do {
        const data = await callApi({ pageNo: page, numOfRows: 100, yr });
        allItems.push(...(data.items ?? []));
        total = data.totalCount;
        page++;
      } while (allItems.length < total); // 전체 데이터 집계

      if (!allItems.length) return { content: [{ type: "text", text: "데이터가 없습니다." }] };

      // 업종대분류별 집계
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
          업종: induty,
          브랜드수: g.brands.size,
          총가맹점수: g.frcsCnt,
          신규: g.newCnt,
          종료: g.endCnt,
          평균매출액: g.avrgSlsAmts.length ? Math.round(g.avrgSlsAmts.reduce((a, b) => a + b, 0) / g.avrgSlsAmts.length) : 0,
        }))
        .sort((a, b) => b.총가맹점수 - a.총가맹점수);

      if (response_format === "json") {
        return { content: [{ type: "text", text: JSON.stringify({ yr, note: `상위 ${allItems.length}건 기준`, summary }, null, 2) }] };
      }

      const lines = [
        `## 업종별 가맹점 집계 (${yr}년)\n`,
        `*상위 ${allItems.length}건 기준 — 전체 ${total.toLocaleString()}건 중*\n`,
        "| 업종 | 브랜드 수 | 총 가맹점 | 신규 | 종료 | 평균매출(만원) |",
        "|------|--------:|--------:|----:|----:|------------:|",
      ];
      for (const s of summary) {
        lines.push(`| ${s.업종} | ${s.브랜드수.toLocaleString()} | ${s.총가맹점수.toLocaleString()} | ${s.신규} | ${s.종료} | ${s.평균매출액 ? s.평균매출액.toLocaleString() : "-"} |`);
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
      // 현재 연도 전체 데이터 로드
      async function fetchAll(year: string): Promise<FrcsItem[]> {
        const all: FrcsItem[] = [];
        let page = 1;
        let total = 0;
        do {
          const data = await callApi({ pageNo: page, numOfRows: 100, yr: year });
          all.push(...(data.items ?? []));
          total = data.totalCount;
          page++;
        } while (all.length < total);
        return all;
      }

      const prevYr = String(Number(yr) - 1);
      const [curItems, prevItems] = await Promise.all([fetchAll(yr), fetchAll(prevYr)]);

      if (!curItems.length) return { content: [{ type: "text", text: `${yr}년 데이터가 없습니다.` }] };

      // 현재 연도 집계
      const curCorps  = new Set(curItems.map(i => i.corpNm));
      const curBrands = new Set(curItems.map(i => `${i.corpNm}::${i.brandNm}`));
      const totalFrcs = curItems.reduce((s, i) => s + i.frcsCnt, 0);
      const newFrcs   = curItems.reduce((s, i) => s + i.newFrcsRgsCnt, 0);
      const endFrcs   = curItems.reduce((s, i) => s + i.ctrtEndCnt + i.ctrtCncltnCnt, 0);

      // 전년도 집합 (신규 판별용)
      const prevCorps  = new Set(prevItems.map(i => i.corpNm));
      const prevBrands = new Set(prevItems.map(i => `${i.corpNm}::${i.brandNm}`));

      // 신규 = 현재 연도에 있지만 전년도에 없는 것
      const newCorpSet  = new Set([...curCorps].filter(c => !prevCorps.has(c)));
      const newBrandSet = new Set([...curBrands].filter(b => !prevBrands.has(b)));

      const stats = {
        yr,
        prevYr,
        가맹본부: { 전체: curCorps.size, 신규: newCorpSet.size },
        브랜드:   { 전체: curBrands.size, 신규: newBrandSet.size },
        가맹점:   { 전체: totalFrcs, 신규신규등록: newFrcs, 계약종료: endFrcs },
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

      const results: FrcsItem[] = [];
      for (const name of names) {
        const { items } = await searchByBrandName(name, yr, 5);
        // 정확 일치 우선, 없으면 첫 번째 결과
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
      ];
      for (const r of results) {
        lines.push(`| **${r.brandNm}** | ${r.indutyLclasNm} | ${r.corpNm} | ${r.frcsCnt.toLocaleString()} | ${r.newFrcsRgsCnt} | ${r.ctrtEndCnt + r.ctrtCncltnCnt} | ${fmtAmt(r.avrgSlsAmt)} |`);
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
  const httpServer = createServer(async (req, res) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const srv = createMcpServer(); // 요청마다 새 인스턴스 생성
    await srv.connect(transport);
    await transport.handleRequest(req, res, await new Promise(resolve => {
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => resolve(JSON.parse(body || "{}")));
    }));
  });
  httpServer.listen(port, "0.0.0.0", () => {
    process.stderr.write(`FTC MCP server running on port ${port}\n`);
  });
} else {
  const transport = new StdioServerTransport();
  await createMcpServer().connect(transport);
}
