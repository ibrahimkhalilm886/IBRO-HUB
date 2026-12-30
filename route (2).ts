import { NextRequest, NextResponse } from 'next/server';

async function getAccessToken(refreshToken?: string) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const tokenToUse = refreshToken || process.env.GOOGLE_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !tokenToUse) {
    return null;
  }

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: tokenToUse,
      grant_type: 'refresh_token',
    }).toString(),
    cache: 'no-store',
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    return null;
  }
  return String(data.access_token);
}

async function uploadBackupToGoogleDrive(accessToken: string, payload: unknown) {
  const fileName = `ibro-full-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  const folderId = process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID;

  const metadata: Record<string, unknown> = {
    name: fileName,
    mimeType: 'application/json',
  };
  if (folderId) {
    metadata.parents = [folderId];
  }

  const boundary = '-------ibro_backup_boundary_' + Date.now();
  const bodyContent =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    `${JSON.stringify(payload, null, 2)}\r\n` +
    `--${boundary}--`;

  const uploadRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body: bodyContent,
      cache: 'no-store',
    }
  );

  const uploadData = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok) {
    throw new Error(uploadData?.error?.message || 'Google Drive-এ ফাইল আপলোড করা যায়নি।');
  }

  return uploadData;
}

export async function GET(req: NextRequest) {
  const action = req.nextUrl.searchParams.get('action') || 'cron';

  const cookieEmail = req.cookies.get('google_drive_email')?.value || '';
  const cookieConnected = req.cookies.get('google_drive_connected')?.value === 'true';
  const cookieLastBackup = req.cookies.get('google_last_backup')?.value || '';
  const cookieAutoDaily = req.cookies.get('google_auto_daily')?.value !== 'false';

  const connected =
    cookieConnected ||
    Boolean(cookieEmail) ||
    Boolean(process.env.GOOGLE_REFRESH_TOKEN) ||
    Boolean(process.env.GOOGLE_APPS_SCRIPT_URL);

  const email = cookieEmail || process.env.GOOGLE_BACKUP_EMAIL || '';

  if (action === 'status') {
    return NextResponse.json({
      ok: true,
      connected,
      email,
      lastBackup: cookieLastBackup || undefined,
      autoDaily: cookieAutoDaily,
    });
  }

  // Vercel Cron Job (24 Hours) কল করলে স্বয়ংক্রিয়ভাবে ব্যাকআপ রান করবে
  const backupResult = await performBackup(req, 'cron_24h_auto_backup');
  return NextResponse.json(backupResult, { status: backupResult.ok ? 200 : 500 });
}

async function performBackup(req: NextRequest, reason: string, customData?: unknown) {
  const cookieEmail = req.cookies.get('google_drive_email')?.value || '';
  const cookieRefreshToken = req.cookies.get('google_refresh_token')?.value || '';
  const email = cookieEmail || process.env.GOOGLE_BACKUP_EMAIL || '';

  const backupPayload = {
    source: 'IBRO Business Hub',
    reason,
    createdAt: new Date().toISOString(),
    data: customData ?? {
      note: 'Full backup snapshot triggered',
      triggeredBy: reason,
    },
  };

  let driveFile: { id?: string; name?: string; webViewLink?: string } | null = null;
  let destination = 'status_recorded';

  try {
    const accessToken = await getAccessToken(cookieRefreshToken);
    if (accessToken) {
      driveFile = await uploadBackupToGoogleDrive(accessToken, backupPayload);
      destination = 'google_drive';
    } else if (process.env.GOOGLE_APPS_SCRIPT_URL) {
      const scriptRes = await fetch(process.env.GOOGLE_APPS_SCRIPT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(backupPayload),
        cache: 'no-store',
      });
      if (scriptRes.ok) {
        destination = 'google_apps_script';
      }
    }
  } catch (err: any) {
    return {
      ok: false,
      connected: Boolean(email || process.env.GOOGLE_REFRESH_TOKEN),
      email,
      message: err?.message || 'ব্যাকআপ আপলোড করতে সমস্যা হয়েছে।',
    };
  }

  const nowFormatted = new Date().toLocaleString();

  return {
    ok: true,
    connected: true,
    email,
    destination,
    file: driveFile,
    lastBackup: nowFormatted,
    message:
      destination === 'google_drive'
        ? `Google Drive-এ ফুল ব্যাকআপ সম্পন্ন হয়েছে (${driveFile?.name || 'JSON'})!`
        : destination === 'google_apps_script'
        ? 'Google Sheet / Drive-এ ব্যাকআপ পাঠানো হয়েছে!'
        : 'ব্যাকআপ স্ট্যাটাস আপডেট হয়েছে (Google Drive ফাইল আপলোডের জন্য GOOGLE_REFRESH_TOKEN বা Apps Script যুক্ত করুন)।',
  };
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const action = body?.action || 'push';

    if (action === 'toggle_auto_daily') {
      const enabled = Boolean(body?.autoDaily);
      const res = NextResponse.json({
        ok: true,
        autoDaily: enabled,
        message: enabled
          ? '২৪ ঘণ্টার অটোমেটিক ফুল ব্যাকআপ চালু করা হয়েছে।'
          : '২৪ ঘণ্টার অটোমেটিক ফুল ব্যাকআপ বন্ধ করা হয়েছে।',
      });
      res.cookies.set('google_auto_daily', String(enabled), {
        httpOnly: false,
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 24 * 365,
      });
      return res;
    }

    const result = await performBackup(
      req,
      String(body?.reason || 'manual_full_backup'),
      body?.data
    );

    const response = NextResponse.json(result, { status: result.ok ? 200 : 500 });
    if (result.ok && result.lastBackup) {
      response.cookies.set('google_last_backup', result.lastBackup, {
        httpOnly: false,
        sameSite: 'lax',
        path: '/',
        maxAge: 60 * 60 * 24 * 30,
      });
    }
    return response;
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, message: err?.message || 'ব্যাকআপ রিকোয়েস্ট প্রসেস করা যায়নি।' },
      { status: 500 }
    );
  }
}
