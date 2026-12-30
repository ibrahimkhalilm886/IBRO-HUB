import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { supabase as publicSupabase } from '@/lib/supabase';
import { updateOrderCodAndCategorize } from '@/lib/cod-updater';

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

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await req.json();
    const newCodAmount = Number(body?.cod_amount);
    const note = typeof body?.note === 'string' ? body.note : undefined;

    if (!id || Number.isNaN(newCodAmount) || newCodAmount < 0) {
      return NextResponse.json(
        { error: 'Valid order ID and non-negative cod_amount are required' },
        { status: 400 }
      );
    }

    const db = getServerSupabase();
    const result = await updateOrderCodAndCategorize({
      supabase: db,
      orderId: id,
      newCodAmount,
      source: 'website',
      note,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Server error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
