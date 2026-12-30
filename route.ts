import { NextRequest, NextResponse } from 'next/server';

export async function GET(req: NextRequest) {
  try {
    const searchParams = req.nextUrl.searchParams;
    const code = searchParams.get('code');
    const error = searchParams.get('error');
    const origin = req.nextUrl.origin;

    if (error) {
      return NextResponse.redirect(
        `${origin}/?google_auth=error&message=${encodeURIComponent(error)}`
      );
    }

    if (!code) {
      return NextResponse.redirect(
        `${origin}/?google_auth=error&message=${encodeURIComponent('Authorization code পাওয়া যায়নি।')}`
      );
    }

    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri =
      process.env.GOOGLE_REDIRECT_URI || `${origin}/api/auth/google/callback`;

    if (!clientId || !clientSecret) {
      return NextResponse.redirect(
        `${origin}/?google_auth=error&message=${encodeURIComponent(
          'GOOGLE_CLIENT_ID বা GOOGLE_CLIENT_SECRET সেট করা নেই।'
        )}`
      );
    }

    // Authorization code দিয়ে Token সংগ্রহ করা
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString(),
      cache: 'no-store',
    });

    const tokenData = await tokenRes.json().catch(() => ({}));

    if (!tokenRes.ok || !tokenData.access_token) {
      return NextResponse.redirect(
        `${origin}/?google_auth=error&message=${encodeURIComponent(
          tokenData.error_description || tokenData.error || 'Token সংগ্রহ করা যায়নি।'
        )}`
      );
    }

    // কানেক্ট হওয়া ইমেইল অ্যাড্রেস বের করা
    let connectedEmail = '';
    try {
      const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
        cache: 'no-store',
      });
      if (userRes.ok) {
        const userInfo = await userRes.json().catch(() => ({}));
        connectedEmail = String(userInfo.email || '');
      }
    } catch {
      // ইমেইল না এলেও কানেকশন আটকানো হবে না
    }

    if (tokenData.refresh_token) {
      console.log('NEW GOOGLE_REFRESH_TOKEN:', tokenData.refresh_token);
    }

    const response = NextResponse.redirect(
      `${origin}/?google_auth=connected${
        connectedEmail ? `&email=${encodeURIComponent(connectedEmail)}` : ''
      }`
    );

    const isProd = process.env.NODE_ENV === 'production';

    if (connectedEmail) {
      response.cookies.set('google_drive_email', connectedEmail, {
        httpOnly: false,
        sameSite: 'lax',
        secure: isProd,
        path: '/',
        maxAge: 60 * 60 * 24 * 30,
      });
    }

    response.cookies.set('google_drive_connected', 'true', {
      httpOnly: false,
      sameSite: 'lax',
      secure: isProd,
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
    });

    if (tokenData.refresh_token) {
      response.cookies.set('google_refresh_token', String(tokenData.refresh_token), {
        httpOnly: true,
        sameSite: 'lax',
        secure: isProd,
        path: '/',
        maxAge: 60 * 60 * 24 * 90,
      });
    }

    return response;
  } catch (err: any) {
    const origin = req.nextUrl.origin;
    return NextResponse.redirect(
      `${origin}/?google_auth=error&message=${encodeURIComponent(
        err?.message || 'Callback প্রক্রিয়ায় সমস্যা হয়েছে।'
      )}`
    );
  }
}
