import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

const supabase = createClient(supabaseUrl, supabaseKey);

export async function POST(req: NextRequest) {
  try {
    const { channel, recipientId, message } = await req.json();

    if (!recipientId || !message?.trim()) {
      return NextResponse.json(
        { error: 'recipientId and message are required' },
        { status: 400 }
      );
    }

    const cleanChannel = channel === 'instagram' ? 'instagram' : 'messenger';
    const token =
      cleanChannel === 'instagram'
        ? process.env.INSTAGRAM_ACCESS_TOKEN || process.env.META_PAGE_ACCESS_TOKEN
        : process.env.META_PAGE_ACCESS_TOKEN || process.env.INSTAGRAM_ACCESS_TOKEN;

    if (!token) {
      return NextResponse.json(
        { error: 'Missing META_PAGE_ACCESS_TOKEN or INSTAGRAM_ACCESS_TOKEN in environment variables' },
        { status: 500 }
      );
    }

    const fbRes = await fetch('https://graph.facebook.com/v21.0/me/messages', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_type: 'RESPONSE',
        recipient: { id: String(recipientId) },
        message: { text: message.trim() },
      }),
    });

    const fbData = await fbRes.json();

    if (!fbRes.ok) {
      return NextResponse.json(
        { error: fbData?.error?.message || `Failed to send ${cleanChannel} reply` },
        { status: 400 }
      );
    }

    await supabase.from('inbox_messages').insert({
      channel: cleanChannel,
      sender_id: String(recipientId),
      sender_name: 'You (IBRO Hub)',
      direction: 'outgoing',
      message_text: message.trim(),
    });

    return NextResponse.json({ success: true, data: fbData }, { status: 200 });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Reply failed' }, { status: 500 });
  }
}
