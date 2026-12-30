import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createCustomerNotification } from "@/lib/customer-notifications";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

const supabaseServer =
  supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

function cleanPhone(raw: unknown): string {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.startsWith("880") && digits.length === 13) return digits.slice(2);
  if (digits.length === 10 && digits.startsWith("1")) return `0${digits}`;
  return digits;
}

export async function POST(req: Request) {
  try {
    const token = req.headers.get("authorization")?.replace("Bearer ", "") || "";
    const { data: auth } = supabaseServer
      ? await supabaseServer.auth.getUser(token)
      : { data: { user: null } };
    if (!auth.user) {
      return NextResponse.json({ error: "Please log in again" }, { status: 401 });
    }

    const body = await req.json();
    const { order, provider, codAmount, note } = body ?? {};

    if (!order || !provider) {
      return NextResponse.json(
        { error: "Order data and courier provider are required" },
        { status: 400 }
      );
    }

    const phone = cleanPhone(order.phone);
    if (!phone || phone.length < 10) {
      return NextResponse.json(
        { error: "Valid recipient phone number is required" },
        { status: 400 }
      );
    }

    const fullAddress = [order.address, order.area_thana_district]
      .map((item) => String(item ?? "").trim())
      .filter(Boolean)
      .join(", ");

    const parcelNote =
      String(note || order.item_description || "").trim() || "Apparel / Fashion parcel";
    const parsedCod = Math.max(
      0,
      Number(codAmount ?? order.cod_amount ?? order.total_amount ?? 0)
    );

    let trackingId = "";
    let consignmentId: string | number = "";

    if (provider === "Steadfast") {
      if (!process.env.STEADFAST_API_KEY || !process.env.STEADFAST_SECRET_KEY) {
        return NextResponse.json(
          { error: "Steadfast API credentials are missing" },
          { status: 500 }
        );
      }

      const response = await fetch("https://portal.packzy.com/api/v1/create_order", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Api-Key": process.env.STEADFAST_API_KEY,
          "Secret-Key": process.env.STEADFAST_SECRET_KEY,
        },
        body: JSON.stringify({
          invoice: String(order.invoice_id),
          recipient_name: String(order.customer_name || "Customer"),
          recipient_phone: phone,
          recipient_address: fullAddress,
          cod_amount: parsedCod,
          note: parcelNote,
        }),
        signal: AbortSignal.timeout(20000),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok || data.status !== 200) {
        return NextResponse.json(
          { error: data?.message || "Steadfast submission failed" },
          { status: 400 }
        );
      }

      consignmentId = data.consignment?.consignment_id ?? "";
      trackingId = String(data.consignment?.tracking_code || consignmentId || "");
    } else if (provider === "Pathao") {
      const baseUrl = process.env.PATHAO_BASE_URL || "https://api-hermes.pathao.com";
      const clientId = process.env.PATHAO_CLIENT_ID;
      const clientSecret = process.env.PATHAO_CLIENT_SECRET;
      const username = process.env.PATHAO_USERNAME;
      const password = process.env.PATHAO_PASSWORD;
      const storeId = Number(process.env.PATHAO_STORE_ID || 0);

      if (!clientId || !clientSecret || !username || !password || !storeId) {
        return NextResponse.json(
          { error: "Pathao API credentials or store ID are missing" },
          { status: 500 }
        );
      }

      const tokenRes = await fetch(`${baseUrl}/aladdin/api/v1/issue-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "password",
          username,
          password,
        }),
      });

      const tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData?.access_token) {
        return NextResponse.json(
          { error: tokenData?.message || "Pathao token request failed" },
          { status: 400 }
        );
      }

      const orderRes = await fetch(`${baseUrl}/aladdin/api/v1/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${tokenData.access_token}`,
        },
        body: JSON.stringify({
          store_id: storeId,
          merchant_order_id: String(order.invoice_id),
          recipient_name: String(order.customer_name || "Customer"),
          recipient_phone: phone,
          recipient_address: fullAddress,
          delivery_type: 48,
          item_type: 2,
          special_instruction: parcelNote,
          item_quantity: Math.max(1, Number(order.total_qty || order.quantity || 1)),
          item_weight: Number(order.weight || 0.5),
          amount_to_collect: parsedCod,
          item_description: parcelNote,
        }),
      });

      const orderData = await orderRes.json().catch(() => ({}));
      if (!orderRes.ok || !orderData?.data?.consignment_id) {
        return NextResponse.json(
          { error: orderData?.message || "Pathao order submission failed" },
          { status: 400 }
        );
      }

      consignmentId = orderData.data.consignment_id;
      trackingId = String(orderData.data.consignment_id);
    } else {
      return NextResponse.json(
        { error: "Only Steadfast and Pathao are enabled" },
        { status: 400 }
      );
    }

    if (supabaseServer) {
      const updatePayload: Record<string, unknown> = {
        tracking_code: trackingId,
        consignment_id: consignmentId ? String(consignmentId) : null,
        courier_provider: provider,
        courier_status: "Courier Assigned",
        status: "Courier Assigned",
        order_status: "Courier Assigned",
      };

      let updatedRow: any = null;
      if (order.id) {
        const res = await supabaseServer
          .from("orders")
          .update(updatePayload)
          .eq("id", order.id)
          .select("id, order_number, customer_id")
          .maybeSingle();
        updatedRow = res.data;
      } else if (order.order_number || order.invoice_id) {
        const lookupKey = String(order.order_number || order.invoice_id);
        const res = await supabaseServer
          .from("orders")
          .update(updatePayload)
          .eq("order_number", lookupKey)
          .select("id, order_number, customer_id")
          .maybeSingle();
        updatedRow = res.data;
      }

      const targetCustomerId = updatedRow?.customer_id || order.customer_id;
      const targetOrderNumber =
        updatedRow?.order_number || order.order_number || order.invoice_id;

      if (targetCustomerId) {
        await createCustomerNotification({
          supabase: supabaseServer,
          customerId: targetCustomerId,
          orderId: updatedRow?.id || order.id || null,
          orderNumber: targetOrderNumber ? String(targetOrderNumber) : null,
          title: "কুরিয়ার ট্র্যাকিং যুক্ত হয়েছে",
          message: `আপনার পার্সেল ${provider}-এ বুক করা হয়েছে। Tracking ID: ${trackingId}`,
        });
      }
    }

    return NextResponse.json({
      success: true,
      provider,
      trackingId,
      consignmentId,
      step: "Submitted to Courier",
    });
  } catch (err) {
    console.error("Courier submit error:", err);
    return NextResponse.json(
      { error: "Server error during courier submission" },
      { status: 500 }
    );
  }
}
