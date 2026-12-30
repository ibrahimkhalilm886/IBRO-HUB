import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { syncOrderStatusToFashionHouse } from "@/lib/sync-fashion-house";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
);

function computeParcelCod(order: any, explicitCod?: unknown): number {
  if (typeof explicitCod === "number" && !Number.isNaN(explicitCod)) {
    return Math.max(0, explicitCod);
  }
  if (typeof explicitCod === "string" && explicitCod.trim() !== "" && !Number.isNaN(Number(explicitCod))) {
    return Math.max(0, Number(explicitCod));
  }
  const totalVal = Number(order?.total ?? order?.subtotal ?? 0);
  const advanceVal = Number(order?.advance_paid ?? 0);
  return Math.max(0, totalVal - advanceVal);
}

export async function POST(req: NextRequest) {
  try {
    const { orderId, provider, codAmount, trackingId, followupNote } = await req.json();

    if (!orderId) {
      return NextResponse.json({ error: "Order ID is required" }, { status: 400 });
    }

    const { data: order, error: orderErr } = await supabase
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .single();

    if (orderErr || !order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    const parcelCod = computeParcelCod(order, codAmount);
    let finalTrackingId = String(trackingId || "").trim();
    const courierProvider = String(provider || "steadfast");

    if (
      courierProvider === "steadfast" &&
      process.env.STEADFAST_API_KEY &&
      process.env.STEADFAST_SECRET_KEY
    ) {
      const sfRes = await fetch("https://portal.packzy.com/api/v1/create_order", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Api-Key": process.env.STEADFAST_API_KEY,
          "Secret-Key": process.env.STEADFAST_SECRET_KEY,
        },
        body: JSON.stringify({
          invoice: order.order_number,
          recipient_name: order.customer_name_snapshot || "Customer",
          recipient_phone: order.customer_phone_snapshot || "",
          recipient_address:
            [order.city, order.shipping_address].filter(Boolean).join(", ") || "Dhaka",
          cod_amount: parcelCod,
          note: followupNote || order.followup_note || "",
        }),
      });

      const sfData = await sfRes.json();
      if (!sfRes.ok || sfData?.status !== 200) {
        return NextResponse.json(
          { error: sfData?.message || "Steadfast submission failed" },
          { status: 400 }
        );
      }

      finalTrackingId =
        sfData?.consignment?.tracking_code ||
        String(sfData?.consignment?.consignment_id || finalTrackingId || `SF-${Date.now()}`);
    } else if (!finalTrackingId) {
      finalTrackingId = `${courierProvider.toUpperCase()}-${Date.now().toString().slice(-6)}`;
    }

    const { data: shipment, error: shipErr } = await supabase
      .from("courier_shipments")
      .upsert(
        {
          order_id: orderId,
          provider: courierProvider,
          tracking_id: finalTrackingId,
          courier_status: "in_courier",
          cod_amount: parcelCod,
          submitted_at: new Date().toISOString(),
        },
        { onConflict: "order_id" }
      )
      .select()
      .single();

    if (shipErr) {
      return NextResponse.json({ error: shipErr.message }, { status: 500 });
    }

    const orderPatch: Record<string, any> = { status: "in_transit" };
    if (typeof followupNote === "string" && followupNote.trim()) {
      orderPatch.followup_note = followupNote.trim();
    }
    await supabase.from("orders").update(orderPatch).eq("id", orderId);

    if (order.order_number) {
      await syncOrderStatusToFashionHouse({
        order_number: order.order_number,
        tracking_code: finalTrackingId,
        courier_name: courierProvider,
        hub_status: "In Courier",
        order_status: "In Courier",
      });
    }

    return NextResponse.json({
      success: true,
      shipment,
      trackingId: finalTrackingId,
      codAmount: parcelCod,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || "Server error" }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    let shipmentId = searchParams.get("shipmentId");
    let orderId = searchParams.get("orderId");
    let revertOrderStatus = searchParams.get("revertOrderStatus") !== "false";

    if (!shipmentId && !orderId) {
      try {
        const body = await req.json();
        shipmentId = body?.shipmentId ? String(body.shipmentId) : null;
        orderId = body?.orderId ? String(body.orderId) : null;
        if (typeof body?.revertOrderStatus === "boolean") {
          revertOrderStatus = body.revertOrderStatus;
        }
      } catch {
        // empty body ignored
      }
    }

    if (!shipmentId && !orderId) {
      return NextResponse.json(
        { error: "shipmentId or orderId is required" },
        { status: 400 }
      );
    }

    let targetOrderId = orderId;

    if (shipmentId) {
      const { data: existingShip } = await supabase
        .from("courier_shipments")
        .select("id, order_id")
        .eq("id", shipmentId)
        .maybeSingle();

      if (existingShip?.order_id) {
        targetOrderId = targetOrderId || String(existingShip.order_id);
      }

      const { error: delShipErr } = await supabase
        .from("courier_shipments")
        .delete()
        .eq("id", shipmentId);

      if (delShipErr) {
        return NextResponse.json({ error: delShipErr.message }, { status: 500 });
      }
    }

    if (targetOrderId) {
      if (!shipmentId) {
        const { error: delByOrderErr } = await supabase
          .from("courier_shipments")
          .delete()
          .eq("order_id", targetOrderId);

        if (delByOrderErr) {
          return NextResponse.json({ error: delByOrderErr.message }, { status: 500 });
        }
      }

      if (revertOrderStatus) {
        await supabase
          .from("orders")
          .update({ status: "confirmed" })
          .eq("id", targetOrderId);

        const { data: orderRow } = await supabase
          .from("orders")
          .select("order_number")
          .eq("id", targetOrderId)
          .maybeSingle();

        if (orderRow?.order_number) {
          await syncOrderStatusToFashionHouse({
            order_number: orderRow.order_number,
            tracking_code: null,
            hub_status: "Processing",
            order_status: "Processing",
          });
        }
      }
    }

    return NextResponse.json({
      success: true,
      deletedShipmentId: shipmentId || null,
      orderId: targetOrderId || null,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || "Delete failed" }, { status: 500 });
  }
}
