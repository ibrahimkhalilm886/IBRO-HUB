// app/api/reports/route.ts
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { isReportType, periodRange, type Report, type ReportType } from "../../../lib/reports";
import { buildAny } from "../../../lib/report-hub";
import { isDate } from "../../../lib/report-data";
import { reportFileName, toCsv, toPdf, toXlsx } from "../../../lib/report-export";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const db =
  supabaseUrl && supabaseKey
    ? createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

const CACHE_TTL_MS = 20_000;
const MAX_CACHE_ENTRIES = 100;
const apiReportCache = new Map<string, { expiresAt: number; report: Report }>();
const inFlightReports = new Map<string, Promise<Report>>();

function setCache(key: string, report: Report) {
  if (apiReportCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = apiReportCache.keys().next().value;
    if (oldestKey) apiReportCache.delete(oldestKey);
  }
  apiReportCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, report });
}

async function loadCached(type: ReportType, from: string, to: string): Promise<Report> {
  const key = `${type}:${from}:${to}`;
  const hit = apiReportCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.report;
  }
  if (hit) {
    apiReportCache.delete(key);
  }

  const existing = inFlightReports.get(key);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    try {
      const report = await buildAny(db, type, from, to);
      setCache(key, report);
      return report;
    } finally {
      inFlightReports.delete(key);
    }
  })();

  inFlightReports.set(key, promise);
  return promise;
}

function safeDownloadName(report: Report, ext: "pdf" | "xlsx" | "csv"): string {
  return reportFileName(report, ext).replace(/[^a-zA-Z0-9._-]/g, "_");
}

function extractBearerToken(req: NextRequest): string {
  const authHeader = req.headers.get("authorization") || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

export async function GET(req: NextRequest) {
  if (!db) {
    return NextResponse.json({ error: "Server not configured" }, { status: 500 });
  }

  const token = extractBearerToken(req);
  if (!token) {
    return NextResponse.json({ error: "Please log in again" }, { status: 401 });
  }

  const { data: auth, error: authError } = await db.auth.getUser(token);
  if (authError || !auth?.user) {
    return NextResponse.json({ error: "Please log in again" }, { status: 401 });
  }

  const params = req.nextUrl.searchParams;
  const type = params.get("type");
  if (!isReportType(type)) {
    return NextResponse.json({ error: "Unknown report type" }, { status: 400 });
  }

  const preset = periodRange(params.get("period") || "today");
  const rawFrom = params.get("from");
  const rawTo = params.get("to");

  const from = isDate(rawFrom) ? rawFrom : preset.from;
  const to = isDate(rawTo) ? rawTo : isDate(rawFrom) ? rawFrom : preset.to;

  if (from > to) {
    return NextResponse.json({ error: "from date is after to date" }, { status: 400 });
  }

  try {
    const report = await loadCached(type, from, to);
    const format = (params.get("format") || "json").toLowerCase();

    if (format === "csv") {
      return new NextResponse(toCsv(report), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${safeDownloadName(report, "csv")}"`,
          "Cache-Control": "no-store",
        },
      });
    }

    if (format === "xlsx") {
      const xlsxBuffer = await toXlsx(report);
      return new NextResponse(new Uint8Array(xlsxBuffer), {
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${safeDownloadName(report, "xlsx")}"`,
          "Cache-Control": "no-store",
        },
      });
    }

    if (format === "pdf") {
      const pdfBytes = await toPdf(report);
      return new NextResponse(new Uint8Array(pdfBytes), {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${safeDownloadName(report, "pdf")}"`,
          "Cache-Control": "no-store",
        },
      });
    }

    return NextResponse.json(report, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("Report error:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Report failed" },
      { status: 500 }
    );
  }
}
