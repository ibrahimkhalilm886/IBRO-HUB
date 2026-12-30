import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { ImageResponse } from "next/og";
import { bdToday, dayRange, getMarketing, isDate } from "../../../../lib/report-data";
import { createElement as h, type CSSProperties, type ReactNode } from "react";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const supabaseUrl =
  process.env.SUPABASE_URL ||
  process.env.NEXT_PUBLIC_SUPABASE_URL;

const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const botToken = process.env.BUSINESS_REPORT_BOT_TOKEN;
const chatId = process.env.BUSINESS_REPORT_CHAT_ID;
const cronSecret = process.env.CRON_SECRET;

const supabase =
  supabaseUrl && supabaseKey
    ? createClient(supabaseUrl, supabaseKey, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      })
    : null;

type Row = Record<string, any>;

const num = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

let currencySymbol = "৳";

const money = (value: number) =>
  currencySymbol + Math.round(value).toLocaleString("en-IN");

type FontFile = { name: string; data: ArrayBuffer; weight: 400 | 700; style: "normal" };
let fontCache: FontFile[] | null = null;

async function loadGoogleFont(family: string, weight: 400 | 700): Promise<FontFile> {
  const css = await (
    await fetch(`https://fonts.googleapis.com/css2?family=${family}:wght@${weight}`, {
      signal: AbortSignal.timeout(8000),
    })
  ).text();
  const match = css.match(/src: url\((.+?)\) format\('(opentype|truetype)'\)/);
  if (!match) throw new Error(`Font not found: ${family}`);
  const data = await (await fetch(match[1], { signal: AbortSignal.timeout(8000) })).arrayBuffer();
  return { name: "Report", data, weight, style: "normal" };
}

// ইংরেজি অক্ষরের জন্য Inter, ৳ চিহ্নের জন্য Noto Sans Bengali
async function loadReportFonts(): Promise<FontFile[] | undefined> {
  if (fontCache) return fontCache;
  try {
    fontCache = await Promise.all([
      loadGoogleFont("Inter", 400),
      loadGoogleFont("Inter", 700),
      loadGoogleFont("Noto+Sans+Bengali", 400),
      loadGoogleFont("Noto+Sans+Bengali", 700),
    ]);
    return fontCache;
  } catch (error) {
    console.error("Report font load failed:", error);
    return undefined;
  }
}

function getFormattedBangladeshDate(dateStr: string) {
  const d = new Date(`${dateStr}T12:00:00+06:00`);
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    day: "2-digit",
    month: "long",
    year: "numeric",
    weekday: "long",
  }).format(d);

  const [weekday, rest] = formatted.split(", ");
  return rest && weekday ? `${rest} | ${weekday}` : formatted;
}

const box = (style: CSSProperties, ...children: ReactNode[]) =>
  h("div", { style: { display: "flex", flexDirection: "column", ...style } }, ...children);

const text = (value: string, style: CSSProperties) =>
  h("div", { style: { display: "flex", ...style } }, value);

const line = () => box({ height: 3, background: "#334155", margin: "44px 0" });

const row = (label: string, value: string, color = "#ffffff") =>
  box(
    { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 34 },
    text(label, { fontSize: 36, color: "#cbd5e1" }),
    text(value, { fontSize: 46, fontWeight: 700, color })
  );

const stat = (label: string, value: string) =>
  box(
    { width: 480, background: "#1e293b", borderRadius: 36, padding: 36, marginBottom: 24 },
    text(label, { fontSize: 30, color: "#a9b8cc" }),
    text(value, { fontSize: 62, fontWeight: 700, marginTop: 16 })
  );

const section = (title: string, ...rows: ReactNode[]) =>
  box({}, line(), text(title, { fontSize: 44, fontWeight: 700, marginBottom: 12 }), ...rows);

export async function GET() {
  return NextResponse.json({
    success: true,
    status: "Active",
    service: "IBRO Business Hub",
    report: "Full Business Profit",
    version: "3.0.1",
    endpoint: "POST /api/telegram/business-report",
    database: supabase ? "Configured" : "Missing configuration",
    telegram: botToken && chatId ? "Configured" : "Missing configuration",
  });
}

export async function POST(request: NextRequest) {
  try {
    // 1. Security
    if (!cronSecret || request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ success: false, message: "Unauthorized" }, { status: 401 });
    }

    // 2. Configuration
    if (!supabase || !botToken || !chatId) {
      return NextResponse.json(
        { success: false, message: "Missing Supabase or Telegram configuration" },
        { status: 500 }
      );
    }

    // 3. Date range
    const body = await request.json().catch(() => ({}));
    const today = bdToday();
    const date: string = isDate(body?.to) ? body.to : isDate(body?.from) ? body.from : today;
    const fromDate: string = isDate(body?.from) ? body.from : date;

    if (fromDate > date) {
      return NextResponse.json(
        { success: false, message: "from date is after to date" },
        { status: 400 }
      );
    }

    const isRange = fromDate !== date;
    const formattedDate = isRange ? `${fromDate} → ${date}` : getFormattedBangladeshDate(date);
    const { start, end } = dayRange(fromDate, date);

    // 4. Parallel data fetch
    const [
      { data: orderData, error: orderError },
      marketing,
      { data: expenseData, error: expenseError },
      { data: courierData, error: courierError },
      { data: dueData, error: dueError },
    ] = await Promise.all([
      supabase
        .from("orders")
        .select("id, order_number, status, total, advance_paid, purchase_cost")
        .gte("created_at", start)
        .lt("created_at", end),
      getMarketing(supabase, fromDate, date),
      supabase
        .from("expenses")
        .select("amount, category, entry_type")
        .gte("expense_date", fromDate)
        .lte("expense_date", date),
      supabase
        .from("courier_shipments")
        .select("order_id, courier_status, delivery_fee, cod_amount, submitted_at")
        .gte("submitted_at", start)
        .lt("submitted_at", end),
      supabase
        .from("courier_shipments")
        .select("cod_amount, courier_status, settlement_status")
        .ilike("courier_status", "%delivered%"),
    ]);

    if (orderError) throw orderError;
    if (expenseError) throw expenseError;
    if (courierError) throw courierError;
    if (dueError) throw dueError;

    const orders: Row[] = orderData || [];
    const deliveredOrders = orders.filter((o) => String(o.status).toLowerCase() === "delivered");
    const activeOrders = orders.filter(
      (o) => !["cancelled", "returned"].includes(String(o.status).toLowerCase())
    );
    const deliveredIds = deliveredOrders.map((o) => o.id).filter(Boolean);

    // 5. Order items cost & delivered courier cost
    let productCost = 0;
    let courierCost = 0;

    if (deliveredIds.length > 0) {
      const [{ data: items, error: itemError }, { data: deliveredShipments, error: feeError }] =
        await Promise.all([
          supabase.from("order_items").select("order_id, quantity, unit_cost").in("order_id", deliveredIds),
          supabase.from("courier_shipments").select("order_id, delivery_fee").in("order_id", deliveredIds),
        ]);

      if (itemError) throw itemError;
      if (feeError) throw feeError;

      const itemCosts: Record<string, number> = {};
      for (const item of items || []) {
        const oid = String(item.order_id ?? "");
        itemCosts[oid] = (itemCosts[oid] || 0) + num(item.quantity) * num(item.unit_cost);
      }

      for (const order of deliveredOrders) {
        const calculated = itemCosts[String(order.id)] || 0;
        productCost += calculated > 0 ? calculated : num(order.purchase_cost);
      }

      const feeByOrder: Record<string, number> = {};
      for (const shipment of deliveredShipments || []) {
        const oid = String(shipment.order_id ?? "");
        if (!(oid in feeByOrder)) {
          feeByOrder[oid] = num(shipment.delivery_fee);
        }
      }
      courierCost = Object.values(feeByOrder).reduce((sum, fee) => sum + fee, 0);
    }

    const deliveredSales = deliveredOrders.reduce((sum, order) => sum + num(order.total), 0);
    const orderValue = activeOrders.reduce((sum, order) => sum + num(order.total), 0);

    // 6. Marketing & Expenses
    const adsCost = marketing.spend;
    const attributedRevenue = marketing.revenue;
    const expenses = (expenseData || []).reduce((sum, expense) => sum + num(expense.amount), 0);

    // 7. Courier status
    const shipments: Row[] = courierData || [];
    const courierStatus = {
      delivered: 0,
      pending: 0,
      returned: 0,
      other: 0,
    };

    for (const shipment of shipments) {
      const status = String(shipment.courier_status || "").toLowerCase();
      if (status.includes("deliver") && !status.includes("return")) {
        courierStatus.delivered++;
      } else if (status.includes("return") || status.includes("cancel")) {
        courierStatus.returned++;
      } else if (status.includes("pending") || status.includes("transit") || status.includes("hold")) {
        courierStatus.pending++;
      } else {
        courierStatus.other++;
      }
    }

    // 8. Profit & Collection
    const totalCosts = productCost + adsCost + expenses + courierCost;
    const netProfit = deliveredSales - totalCosts;

    const totalCollection =
      deliveredSales +
      orders
        .filter((o) => !deliveredIds.includes(o.id))
        .reduce((sum, o) => sum + num(o.advance_paid), 0);

    const courierDue = (dueData || [])
      .filter((sh: Row) => sh.settlement_status !== "settled")
      .reduce((sum: number, sh: Row) => sum + num(sh.cod_amount), 0);

    const fonts = await loadReportFonts();
    currencySymbol = fonts ? "৳" : "Tk ";
    const profitColor = netProfit >= 0 ? "#4ade80" : "#f87171";

    const report = box(
      {
        width: "100%",
        height: "100%",
        background: "#101827",
        color: "#ffffff",
        padding: 48,
        fontFamily: fonts ? "Report" : "sans-serif",
      },
      box(
        { flexDirection: "row", alignItems: "center" },
        box(
          {
            width: 124,
            height: 124,
            borderRadius: 32,
            background: "#24385a",
            alignItems: "center",
            justifyContent: "center",
          },
          h(
            "svg",
            {
              width: 72,
              height: 72,
              viewBox: "0 0 24 24",
              fill: "none",
              stroke: "#60a5fa",
              strokeWidth: 2,
              strokeLinecap: "round",
            },
            h("path", { d: "M3 13l6-6 4 3 8-7M5 18v3M10 15v6M15 16v5M20 12v9" })
          )
        ),
        box(
          { marginLeft: 26, flexGrow: 1 },
          text("IBRO BUSINESS HUB", { fontSize: 52, fontWeight: 700 }),
          text("BUSINESS INTELLIGENCE REPORT", { fontSize: 28, color: "#a9b8cc", marginTop: 8 })
        ),
        text(isRange ? "RANGE" : "DAILY", {
          fontSize: 32,
          color: "#22c55e",
          background: "#0f2f2a",
          borderRadius: 40,
          padding: "12px 26px",
        })
      ),
      line(),
      text(isRange ? "PERFORMANCE" : "DAILY PERFORMANCE", {
        fontSize: 66,
        fontWeight: 700,
        lineHeight: 1.2,
      }),
      text(`📅 ${formattedDate}`, { fontSize: 34, color: "#a9b8cc", margin: "24px 0 44px" }),
      box(
        { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between" },
        stat("TOTAL SALES", money(orderValue)),
        stat("TOTAL ORDERS", String(orders.length)),
        stat("TOTAL EXPENSE", money(totalCosts)),
        stat("NET PROFIT", money(netProfit))
      ),
      section(
        "📢 MARKETING PERFORMANCE",
        row("Facebook Ads Cost", money(adsCost)),
        row("Total Messages", marketing.messages == null ? "—" : String(marketing.messages)),
        row("Total Leads", marketing.leads == null ? "—" : String(marketing.leads)),
        row("ROAS", `${adsCost > 0 ? (attributedRevenue / adsCost).toFixed(2) : "0.00"}x`)
      ),
      section(
        "📦 COURIER PERFORMANCE",
        row("Total Parcel", String(shipments.length)),
        row("Delivered", String(courierStatus.delivered), "#4ade80"),
        row("Pending", String(courierStatus.pending + courierStatus.other), "#fbbf24"),
        row("Returned", String(courierStatus.returned), "#f87171")
      ),
      section(
        "💳 PAYMENT SUMMARY",
        row("Total Collection", money(totalCollection)),
        row("Courier Due", money(courierDue))
      ),
      line(),
      box(
        {
          background: netProfit >= 0 ? "#1c3a36" : "#3f1d24",
          borderRadius: 36,
          padding: 40,
        },
        text(isRange ? "NET PROFIT" : "TODAY'S NET PROFIT", {
          fontSize: 34,
          fontWeight: 700,
          color: profitColor,
        }),
        text(money(netProfit), {
          fontSize: 78,
          fontWeight: 700,
          color: profitColor,
          margin: "16px 0",
        }),
        text("Business performance summary", { fontSize: 32, color: "#bbf7d0" })
      ),
      line(),
      box(
        { alignItems: "center" },
        text("IBRO BUSINESS HUB", { fontSize: 46, fontWeight: 700 }),
        text("Automated Business Reporting System", { fontSize: 32, color: "#a9b8cc", marginTop: 20 }),
        text("Powered by IBRO", { fontSize: 32, color: "#a9b8cc", marginTop: 16 })
      )
    );

    const png = await new ImageResponse(report, {
      width: 1080,
      height: 2990,
      emoji: "twemoji",
      fonts,
    }).arrayBuffer();

    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", `IBRO Report · ${formattedDate}`);
    form.append("photo", new Blob([png], { type: "image/png" }), `report-${date}.png`);

    const telegramResponse = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
      method: "POST",
      body: form,
      cache: "no-store",
      signal: AbortSignal.timeout(30000),
    });

    const telegramResult = await telegramResponse.json();

    if (!telegramResponse.ok || !telegramResult.ok) {
      console.error("Telegram Error:", telegramResult.description);
      return NextResponse.json(
        {
          success: false,
          message: "Telegram delivery failed",
          error: telegramResult.description || "Unknown error",
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      success: true,
      message: "Daily business report sent successfully",
      reportDate: date,
      telegramMessageId: telegramResult.result.message_id,
      summary: {
        totalOrders: orders.length,
        deliveredOrders: deliveredOrders.length,
        deliveredSales,
        productCost,
        adsCost,
        expenses,
        courierCost,
        netProfit,
      },
    });
  } catch (error) {
    console.error("IBRO Business Report Error:", error);
    return NextResponse.json(
      {
        success: false,
        message: "Business report generation failed",
        error: error instanceof Error ? error.message : "Unknown server error",
      },
      { status: 500 }
    );
  }
}
