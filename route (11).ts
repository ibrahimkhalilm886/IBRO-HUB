import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface HubSummaryInput {
  delivered?: number;
  partial?: number;
  noResponse?: number;
  userProblem?: number;
  cancelled?: number;
  parcelRatings?: Array<{
    parcelId: string;
    ratingCount: number;
    avgRating?: number;
  }>;
}

interface ParcelRatingSummary {
  parcelId: string;
  count: number;
  totalStars: number;
}

function getDhakaDayStartISO(): string {
  const now = new Date();
  const dhakaDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  // Bangladesh is UTC+06:00 throughout the year.
  return new Date(`${dhakaDate}T00:00:00+06:00`).toISOString();
}

function getDhakaDayEndISO(): string {
  const start = new Date(getDhakaDayStartISO());
  return new Date(start.getTime() + 24 * 60 * 60 * 1000).toISOString();
}

function formatDhakaDateTime(): { dateStr: string; timeStr: string } {
  const now = new Date();
  return {
    dateStr: new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Dhaka",
      day: "2-digit",
      month: "short",
      year: "numeric",
    }).format(now),
    timeStr: new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Dhaka",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(now),
  };
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeCount(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function getAdminSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  // Daily server reports should use the service-role key so RLS does not
  // silently hide records. The anon-key fallback is retained for compatibility.
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function normalizeStatus(status: unknown): string {
  return String(status ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function statusIs(status: string, values: string[]): boolean {
  return values.includes(status);
}

async function buildReportMessage(bodyInput?: HubSummaryInput) {
  const supabase = getAdminSupabase();
  const dayStartISO = getDhakaDayStartISO();
  const dayEndISO = getDhakaDayEndISO();
  const { dateStr, timeStr } = formatDhakaDateTime();

  let newProfileCount = 0;
  let totalCustomerCount = 0;
  let latestCustomerText = "আজ এখনো কোনো নতুন প্রোফাইল যুক্ত হয়নি";
  let delivered = safeCount(bodyInput?.delivered);
  let partial = safeCount(bodyInput?.partial);
  let noResponse = safeCount(bodyInput?.noResponse);
  let userProblem = safeCount(bodyInput?.userProblem);
  let cancelled = safeCount(bodyInput?.cancelled);
  let totalOrdersToday = 0;
  let totalRatingsCount = 0;
  let averageRating: number | null = null;
  let ratingsFromDatabase = false;

  const parcelRatingMap = new Map<string, ParcelRatingSummary>();
  for (const item of bodyInput?.parcelRatings ?? []) {
    const parcelId = String(item?.parcelId ?? "").trim();
    if (!parcelId) continue;
    const count = safeCount(item.ratingCount);
    const avg = Number(item.avgRating);
    parcelRatingMap.set(parcelId, {
      parcelId,
      count,
      totalStars:
        item.avgRating !== undefined && Number.isFinite(avg)
          ? avg * count
          : count * 5,
    });
  }

  if (supabase) {
    const [newProfilesResult, allProfilesResult, latestProfileResult, ordersResult, reviewsResult] =
      await Promise.all([
        supabase
          .from("customer_profiles")
          .select("id", { count: "exact", head: true })
          .gte("created_at", dayStartISO)
          .lt("created_at", dayEndISO),
        supabase
          .from("customer_profiles")
          .select("id", { count: "exact", head: true }),
        supabase
          .from("customer_profiles")
          .select("full_name, phone")
          .gte("created_at", dayStartISO)
          .lt("created_at", dayEndISO)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabase
          .from("orders")
          .select("id, order_number, order_status, created_at")
          .gte("created_at", dayStartISO)
          .lt("created_at", dayEndISO)
          .limit(5000),
        supabase
          .from("product_reviews")
          .select("id, rating, created_at")
          .gte("created_at", dayStartISO)
          .lt("created_at", dayEndISO)
          .limit(5000),
      ]);

    if (newProfilesResult.error) {
      throw new Error(`Customer profile query failed: ${newProfilesResult.error.message}`);
    }
    if (allProfilesResult.error) {
      throw new Error(`Total customer query failed: ${allProfilesResult.error.message}`);
    }
    if (ordersResult.error) {
      throw new Error(`Orders query failed: ${ordersResult.error.message}`);
    }
    if (reviewsResult.error) {
      throw new Error(`Customer rating query failed: ${reviewsResult.error.message}`);
    }

    newProfileCount = newProfilesResult.count ?? 0;
    totalCustomerCount = allProfilesResult.count ?? 0;

    if (latestProfileResult.data) {
      const name = escapeHtml(latestProfileResult.data.full_name || "Customer");
      const phone = escapeHtml(latestProfileResult.data.phone || "—");
      latestCustomerText = `<b>${name}</b> · ${phone}`;
    }

    const ordersRows = ordersResult.data ?? [];
    totalOrdersToday = ordersRows.length;

    // Only derive statuses from the database when that individual value was
    // not supplied by the calling system.
    const statusGroups = {
      delivered: ["delivered", "complete", "completed", "success"],
      partial: ["partial", "partial_delivery", "partially_delivered"],
      noResponse: ["no_response", "customer_no_response", "not_responding"],
      userProblem: ["user_problem", "customer_problem", "issue"],
      cancelled: ["cancelled", "canceled"],
    };
    const countStatus = (statuses: string[]) =>
      ordersRows.filter((order) =>
        statusIs(normalizeStatus(order.order_status), statuses)
      ).length;

    if (bodyInput?.delivered === undefined) delivered = countStatus(statusGroups.delivered);
    if (bodyInput?.partial === undefined) partial = countStatus(statusGroups.partial);
    if (bodyInput?.noResponse === undefined) noResponse = countStatus(statusGroups.noResponse);
    if (bodyInput?.userProblem === undefined) userProblem = countStatus(statusGroups.userProblem);
    if (bodyInput?.cancelled === undefined) cancelled = countStatus(statusGroups.cancelled);

    const reviews = reviewsResult.data ?? [];
    if (reviews.length > 0) {
      const ratings = reviews
        .map((review) => Number(review.rating))
        .filter((rating) => Number.isFinite(rating) && rating >= 1 && rating <= 5);
      totalRatingsCount = ratings.length;
      if (ratings.length > 0) {
        averageRating =
          Math.round((ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length) * 10) / 10;
      }
      ratingsFromDatabase = true;
    } else {
      ratingsFromDatabase = true;
    }
  }

  const totalHandled = delivered + partial + noResponse + userProblem + cancelled;
  const parcelRatingList = Array.from(parcelRatingMap.values());
  const parcelRatingsCount = parcelRatingList.reduce((sum, item) => sum + item.count, 0);

  // If the database supplied today's review count, show it as the main rating
  // total. Otherwise use the parcel-rating payload supplied by the caller.
  if (!ratingsFromDatabase) totalRatingsCount = parcelRatingsCount;

  const parcelLines = parcelRatingList.length
    ? parcelRatingList.map((parcel) => {
        const id = escapeHtml(parcel.parcelId);
        if (parcel.count > 0) {
          const avg = (parcel.totalStars / parcel.count).toFixed(1);
          return `  • <code>${id}</code> — <b>${parcel.count}</b> টি · গড় ${avg} ⭐`;
        }
        return `  • <code>${id}</code> — এখনো কোনো রেটিং নেই`;
      })
    : ["  • আজকের জন্য আলাদা Parcel ID rating data পাওয়া যায়নি"];

  const averageRatingText =
    averageRating === null ? "N/A" : `${averageRating.toFixed(1)} / 5 ⭐`;
  const message = [
    `📌 <b>IBRO HUB</b>`,
    `<b>CUSTOMER &amp; BUSINESS DAILY REPORT</b>`,
    `📅 ${escapeHtml(dateStr)}  |  🕙 ${escapeHtml(timeStr)} (BDT)`,
    `━━━━━━━━━━━━━━━━━━━━`,
    ``,
    `👤 <b>CUSTOMER OVERVIEW</b>`,
    `• আজ নতুন কাস্টমার: <b>${newProfileCount}</b> জন`,
    `• মোট কাস্টমার: <b>${totalCustomerCount}</b> জন`,
    `• সর্বশেষ যুক্ত: ${latestCustomerText}`,
    ``,
    `📦 <b>HUB DAILY PARCEL SUMMARY</b>`,
    `• 🟢 Today Delivered: <b>${delivered}</b> টি`,
    `• 🟡 Partial Delivery: <b>${partial}</b> টি`,
    `• 📵 Customer No-Response: <b>${noResponse}</b> টি`,
    `• ⚠️ User Problem: <b>${userProblem}</b> টি`,
    `• 🔴 Cancelled: <b>${cancelled}</b> টি`,
    `• 📊 Total Orders Today: <b>${totalOrdersToday}</b> টি`,
    `• <b>মোট হ্যান্ডেলড পার্সেল: ${totalHandled} টি</b>`,
    ``,
    `⭐ <b>CUSTOMER RATING &amp; REVIEW</b>`,
    `• আজ মোট রেটিং: <b>${totalRatingsCount}</b> টি`,
    `• Average Rating: <b>${averageRatingText}</b>`,
    ``,
    `🏷️ <b>PARCEL ID &amp; RATING DETAILS</b>`,
    ...parcelLines,
    `• Payload অনুযায়ী Parcel Rating: <b>${parcelRatingsCount}</b> টি`,
    ``,
    `━━━━━━━━━━━━━━━━━━━━`,
    `✅ <b>Automated Daily Report</b>`,
    `🕙 প্রতিদিন রাত ১০:০০ PM (BDT)`,
    `<i>IBRO HUB AUTOMATION SYSTEM</i>`,
  ].join("\n");

  return {
    message,
    stats: {
      newProfileCount,
      totalCustomerCount,
      totalOrdersToday,
      delivered,
      partial,
      noResponse,
      userProblem,
      cancelled,
      totalHandled,
      totalRatingsCount,
      averageRating,
      parcelRatingsCount,
      parcelCount: parcelRatingList.length,
    },
  };
}

async function sendToTelegram(message: string) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    throw new Error(
      "TELEGRAM_BOT_TOKEN অথবা TELEGRAM_CHAT_ID environment variable সেট করা নেই।"
    );
  }

  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(15000),
  });

  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    throw new Error(result?.description || `Telegram API error (${response.status})`);
  }
  return result;
}

function isAuthorizedCron(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET;
  // Require a secret in production; do not leave the scheduled endpoint public.
  if (!cronSecret) return process.env.NODE_ENV !== "production";
  const authHeader = req.headers.get("authorization");
  const queryKey = req.nextUrl.searchParams.get("key");
  return authHeader === `Bearer ${cronSecret}` || queryKey === cronSecret;
}

export async function GET(req: NextRequest) {
  try {
    if (!isAuthorizedCron(req)) {
      return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    const { message, stats } = await buildReportMessage();
    const telegramResult = await sendToTelegram(message);

    return NextResponse.json({
      ok: true,
      sent: true,
      schedule: "Daily 10:00 PM BDT (16:00 UTC)",
      stats,
      telegramMessageId: telegramResult.result?.message_id ?? null,
    });
  } catch (error: unknown) {
    return NextResponse.json(
      {
        ok: false,
        error: error instanceof Error ? error.message : "Failed to send report",
      },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as HubSummaryInput;
    const { message, stats } = await buildReportMessage(body);
    const telegramResult = await sendToTelegram(message);

    return NextResponse.json({
      ok: true,
      sent: true,
      stats,
      telegramMessageId: telegramResult.result?.message_id ?? null,
    });
  } catch (error: unknown) {
    return NextResponse.json(
      {
        ok: false,
        error: error instanceof Error ? error.message : "Failed to send report",
      },
      { status: 500 }
    );
  }
}
