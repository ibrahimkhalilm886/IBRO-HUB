import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { syncOrderStatusToFashionHouse } from "@/lib/sync-fashion-house";

function getSupabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function mapSteadfastStatus(rawStatus: string): string {
  const s = String(rawStatus || "").trim().toLowerCase();

  if (s === "delivered" || s === "delivered_approval_pending") return "delivered";
  if (s === "partial_delivered" || s === "partial_delivered_approval_pending") return "partial";
  if (s === "cancelled" || s === "cancelled_approval_pending") return "cancelled";
  if (s === "hold") return "hold";
  if (s === "in_review" || s === "pending") return "in_review";
  if (s === "unknown" || s === "unknown_approval_pending") return "failed_delivery";
  if (s.includes("return")) return "returned";

  return "in_transit";
}

function toFashionHouseStatus(mappedStatus: string, rawStatus: string): string {
  const rawLower = String(rawStatus || "").trim().toLowerCase();
  if (mappedStatus === "delivered") return "Delivered";
  if (mappedStatus === "partial") return "Partial Delivered";
  if (mappedStatus === "cancelled") return "Cancelled";
  if (mappedStatus === "returned") return "Returned";
  if (rawLower.includes("out_for_delivery") || rawLower.includes("out for delivery")) {
    return "Out for Delivery";
  }
  if (mappedStatus === "in_transit") return "In Courier";
  return "Processing";
}

export async function POST(req: NextRequest) {
  const token = process.env.STEADFAST_WEBHOOK_TOKEN;
  if (!token || req.headers.get("authorization") !== `Bearer ${token}`) {
    return NextResponse.json({ status: "error", message: "Unauthorized" }, { status: 401 });
  }

  try {
    const payload = await req.json().catch(() => ({}));

    const invoiceId = String(
      payload?.invoice ?? payload?.order_number ?? payload?.merchant_order_id ?? ""
    ).trim();
    const consignmentId = String(
      payload?.consignment_id ?? payload?.consignmentId ?? ""
    ).trim();
    const trackingCode = String(
      payload?.tracking_code ?? payload?.tracking_id ?? ""
    ).trim();
    const rawStatus = String(
      payload?.status ?? payload?.delivery_status ?? ""
    ).trim();

    const rawDeliveryCharge = payload?.delivery_charge;
    const rawCodAmount = payload?.cod_amount ?? payload?.collected_amount;

    const deliveryCharge =
      rawDeliveryCharge !== undefined && rawDeliveryCharge !== null && rawDeliveryCharge !== ""
        ? Number(rawDeliveryCharge)
        : null;
    const codAmount =
      rawCodAmount !== undefined && rawCodAmount !== null && rawCodAmount !== ""
        ? Number(rawCodAmount)
        : null;

    const note = String(
      payload?.tracking_message ??
        payload?.message ??
        payload?.note ??
        payload?.rider_note ??
        payload?.reason ??
        ""
    ).trim();

    if (!invoiceId && !consignmentId && !trackingCode && !rawStatus) {
      return NextResponse.json(
        { status: "error", message: "Empty webhook payload" },
        { status: 400 }
      );
    }

    const mappedOrderStatus = mapSteadfastStatus(rawStatus);
    const supabase = getSupabaseAdmin();

    let targetOrder: any = null;

    if (supabase) {
      if (invoiceId) {
        const { data: orderByInv } = await supabase
          .from("orders")
          .select("id, order_number, status")
          .eq("order_number", invoiceId)
          .maybeSingle();
        targetOrder = orderByInv;
      }

      if (!targetOrder && (trackingCode || consignmentId)) {
        const searchCode = trackingCode || consignmentId;
        const { data: shipmentRow } = await supabase
          .from("courier_shipments")
          .select("order_id")
          .or(
            `tracking_id.eq.${searchCode.replace(/[^\w-]/g, "")},consignment_id.eq.${searchCode.replace(/[^\w-]/g, "")}`
          )
          .maybeSingle();

        if (shipmentRow?.order_id) {
          const { data: orderBySh } = await supabase
            .from("orders")
            .select("id, order_number, status")
            .eq("id", shipmentRow.order_id)
            .maybeSingle();
          targetOrder = orderBySh;
        }
      }

      if (targetOrder?.id) {
        const allowedFrom: Record<string, string[]> = {
          delivered: ["in_transit", "in_review", "hold"],
          partial: ["in_transit", "in_review", "hold"],
          cancelled: ["in_transit", "in_review", "hold"],
          failed_delivery: ["in_transit", "in_review", "hold"],
          returned: ["in_transit", "in_review", "hold", "cancelled", "partial"],
        };
        if (rawStatus && allowedFrom[mappedOrderStatus]) {
          const { error } = await supabase
            .from("orders")
            .update({ status: mappedOrderStatus })
            .eq("id", targetOrder.id)
            .in("status", allowedFrom[mappedOrderStatus]);
          if (error) throw error;
        }

        const shipmentUpdate: Record<string, any> = {
          updated_at: new Date().toISOString(),
        };
        if (rawStatus) shipmentUpdate.courier_status = rawStatus.toLowerCase();
        if (note) shipmentUpdate.current_location = note;
        if (trackingCode) shipmentUpdate.tracking_id = trackingCode;
        if (consignmentId) shipmentUpdate.consignment_id = consignmentId;
        if (codAmount !== null && !Number.isNaN(codAmount)) {
          shipmentUpdate.cod_amount = codAmount;
        }

        if (note) {
          const { error: noteError } = await supabase.from("courier_notes").upsert(
            {
              order_id: targetOrder.id,
              consignment_id: consignmentId || null,
              message: note,
              dedupe_key: `${targetOrder.id}|${payload.updated_at || ""}|${note}`,
            },
            { onConflict: "dedupe_key", ignoreDuplicates: true }
          );
          if (noteError) console.error("courier_notes:", noteError.message);
        }

        const { error: shipError } = await supabase
          .from("courier_shipments")
          .update(shipmentUpdate)
          .eq("order_id", targetOrder.id);
        if (shipError) throw shipError;

        if (deliveryCharge !== null && !Number.isNaN(deliveryCharge)) {
          await supabase
            .from("courier_shipments")
            .update({ courier_charge: deliveryCharge })
            .eq("order_id", targetOrder.id);
        }

        const fhStatus = toFashionHouseStatus(mappedOrderStatus, rawStatus);
        await syncOrderStatusToFashionHouse({
          order_number: targetOrder.order_number,
          tracking_code: trackingCode || consignmentId || null,
          courier_name: "Steadfast",
          hub_status: fhStatus,
          order_status: fhStatus,
          payment_status: mappedOrderStatus === "delivered" ? "Paid" : undefined,
        });
      }

      await supabase.from("activity_logs").insert({
        action: targetOrder?.id
          ? `Steadfast Webhook: ${targetOrder.order_number} → ${mappedOrderStatus.toUpperCase()}`
          : `Steadfast Webhook Received (${rawStatus || "event"})`,
        module: "courier",
        record_id: targetOrder?.id ?? null,
        details: {
          invoice: invoiceId,
          consignment_id: consignmentId,
          tracking_code: trackingCode,
          raw_status: rawStatus,
          note,
          order_matched: Boolean(targetOrder?.id),
        },
      });
    }

    return NextResponse.json(
      {
        status: "success",
        message: "Webhook received successfully",
        order_matched: Boolean(targetOrder?.id),
      },
      { status: 200 }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        status: "error",
        message: err?.message || "Webhook processing error",
      },
      { status: 500 }
    );
  }
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    service: "IBRO Steadfast Webhook Endpoint Active",
  });
}
