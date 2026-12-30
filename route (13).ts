// app/api/telegram/webhook/route.ts
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { addDays, bdToday } from "../../../../lib/report-data";
import {
  REPORT_GROUPS,
  REPORT_TYPES,
  isReportType,
  periodRange,
  reportText,
  type Report,
  type ReportType,
} from "../../../../lib/reports";
import { buildAny } from "../../../../lib/report-hub";
import { reportFileName, toPdf, toXlsx } from "../../../../lib/report-export";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const botToken = process.env.BUSINESS_REPORT_BOT_TOKEN;
const chatId = process.env.BUSINESS_REPORT_CHAT_ID;
const cronSecret = process.env.CRON_SECRET;
const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;

const db =
  supabaseUrl && supabaseKey
    ? createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

const reportCache = new Map<string, { expiresAt: number; report: Report }>();
const pendingCustomPeriod = new Map<string, ReportType>();

async function getCachedReport(type: ReportType, from: string, to: string): Promise<Report> {
  const key = `${type}:${from}:${to}`;
  const hit = reportCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.report;
  const report = await buildAny(db, type, from, to);
  reportCache.set(key, { expiresAt: Date.now() + 30_000, report });
  return report;
}

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c] as string));

const pairRows = <T,>(items: T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / 2) }, (_, i) => items.slice(i * 2, i * 2 + 2));

async function send(text: string) {
  const parts: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    if ((current + "\n" + line).length > 3800) {
      parts.push(current);
      current = line;
    } else {
      current = current ? current + "\n" + line : line;
    }
  }
  if (current) parts.push(current);
  for (const part of parts) {
    await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: part,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(15000),
    });
  }
}

async function sendDocument(data: Uint8Array | Buffer, filename: string, mime: string, caption = "") {
  const form = new FormData();
  form.append("chat_id", String(chatId));
  if (caption) form.append("caption", caption);
  form.append("document", new Blob([new Uint8Array(data)], { type: mime }), filename);
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`Telegram file upload failed (${res.status})`);
}

async function tg(method: string, body: Record<string, unknown>) {
  await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
}

const PERIOD_BUTTONS = [
  ["today", "আজ (Today)"],
  ["yesterday", "গতকাল (Yesterday)"],
  ["tomorrow", "আগামীকাল (Tomorrow)"],
  ["week", "এই সপ্তাহ (Week)"],
  ["month", "এই মাস (Month)"],
  ["lastmonth", "গত মাস (Last Month)"],
  ["year", "১ বছর / Year"],
];

const sendMenu = () =>
  tg("sendMessage", {
    chat_id: chatId,
    text: "📊 <b>IBRO রিপোর্ট মেনু</b>\nযে রিপোর্ট ক্যাটাগরি চান সেটা বেছে নিন:",
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: pairRows(REPORT_GROUPS.map((g) => ({ text: g.label, callback_data: `g:${g.id}` }))),
    },
  });

const sendGroup = (groupId: string) =>
  tg("sendMessage", {
    chat_id: chatId,
    text: `<b>${esc(REPORT_GROUPS.find((g) => g.id === groupId)?.label || "Reports")}</b>\nসাব-রিপোর্ট বেছে নিন:`,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        ...pairRows(
          REPORT_TYPES.filter((t) => t.group === groupId).map((t) => ({
            text: t.label,
            callback_data: `m:${t.id}`,
          }))
        ),
        [{ text: "⬅️ মেনু", callback_data: "menu" }],
      ],
    },
  });

const sendPeriods = (type: ReportType) =>
  tg("sendMessage", {
    chat_id: chatId,
    text: `<b>${esc(REPORT_TYPES.find((t) => t.id === type)?.label)}</b>\nকোন সময়ের রিপোর্ট চান?`,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        ...pairRows(
          PERIOD_BUTTONS.map(([id, label]) => ({
            text: label,
            callback_data: `r:${type}:${id}`,
          }))
        ),
        [{ text: "🗓️ কাস্টম তারিখ (Custom Date)", callback_data: `c:${type}` }],
        [{ text: "⬅️ মেনু", callback_data: "menu" }],
      ],
    },
  });

async function sendFullReport(type: ReportType, from: string, to: string, origin?: string) {
  if (from > to) {
    await send("⚠️ শুরুর তারিখ শেষের তারিখের পরে হতে পারে না। সঠিক তারিখ দিন।");
    return;
  }

  const report = await getCachedReport(type, from, to);
  await send(reportText(report));
  const [pdf, xlsx] = await Promise.all([toPdf(report), toXlsx(report)]);
  await Promise.all([
    sendDocument(pdf, reportFileName(report, "pdf"), "application/pdf", `📄 PDF: ${report.title} (${from} → ${to})`),
    sendDocument(
      xlsx,
      reportFileName(report, "xlsx"),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      `📊 Excel: ${report.title} (${from} → ${to})`
    ),
  ]);

  if (type === "dpnl_01_daily_summary" && origin && cronSecret) {
    await fetch(new URL("/api/telegram/business-report", origin), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cronSecret}` },
      body: JSON.stringify({ from, to }),
      signal: AbortSignal.timeout(50000),
    }).catch(() => null);
  }
}

const BN = "০১২৩৪৫৬৭৮৯";
const toEn = (s: string) => s.replace(/[০-৯]/g, (d) => String(BN.indexOf(d)));
const pad = (n: number) => String(n).padStart(2, "0");

function extractDateRange(raw: string): { from: string; to: string } | null {
  const text = toEn(raw);
  const iso = [...text.matchAll(/(\d{4})-(\d{1,2})-(\d{1,2})/g)].map(
    (m) => `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`
  );
  const dmy = [...text.matchAll(/(\d{1,2})[/.](\d{1,2})[/.](\d{4})/g)].map(
    (m) => `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`
  );
  const dates = [...iso, ...dmy].filter((d) => !Number.isNaN(Date.parse(d))).sort();
  if (!dates.length) return null;
  return { from: dates[0], to: dates[dates.length - 1] };
}

function parseQuickRequest(raw: string): { type: ReportType; from: string; to: string } | null {
  const text = toEn(raw).toLowerCase().replace(/@\w+/, "").trim();
  const isCommand = text.startsWith("/");
  const hasKeyword =
    /report|রিপোর্ট|রিপোট|stock|স্টক|ads|বিজ্ঞাপন|cash|ক্যাশ|purchase|পারচেজ|profit|লাভ|courier|কুরিয়ার|menu|মেনু/.test(
      text
    );
  if (!isCommand && !hasKeyword) return null;

  let type: ReportType = "dpnl_01_daily_summary";
  if (/stock|স্টক/.test(text)) type = "stock_01_overview";
  else if (/ads|বিজ্ঞাপন|marketing|মার্কেটিং/.test(text)) type = "ads_01_overview";
  else if (/cash|ক্যাশ|ledger|লেজার/.test(text)) type = "cash_01_overview";
  else if (/purchase|পারচেজ|supplier|সাপ্লায়ার/.test(text)) type = "pur_01_overview";
  else if (/profit|loss|লাভ|লোকসান/.test(text)) type = "dpnl_05_net_profit";
  else if (/courier|কুরিয়ার|return|রিটার্ন/.test(text)) type = "courier_01_overview";
  else if (/sales|order|অর্ডার|সেল/.test(text)) type = "sales_01_overview";

  const today = bdToday();
  const custom = extractDateRange(text);
  if (custom) return { type, from: custom.from, to: custom.to };

  const monthStart = (d: string) => `${d.slice(0, 8)}01`;
  if (/গত মাস|last month/.test(text)) {
    const last = addDays(monthStart(today), -1);
    return { type, from: monthStart(last), to: last };
  }
  if (/এই মাস|this month/.test(text)) return { type, from: monthStart(today), to: today };
  if (/আগামীকাল|tomorrow/.test(text)) return { type, from: addDays(today, 1), to: addDays(today, 1) };
  if (/গতকাল|yesterday/.test(text)) return { type, from: addDays(today, -1), to: addDays(today, -1) };
  if (/সপ্তাহ|week/.test(text)) return { type, from: addDays(today, -6), to: today };
  if (/বছর|year/.test(text)) return { type, from: `${today.slice(0, 4)}-01-01`, to: today };

  return { type, from: today, to: today };
}

export async function POST(req: NextRequest) {
  const ok = NextResponse.json({ ok: true });
  if (!webhookSecret || req.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }
  if (!db || !botToken || !chatId) return ok;

  const origin = new URL(req.url).origin;
  const update = await req.json().catch(() => null);
  const cb = update?.callback_query;

  if (cb) {
    if (String(cb.message?.chat?.id) !== String(chatId)) return ok;
    const data = String(cb.data || "");
    await tg("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: data.startsWith("r:") ? "রিপোর্ট ও PDF/Excel তৈরি হচ্ছে..." : undefined,
    });

    try {
      if (data === "menu") await sendMenu();
      else if (data.startsWith("g:")) await sendGroup(data.slice(2));
      else if (data.startsWith("m:") && isReportType(data.slice(2))) await sendPeriods(data.slice(2) as ReportType);
      else if (data.startsWith("c:") && isReportType(data.slice(2))) {
        const repType = data.slice(2) as ReportType;
        pendingCustomPeriod.set(String(cb.from?.id || chatId), repType);
        await send(
          "🗓️ <b>কাস্টম তারিখ লিখুন</b>\nউদাহরণ: <code>2026-12-01 to 2026-12-14</code> অথবা <code>01/12/2026 - 14/12/2026</code>"
        );
      } else if (data.startsWith("r:")) {
        const [, type, period] = data.split(":");
        if (isReportType(type)) {
          const { from, to } = periodRange(period);
          await sendFullReport(type, from, to, origin);
        }
      }
    } catch (error) {
      await send(`রিপোর্ট বানানো যায়নি: ${esc(error instanceof Error ? error.message : "অজানা সমস্যা")}`);
    }
    return ok;
  }

  const msg = update?.message;
  if (!msg?.text || msg.from?.is_bot || String(msg.chat?.id) !== String(chatId)) return ok;

  const text: string = msg.text.trim();
  const userKey = String(msg.from?.id || chatId);

  if (/^\/(menu|start)$/i.test(text)) {
    await sendMenu();
    return ok;
  }

  const waitingType = pendingCustomPeriod.get(userKey);
  if (waitingType) {
    const range = extractDateRange(text);
    if (range) {
      pendingCustomPeriod.delete(userKey);
      await sendFullReport(waitingType, range.from, range.to, origin);
      return ok;
    }
  }

  const parsed = parseQuickRequest(text);
  if (parsed) {
    await sendFullReport(parsed.type, parsed.from, parsed.to, origin);
  }
  return ok;
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "IBRO Full Report Bot",
    webhookSecret: Boolean(webhookSecret),
  });
}
