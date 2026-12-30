import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { supabase as publicSupabase } from "@/lib/supabase";
import { updateOrderCodAndCategorize } from "@/lib/cod-updater";
import { createCustomerNotification } from "@/lib/customer-notifications";

function getServerSupabase() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (url && serviceKey) {
    return createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  return publicSupabase;
}

function mapCourierStatus(rawStatus: unknown): string | null {
  const val = String(rawStatus ?? "").toLowerCase().trim();
  if (!val) return null;
  if (val.includes("cancel")) return "Cancelled";
  if (val.includes("return") || val.includes("partial")) return "Returned";
  if (val.includes("deliver") && !val.includes("out")) return "Delivered";
  if (val.includes("out_for_delivery") || val.includes("out for delivery")) {
    return "Out for Delivery";
  }
  if (val.includes("transit") || val.includes("shipped") || val.includes("pickup")) {
    return "In Transit";
  }
  return String(rawStatus).trim();
}

export async function POST(req: NextRequest) {
  try {
    const secret = req.headers.get("x-webhook-secret");
    if (process.env.COURIER_WEBHOOK_SECRET && secret !== process.env.COURIER_WEBHOOK_SECRET) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const payload = await req.json();

    const trackingCode: string | undefined =
      payload?.tracking_code || payload?.tracking_number || payload?.invoice;
    const consignmentId: string | undefined = payload?.consignment_id
      ? String(payload.consignment_id)
      : undefined;
    const rawCod =
      payload?.cod_amount ??
      payload?.new_cod ??
      payload?.amount ??
      payload?.collectable_amount;
    const hasValidCod =
      rawCod !== undefined &&
      rawCod !== null &&
      rawCod !== "" &&
      !Number.isNaN(Number(rawCod)) &&
      Number(rawCod) >= 0;
    const newCodAmount = hasValidCod ? Number(rawCod) : undefined;
    const mappedStatus = mapCourierStatus(
      payload?.status ?? payload?.delivery_status ?? payload?.courier_status
    );

    if ((!trackingCode && !consignmentId) || (!hasValidCod && !mappedStatus)) {
      return NextResponse.json(
        { error: "tracking_code or consignment_id and valid COD or status are required" },
        { status: 400 }
      );
    }

    const db = getServerSupabase();
    let query = db.from("orders").select("id, order_number, customer_id");

    if (consignmentId) {
      query = query.eq("consignment_id", consignmentId);
    } else if (trackingCode) {
      query = query.eq("tracking_code", trackingCode);
    }

    const { data: order, error: findError } = await query.single();

    if (findError || !order) {
      return NextResponse.json(
        { error: "Matching parcel not found in orders" },
        { status: 404 }
      );
    }

    let codResult: unknown = null;
    if (hasValidCod && typeof newCodAmount === "number") {
      codResult = await updateOrderCodAndCategorize({
        supabase: db,
        orderId: order.id,
        newCodAmount,
        source: "courier",
        note:
          typeof payload?.note === "string"
            ? payload.note
            : `Courier COD update (${payload?.courier_name || "courier"})`,
      });
    }

    if (mappedStatus) {
      await db
        .from("orders")
        .update({
          status: mappedStatus,
          order_status: mappedStatus,
          courier_status: mappedStatus,
        })
        .eq("id", order.id);

      if (order.customer_id) {
        await createCustomerNotification({
          supabase: db,
          customerId: order.customer_id,
          orderId: order.id,
          orderNumber: order.order_number || trackingCode || null,
          title: `পার্সেল আপডেট: ${mappedStatus}`,
          message: `আপনার অর্ডার #${order.order_number || trackingCode || order.id}-এর সর্বশেষ স্ট্যাটাস হলো: ${mappedStatus}।`,
        });
      }
    }

    return NextResponse.json(
      { ok: true, status: mappedStatus, cod: codResult },
      { status: 200 }
    );
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Webhook processing failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
