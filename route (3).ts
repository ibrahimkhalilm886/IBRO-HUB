import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const dynamic = "force-dynamic";

function getSupabaseClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function escapeMd(value: unknown): string {
  return String(value ?? "").replace(/([_*`\[])/g, "\\$1");
}

function formatNowBDT(): string {
  return new Date().toLocaleTimeString("en-US", {
    timeZone: "Asia/Dhaka",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

async function sendCourierTelegramAlert(payload: {
  parcelId: string;
  courierName?: string;
  riderName?: string;
  riderPhone?: string;
  noteType?: string;
  note: string;
  customerName?: string;
  customerPhone?: string;
}) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) {
    return { sent: false, reason: "Missing Telegram env vars" };
  }

  const riderParts = [
    payload.courierName || "",
    payload.riderName ? `Rider ${payload.riderName}` : "",
    payload.riderPhone ? `(${payload.riderPhone})` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const text = [
    `🚚 *COURIER / RIDER NOTE ALERT*`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `📦 *Parcel / Order ID:* \`${escapeMd(payload.parcelId)}\``,
    riderParts ? `🏍️ *Courier / Rider:* ${escapeMd(riderParts)}` : "",
    payload.noteType ? `🏷️ *Note Type:* ${escapeMd(payload.noteType)}` : "",
    `📝 *Courier Note:* “${escapeMd(payload.note)}”`,
    payload.customerName || payload.customerPhone
      ? `👤 *Customer:* ${escapeMd(payload.customerName || "Customer")} (${escapeMd(payload.customerPhone || "—")})`
      : "",
    `🕒 *Time:* ${escapeMd(formatNowBDT())} (BDT)`,
  ]
    .filter(Boolean)
    .join("\n");

  const tgRes = await fetch(
    `https://api.telegram.org/bot${botToken}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "Markdown",
        disable_web_page_preview: true,
      }),
    }
  );

  const tgData = await tgRes.json();
  return {
    sent: Boolean(tgRes.ok && tgData.ok),
    messageId: tgData.result?.message_id,
    error: !tgRes.ok || !tgData.ok ? tgData.description : undefined,
  };
}

export async function GET() {
  try {
    const supabase = getSupabaseClient();
    if (!supabase) {
      return NextResponse.json(
        { ok: false, error: "Supabase configuration missing" },
        { status: 500 }
      );
    }

    const { data, error } = await supabase
      .from("courier_notes")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(30);

    if (error) {
      return NextResponse.json(
        { ok: false, error: error.message },
        { status: 500 }
      );
    }

    return NextResponse.json({ ok: true, notes: data || [] });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to fetch notes",
      },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const parcelId = String(body?.parcelId || body?.parcel_id || "").trim();
    const note = String(body?.note || "").trim();

    if (!parcelId || !note) {
      return NextResponse.json(
        { ok: false, error: "Parcel ID এবং Rider/Courier Note আবশ্যক।" },
        { status: 400 }
      );
    }

    const courierName = String(body?.courierName || body?.courier_name || "").trim();
    const riderName = String(body?.riderName || body?.rider_name || "").trim();
    const riderPhone = String(body?.riderPhone || body?.rider_phone || "").trim();
    const noteType = String(
      body?.noteType || body?.note_type || "Customer Not Receiving"
    ).trim();
    const customerName = String(
      body?.customerName || body?.customer_name || ""
    ).trim();
    const customerPhone = String(
      body?.customerPhone || body?.customer_phone || ""
    ).trim();
    const createdBy = String(body?.createdBy || body?.created_by || "").trim();

    let savedRecord: Record<string, unknown> | null = null;
    const supabase = getSupabaseClient();

    if (supabase) {
      const { data, error } = await supabase
        .from("courier_notes")
        .insert({
          parcel_id: parcelId,
          courier_name: courierName || null,
          rider_name: riderName || null,
          rider_phone: riderPhone || null,
          note_type: noteType,
          note,
          customer_name: customerName || null,
          customer_phone: customerPhone || null,
          created_by: createdBy || null,
        })
        .select("*")
        .single();

      if (error) {
        return NextResponse.json(
          { ok: false, error: error.message },
          { status: 500 }
        );
      }
      savedRecord = data;
    }

    const telegram = await sendCourierTelegramAlert({
      parcelId,
      courierName,
      riderName,
      riderPhone,
      noteType,
      note,
      customerName,
      customerPhone,
    });

    return NextResponse.json({
      ok: true,
      note: savedRecord,
      telegram,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to save note",
      },
      { status: 500 }
    );
  }
}
