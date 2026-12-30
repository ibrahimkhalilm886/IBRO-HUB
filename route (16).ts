import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
const VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN || 'ibro_hub_verify_2026';

const supabase = createClient(supabaseUrl, supabaseKey);

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return new NextResponse(challenge, { status: 200 });
  }
  return NextResponse.json({ error: 'Verification failed' }, { status: 403 });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const objectType = String(body?.object || '').toLowerCase();
    const channel: 'instagram' | 'messenger' =
      objectType === 'instagram' ? 'instagram' : 'messenger';

    const entries = Array.isArray(body?.entry) ? body.entry : [];

    for (const entry of entries) {
      const messagingList = Array.isArray(entry?.messaging) ? entry.messaging : [];

      for (const ev of messagingList) {
        if (ev?.message?.is_echo) continue;
        const senderId = ev?.sender?.id ? String(ev.sender.id) : '';
        const text =
          ev?.message?.text ||
          ev?.postback?.title ||
          (ev?.message?.attachments?.length ? '[Attachment / Media]' : '');

        if (senderId && text) {
          await supabase.from('inbox_messages').insert({
            channel,
            sender_id: senderId,
            sender_name: `${channel === 'instagram' ? 'IG User' : 'FB User'} (${senderId.slice(-5)})`,
            direction: 'incoming',
            message_text: text,
          });

          await supabase.from('activity_logs').insert({
            action: `incoming_${channel}_message`,
            module: 'Unified Inbox',
            record_id: senderId,
            details: {
              channel,
              source: channel,
              sender_id: senderId,
              message: text,
            },
          });
        }
      }
    }

    return NextResponse.json({ received: true }, { status: 200 });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Webhook error' }, { status: 500 });
  }
}
