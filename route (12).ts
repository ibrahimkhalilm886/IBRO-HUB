import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";

type NotificationEventType =
  | "new_profile"
  | "new_rating"
  | "staff_action"
  | "new_order"
  | "courier_note";

interface NotifyPayload {
  event: NotificationEventType;
  data?: Record<string, any>;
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

function buildEventMessage(
  event: NotificationEventType,
  d: Record<string, any>
): string {
  const timeStr = escapeMd(d.time || formatNowBDT());

  if (event === "courier_note") {
    const riderParts = [
      d.courierName || d.courier || "",
      d.riderName ? `Rider ${d.riderName}` : "",
      d.riderPhone ? `(${d.riderPhone})` : "",
    ]
      .filter(Boolean)
      .join(" · ");

    return [
      `🚚 *COURIER / RIDER NOTE ALERT*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `📦 *Parcel / Order ID:* \`${escapeMd(d.parcelId || d.orderNumber || "—")}\``,
      riderParts ? `🏍️ *Courier / Rider:* ${escapeMd(riderParts)}` : "",
      d.noteType
        ? `🏷️ *Note Type:* ${escapeMd(d.noteType)}`
        : "",
      `📝 *Courier Note:* ${
        d.note
          ? `“${escapeMd(d.note)}”`
          : "_রাইডার বা কুরিয়ার থেকে নতুন নোট এসেছে_"
      }`,
      d.customerName || d.customerPhone
        ? `👤 *Customer:* ${escapeMd(d.customerName || "Customer")} (${escapeMd(d.customerPhone || "—")})`
        : "",
      `🕒 *Time:* ${timeStr} (BDT)`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (event === "new_profile") {
    return [
      `🔔 *NEW CUSTOMER PROFILE ALERT*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `👤 *Name:* ${escapeMd(d.name || "Unnamed Customer")}`,
      `📞 *Phone:* ${escapeMd(d.phone || "—")}`,
      `✉️ *Email:* ${escapeMd(d.email || "—")}`,
      `🆔 *Profile ID:* \`${escapeMd(d.profileId || "—")}\``,
      `🕒 *Time:* ${timeStr} (BDT)`,
    ].join("\n");
  }

  if (event === "new_rating") {
    const stars = Math.max(1, Math.min(5, Number(d.rating || 5)));
    const starIcons = "★".repeat(stars) + "☆".repeat(5 - stars);
    return [
      `⭐ *NEW RATING & REVIEW ALERT*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `📦 *Parcel / Item:* \`${escapeMd(d.parcelId || d.productName || "—")}\``,
      `🌟 *Rating:* *${stars} / 5* (${starIcons})`,
      `💬 *Comment:* ${
        d.comment ? `“${escapeMd(d.comment)}”` : "_No comment added_"
      }`,
      `👤 *By:* ${escapeMd(d.customerName || "Customer")} (${escapeMd(d.customerPhone || "—")})`,
      `🕒 *Time:* ${timeStr} (BDT)`,
    ].join("\n");
  }

  if (event === "staff_action") {
    return [
      `🛠️ *STAFF ACTIVITY / EDIT LOG*`,
      `━━━━━━━━━━━━━━━━━━━━`,
      `🧑‍💼 *Staff:* ${escapeMd(d.staffName || "Staff Member")}`,
      `🆔 *Staff ID:* \`${escapeMd(d.staffId || "STAFF-00")}\``,
      `⚡ *Action:* ${escapeMd(d.actionSummary || "Edited store record")}`,
      d.target ? `🎯 *Target:* \`${escapeMd(d.target)}\`` : "",
      `🕒 *Time:* ${timeStr} (BDT)`,
    ]
      .filter(Boolean)
      .join("\n");
  }

  return [
    `🛍️ *NEW ORDER RECEIVED*`,
    `━━━━━━━━━━━━━━━━━━━━`,
    `🧾 *Order No:* \`${escapeMd(d.orderNumber || "—")}\``,
    `👤 *Customer:* ${escapeMd(d.customerName || "—")} (${escapeMd(d.phone || "—")})`,
    `💰 *Total:* *৳${escapeMd(d.total ?? 0)}* | *Advance:* *৳${escapeMd(d.advance ?? 0)}*`,
    `💳 *Method:* ${escapeMd(d.paymentMethod || "—")} | *TrxID:* \`${escapeMd(d.transactionId || "—")}\``,
    `🕒 *Time:* ${timeStr} (BDT)`,
  ].join("\n");
}

export async function POST(req: NextRequest) {
  try {
    const botToken = (
      process.env.NOTIFY_TELEGRAM_BOT_TOKEN ||
      process.env.TELEGRAM_BOT_TOKEN ||
      ""
    ).trim();

    const chatId = (
      process.env.NOTIFY_TELEGRAM_CHAT_ID ||
      process.env.TELEGRAM_CHAT_ID ||
      ""
    ).trim();

    if (!botToken || !chatId) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "NOTIFY_TELEGRAM_BOT_TOKEN অথবা NOTIFY_TELEGRAM_CHAT_ID সেট করা নেই।",
        },
        { status: 500 }
      );
    }

    const body = (await req.json().catch(() => null)) as NotifyPayload | null;
    if (!body?.event) {
      return NextResponse.json(
        { ok: false, error: "event ফিল্ড আবশ্যক।" },
        { status: 400 }
      );
    }

    const text = buildEventMessage(body.event, body.data || {});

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
    if (!tgRes.ok || !tgData.ok) {
      return NextResponse.json(
        { ok: false, error: tgData.description || "Telegram send failed" },
        { status: 502 }
      );
    }

    return NextResponse.json({
      ok: true,
      event: body.event,
      messageId: tgData.result?.message_id,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Notification error",
      },
      { status: 500 }
    );
  }
}
