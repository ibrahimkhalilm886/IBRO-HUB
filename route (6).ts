// app/api/meta-ads/sync/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const dynamic = 'force-dynamic';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const supabaseServer =
  supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

const GRAPH = 'https://graph.facebook.com/v20.0';

type Action = { action_type?: string; value?: string };

const pick = (list: unknown, types: string[], fuzzy = ''): number => {
  const rows: Action[] = Array.isArray(list) ? list : [];
  const hit =
    types.map((t) => rows.find((a) => a.action_type === t)).find(Boolean) ||
    (fuzzy ? rows.find((a) => String(a.action_type || '').includes(fuzzy)) : undefined);
  return Number(hit?.value || 0);
};

const PURCHASE = ['purchase', 'omni_purchase'];
const MESSAGES = [
  'onsite_conversion.messaging_conversation_started_7d',
  'onsite_conversion.total_messaging_connection',
];
const LEADS = ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead'];

const metrics = (insight: any) => ({
  spend: Number(insight?.spend || 0),
  orders: pick(insight?.actions, PURCHASE, 'purchase'),
  revenue: pick(insight?.action_values, PURCHASE, 'purchase'),
  messages: pick(insight?.actions, MESSAGES),
  leads: pick(insight?.actions, LEADS),
});

export async function POST(req: NextRequest) {
  try {
    // লগইন করা ব্যবহারকারী ছাড়া চলবে না
    const login = req.headers.get('authorization')?.replace('Bearer ', '') || '';
    const { data: auth } = supabaseServer
      ? await supabaseServer.auth.getUser(login)
      : { data: { user: null } };
    if (!auth.user) {
      return NextResponse.json({ ok: false, error: 'Please log in again' }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const rawAccountId = String(body?.adAccountId || '').trim();
    const accessToken = String(body?.accessToken || '').trim();

    if (!rawAccountId || !accessToken) {
      return NextResponse.json(
        { ok: false, error: 'Ad Account ID (act_...) এবং Marketing API Token দিন।' },
        { status: 400 }
      );
    }

    const account = rawAccountId.startsWith('act_') ? rawAccountId : `act_${rawAccountId}`;
    const headers = { Authorization: `Bearer ${accessToken}` };
    const call = async (path: string) => {
      const res = await fetch(`${GRAPH}/${encodeURIComponent(account)}/${path}`, {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(20000),
      });
      const json = await res.json().catch(() => ({}));
      return { ok: res.ok && !json?.error, json };
    };

    const fields = [
      'id',
      'name',
      'status',
      'effective_status',
      'insights.date_preset(maximum){spend,impressions,clicks,actions,action_values}',
    ].join(',');

    const life = await call(`campaigns?fields=${encodeURIComponent(fields)}&limit=200`);
    if (!life.ok) {
      return NextResponse.json(
        {
          ok: false,
          error:
            life.json?.error?.message ||
            'Meta Ad Account থেকে ডাটা আনা যায়নি। Token বা Account ID যাচাই করুন।',
        },
        { status: 400 }
      );
    }

    // আজকের হিসাব (দৈনিক রিপোর্টের জন্য)
    const todayRes = await call(
      `insights?level=campaign&date_preset=today&limit=200&fields=${encodeURIComponent(
        'campaign_id,spend,actions,action_values'
      )}`
    );
    const todayById: Record<string, ReturnType<typeof metrics>> = {};
    if (todayRes.ok) {
      for (const row of Array.isArray(todayRes.json.data) ? todayRes.json.data : []) {
        todayById[String(row.campaign_id)] = metrics(row);
      }
    }

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });
    const rawCampaigns = Array.isArray(life.json.data) ? life.json.data : [];

    const campaigns = rawCampaigns.map((camp: any) => {
      const total = metrics(camp?.insights?.data?.[0]);
      const day = todayById[String(camp.id)] || metrics({});
      return {
        external_id: String(camp.id),
        platform: 'meta',
        campaign_name: String(camp.name || 'Meta Campaign'),
        status: String(camp.effective_status || camp.status || 'ACTIVE'),
        spend: total.spend,
        orders: total.orders,
        revenue: total.revenue,
        messages: total.messages,
        leads: total.leads,
        today_spend: day.spend,
        today_orders: day.orders,
        today_revenue: day.revenue,
        today_messages: day.messages,
        today_leads: day.leads,
      };
    });

    return NextResponse.json({
      ok: true,
      adAccountId: account,
      today,
      todayAvailable: todayRes.ok,
      campaigns,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : 'Meta Ads Sync error' },
      { status: 500 }
    );
  }
}
