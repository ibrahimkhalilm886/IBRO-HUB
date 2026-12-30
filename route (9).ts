import { NextRequest, NextResponse } from 'next/server';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function createServerClient(url: string, key: string): SupabaseClient {
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

function getHubSupabase(): SupabaseClient {
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_URL ||
    '';
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    '';

  if (!url || !key) {
    throw new Error('Missing Hub Supabase URL or Key in environment variables');
  }

  return createServerClient(url, key);
}

function getStoreSupabase(): SupabaseClient | null {
  const url =
    process.env.STORE_SUPABASE_URL ||
    process.env.NEXT_PUBLIC_STORE_SUPABASE_URL ||
    '';
  const key =
    process.env.STORE_SUPABASE_SERVICE_ROLE_KEY ||
    process.env.STORE_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_STORE_SUPABASE_ANON_KEY ||
    '';

  if (!url || !key) return null;
  return createServerClient(url, key);
}

function formatZeroPaddedAccountId(index: number): string {
  const safeIndex = Math.max(0, Number(index) || 0);
  return String(safeIndex).padStart(5, '0');
}

function normalizeCustomerRow(raw: any, idx: number) {
  const fullName =
    raw?.full_name ||
    raw?.name ||
    raw?.customer_name ||
    'Customer';
  const phone =
    raw?.phone ||
    raw?.customer_phone ||
    raw?.mobile ||
    '';
  const email =
    raw?.email ||
    raw?.customer_email ||
    '';
  const profileCode =
    raw?.profile_code ||
    raw?.account_id ||
    raw?.customer_code ||
    formatZeroPaddedAccountId(idx);

  return {
    id: String(raw?.id || raw?.profile_id || email || phone || `cust-${idx}`),
    profile_code: String(profileCode),
    full_name: String(fullName),
    email: String(email),
    phone: String(phone),
    avatar_url: raw?.avatar_url || raw?.avatar || raw?.image_url || '',
    default_address: raw?.default_address || raw?.address || '',
    created_at: raw?.created_at || new Date().toISOString(),
  };
}

function normalizeReviewRow(
  raw: any,
  idx: number,
  customerLookup?: Map<string, any>
) {
  const custId = raw?.customer_id ? String(raw.customer_id) : undefined;
  const matchedCust = custId ? customerLookup?.get(custId) : undefined;
  const commentText = raw?.comment ?? raw?.review_text ?? raw?.text ?? '';

  return {
    id: String(raw?.id || raw?.review_id || `rev-${idx}-${Date.now()}`),
    product_id: raw?.product_id ? String(raw.product_id) : undefined,
    product_name:
      raw?.product_name ||
      raw?.product_title ||
      raw?.product_id ||
      'IBRO Product',
    customer_id: custId,
    customer_name:
      raw?.customer_name ||
      raw?.reviewer_name ||
      raw?.full_name ||
      matchedCust?.full_name ||
      'Customer',
    customer_code:
      raw?.customer_code ||
      raw?.account_id ||
      matchedCust?.profile_code ||
      undefined,
    customer_phone:
      raw?.customer_phone ||
      raw?.phone ||
      matchedCust?.phone ||
      undefined,
    customer_avatar:
      raw?.customer_avatar ||
      raw?.avatar_url ||
      matchedCust?.avatar_url ||
      undefined,
    rating: Number(raw?.rating ?? raw?.stars ?? 5),
    comment: commentText,
    review_text: commentText,
    is_verified: Boolean(raw?.is_verified ?? raw?.verified ?? false),
    is_approved: raw?.is_approved !== false && raw?.approved !== false,
    admin_reply: raw?.admin_reply || raw?.reply || undefined,
    created_at: raw?.created_at || new Date().toISOString(),
  };
}

async function safeSelectAll(
  client: SupabaseClient | null,
  table: string,
  orderCol = 'created_at',
  ascending = true
): Promise<{ rows: any[]; error: string | null }> {
  if (!client) return { rows: [], error: null };

  const ordered = await client
    .from(table)
    .select('*')
    .order(orderCol, { ascending });

  if (!ordered.error) {
    return { rows: Array.isArray(ordered.data) ? ordered.data : [], error: null };
  }

  // Fallback without order column in case table has no created_at
  const fallback = await client.from(table).select('*');
  if (!fallback.error) {
    return { rows: Array.isArray(fallback.data) ? fallback.data : [], error: null };
  }

  return { rows: [], error: fallback.error.message || ordered.error.message };
}

async function fetchExternalStoreData() {
  const aggregatedCustomers: any[] = [];
  const aggregatedReviews: any[] = [];
  const storeDb = getStoreSupabase();

  const [sCust, sProdRev, sCustRev] = await Promise.all([
    safeSelectAll(storeDb, 'customer_profiles', 'created_at', true),
    safeSelectAll(storeDb, 'product_reviews', 'created_at', false),
    safeSelectAll(storeDb, 'customer_reviews', 'created_at', false),
  ]);

  aggregatedCustomers.push(...sCust.rows);
  aggregatedReviews.push(...sProdRev.rows, ...sCustRev.rows);

  const storeSyncUrl = process.env.STORE_SYNC_URL;
  let syncUrlError: string | null = null;
  if (storeSyncUrl) {
    try {
      const res = await fetch(storeSyncUrl, { cache: 'no-store' });
      if (res.ok) {
        const payload = await res.json();
        if (Array.isArray(payload?.customers)) {
          aggregatedCustomers.push(...payload.customers);
        }
        if (Array.isArray(payload?.reviews)) {
          aggregatedReviews.push(...payload.reviews);
        }
      } else {
        syncUrlError = `HTTP ${res.status}`;
      }
    } catch (e: any) {
      syncUrlError = e?.message || 'Fetch error';
    }
  }

  return {
    aggregatedCustomers,
    aggregatedReviews,
    debug: {
      storeConfigured: Boolean(storeDb),
      storeCustomersCount: sCust.rows.length,
      storeCustomersError: sCust.error,
      storeProductReviewsCount: sProdRev.rows.length,
      storeProductReviewsError: sProdRev.error,
      storeCustomerReviewsCount: sCustRev.rows.length,
      storeCustomerReviewsError: sCustRev.error,
      storeSyncUrlConfigured: Boolean(storeSyncUrl),
      syncUrlError,
    },
  };
}

export async function GET() {
  try {
    const hubDb = getHubSupabase();

    const [settingsRes, customersRes, reviewsRes, externalData] = await Promise.all([
      hubDb.from('integration_settings').select('*').eq('provider', 'general_store').maybeSingle(),
      safeSelectAll(hubDb, 'customer_profiles', 'created_at', true),
      safeSelectAll(hubDb, 'customer_reviews', 'created_at', false),
      fetchExternalStoreData(),
    ]);

    const cfg = (settingsRes.data?.config || {}) as Record<string, any>;

    const custMap = new Map<string, any>();
    [...customersRes.rows, ...externalData.aggregatedCustomers].forEach((c, idx) => {
      const norm = normalizeCustomerRow(c, idx);
      const dedupeKey = norm.email?.toLowerCase() || norm.phone || norm.id;
      if (!custMap.has(dedupeKey)) {
        custMap.set(dedupeKey, norm);
      }
    });

    const mergedCustomers = Array.from(custMap.values()).map((c, idx) => ({
      ...c,
      profile_code: c.profile_code || formatZeroPaddedAccountId(idx),
    }));

    const customerById = new Map<string, any>();
    for (const c of mergedCustomers) {
      customerById.set(String(c.id), c);
    }

    const revMap = new Map<string, any>();
    [...reviewsRes.rows, ...externalData.aggregatedReviews].forEach((r, idx) => {
      const norm = normalizeReviewRow(r, idx, customerById);
      if (!revMap.has(norm.id)) {
        revMap.set(norm.id, norm);
      }
    });

    const mergedReviews = Array.from(revMap.values());

    let hubCustomerMirrorError: string | null = null;
    if (externalData.aggregatedCustomers.length > 0 && mergedCustomers.length > 0) {
      const { error } = await hubDb
        .from('customer_profiles')
        .upsert(mergedCustomers, { onConflict: 'id' });
      if (error) hubCustomerMirrorError = error.message;
    }

    let hubReviewMirrorError: string | null = null;
    if (externalData.aggregatedReviews.length > 0 && mergedReviews.length > 0) {
      const { error } = await hubDb
        .from('customer_reviews')
        .upsert(mergedReviews, { onConflict: 'id' });
      if (error) hubReviewMirrorError = error.message;
    }

    return NextResponse.json({
      ok: true,
      controls: {
        orders_enabled: cfg.store_orders_enabled !== false,
        reviews_enabled: cfg.store_reviews_enabled !== false,
      },
      customers: mergedCustomers,
      reviews: mergedReviews,
      debug: {
        ...externalData.debug,
        hubCustomersCount: customersRes.rows.length,
        hubCustomersError: customersRes.error,
        hubReviewsCount: reviewsRes.rows.length,
        hubReviewsError: reviewsRes.error,
        hubCustomerMirrorError,
        hubReviewMirrorError,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      {
        ok: false,
        error: err?.message || 'Failed to sync store data',
        controls: { orders_enabled: true, reviews_enabled: true },
        customers: [],
        reviews: [],
      },
      { status: 200 }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const hubDb = getHubSupabase();

    if (body.customer || Array.isArray(body.customers)) {
      const rawList = Array.isArray(body.customers) ? body.customers : [body.customer];
      const normalized = rawList
        .filter(Boolean)
        .map((item: any, idx: number) => normalizeCustomerRow(item, idx));

      if (normalized.length > 0) {
        const { error: custErr } = await hubDb
          .from('customer_profiles')
          .upsert(normalized, { onConflict: 'id' });
        if (custErr) {
          return NextResponse.json({ ok: false, error: custErr.message }, { status: 500 });
        }
      }
    }

    if (body.review || Array.isArray(body.reviews)) {
      const rawRevList = Array.isArray(body.reviews) ? body.reviews : [body.review];
      const normalizedRev = rawRevList
        .filter(Boolean)
        .map((item: any, idx: number) => normalizeReviewRow(item, idx));

      if (normalizedRev.length > 0) {
        const { error: revErr } = await hubDb
          .from('customer_reviews')
          .upsert(normalizedRev, { onConflict: 'id' });
        if (revErr) {
          return NextResponse.json({ ok: false, error: revErr.message }, { status: 500 });
        }
      }
    }

    const hasControlUpdate =
      typeof body.orders_enabled === 'boolean' ||
      typeof body.reviews_enabled === 'boolean';

    let nextConfig: Record<string, any> = {};
    if (hasControlUpdate) {
      const { data: existing } = await hubDb
        .from('integration_settings')
        .select('*')
        .eq('provider', 'general_store')
        .maybeSingle();

      const currentConfig = (existing?.config || {}) as Record<string, any>;
      nextConfig = {
        ...currentConfig,
        ...(typeof body.orders_enabled === 'boolean'
          ? { store_orders_enabled: body.orders_enabled }
          : {}),
        ...(typeof body.reviews_enabled === 'boolean'
          ? { store_reviews_enabled: body.reviews_enabled }
          : {}),
      };

      const { error } = await hubDb.from('integration_settings').upsert(
        {
          provider: 'general_store',
          is_enabled: existing?.is_enabled ?? true,
          config: nextConfig,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'provider' }
      );

      if (error) {
        return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
      }
    }

    return NextResponse.json({
      ok: true,
      controls: {
        orders_enabled: nextConfig.store_orders_enabled !== false,
        reviews_enabled: nextConfig.store_reviews_enabled !== false,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Failed to sync store data' },
      { status: 500 }
    );
  }
}
