import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const customerName = String(body.customer_name || body.name || "").trim();
    const phone = String(body.phone || body.customer_phone || "").trim();
    const address = String(body.address || body.shipping_address || "").trim();
    const total = Number(body.total ?? body.amount ?? 0);
    const currency = body.currency === "USD" ? "USD" : "BDT";
    const customerId = body.customer_id ? String(body.customer_id).trim() : null;

    const productName = String(body.product_name || body.item || "").trim();
    const size = String(body.size || "").trim();
    const color = String(body.color || "").trim();

    if (!customerName || !phone) {
      return NextResponse.json(
        { error: "customer_name and phone are required" },
        { status: 400 }
      );
    }

    const supabase = createClient(supabaseUrl, supabaseKey);
    const orderNumber =
      String(body.order_number || "").trim() ||
      `WEB-${Math.floor(100000 + Math.random() * 900000)}`;

    const variantParts = [
      productName || null,
      size ? `Size: ${size}` : null,
      color ? `Color: ${color}` : null,
      body.notes ? String(body.notes) : null,
    ].filter(Boolean);

    const summaryNote =
      variantParts.join(" · ") || "Order received from website webhook";

    const { data: orderData, error: orderError } = await supabase
      .from("orders")
      .insert({
        order_number: orderNumber,
        customer_id: customerId,
        customer_name_snapshot: customerName,
        customer_phone_snapshot: phone,
        shipping_address: address || null,
        source: "website",
        status: "new",
        order_status: "Order Placed",
        subtotal: total,
        total,
        currency,
        notes: summaryNote,
      })
      .select()
      .single();

    if (orderError) {
      return NextResponse.json({ error: orderError.message }, { status: 400 });
    }

    await supabase.from("activity_logs").insert({
      action: `New website order ${orderNumber} (${customerName}) — ${summaryNote}`,
      module: "orders",
      record_id: orderData.id,
      details: {
        source: "website",
        customer_id: customerId,
        phone,
        total,
        currency,
        product_name: productName || null,
        size: size || null,
        color: color || null,
      },
    });

    return NextResponse.json({ ok: true, order: orderData });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || "Invalid request payload" },
      { status: 500 }
    );
  }
}
