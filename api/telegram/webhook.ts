import dns from 'node:dns';
import { createAiRuntimeFromEnv } from '../../src/ai/cloudInterpreter.ts';
import { parseTelegramUpdate, TelegramProvider } from '../../src/providers/telegram.ts';
import { verifySecretToken } from '../../src/security/httpSecurity.ts';
import { handleIncomingMessage, type GatewayDeps } from '../../src/server.ts';
import { SupabaseGatewayRepository } from '../../src/supabase/gatewayClient.ts';

dns.setDefaultResultOrder('ipv4first');

const MAX_BODY_BYTES = 64 * 1024;

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: SECURITY_HEADERS,
  });
}

function buildDeps(): GatewayDeps {
  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const webhookSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();

  if (!supabaseUrl || !serviceKey || !botToken || !webhookSecret) {
    throw new Error(
      'Faltan variables obligatorias en el servidor (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TELEGRAM_BOT_TOKEN o TELEGRAM_WEBHOOK_SECRET).'
    );
  }

  const ai = createAiRuntimeFromEnv();

  return {
    repo: new SupabaseGatewayRepository(supabaseUrl, serviceKey),
    provider: new TelegramProvider(botToken),
    interpreter: ai.interpreter,
    telegramWebhookSecret: webhookSecret,
    whisperUrl: ai.whisperUrl,
    transcribeFn: ai.transcribeFn,
    piperTtsUrl: process.env.PIPER_TTS_URL?.trim() || undefined,
    security: {
      isProduction: true,
      corsAllowedOrigins: [],
      maxBodyBytes: MAX_BODY_BYTES,
      rateLimitMaxPerMinute: Number(process.env.RATE_LIMIT_MAX_PER_MIN || 30),
    },
  };
}

export async function POST(request: Request): Promise<Response> {
  const expectedSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  const incomingSecret = request.headers.get('x-telegram-bot-api-secret-token') ?? undefined;

  if (!expectedSecret || !verifySecretToken(incomingSecret, expectedSecret)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return jsonResponse({ error: 'Invalid body' }, 400);
  }

  if (Buffer.byteLength(rawText, 'utf8') > MAX_BODY_BYTES) {
    return jsonResponse({ error: 'Payload too large' }, 413);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400);
  }

  const parsed = parseTelegramUpdate(payload);
  if (!parsed) {
    return jsonResponse({ ok: true, ignored: true }, 200);
  }

  try {
    const deps = buildDeps();
    await handleIncomingMessage(parsed, deps);
    return jsonResponse({ ok: true }, 200);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : 'Error interno';
    console.error(`[bot-webhook] Error procesando update: ${detail}`);
    // Devolver 200 a Telegram para evitar reintentos infinitos ante fallos puntuales
    return jsonResponse({ ok: false, handled: true }, 200);
  }
}
