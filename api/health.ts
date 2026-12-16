import { createAiRuntimeFromEnv } from '../src/ai/cloudInterpreter.ts';

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
};

export async function GET(): Promise<Response> {
  let providerKind = 'unconfigured';
  let voiceEnabled = false;
  try {
    const rt = createAiRuntimeFromEnv();
    providerKind = rt.providerKind;
    voiceEnabled = rt.voiceEnabled;
  } catch {
    providerKind = 'misconfigured';
  }

  return new Response(
    JSON.stringify({
      ok: true,
      service: 'fullventas-bot-inventory',
      runtime: 'vercel-serverless',
      aiProvider: providerKind,
      voiceEnabled,
      hasSupabase: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
      hasTelegram: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_WEBHOOK_SECRET),
    }),
    { status: 200, headers: SECURITY_HEADERS }
  );
}
