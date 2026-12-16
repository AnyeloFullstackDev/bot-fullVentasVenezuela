import dns from 'node:dns';
import { verifySecretToken } from '../../src/security/httpSecurity.ts';

dns.setDefaultResultOrder('ipv4first');

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: SECURITY_HEADERS });
}

function isAuthorized(request: Request): boolean {
  const secret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  const authHeader = request.headers.get('authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
  return Boolean(secret && verifySecretToken(bearer, secret));
}

/**
 * GET /api/telegram/setup (requiere `Authorization: Bearer <TELEGRAM_WEBHOOK_SECRET>`)
 * Consulta el estado actual del webhook en Telegram sin exponer el token del bot.
 */
export async function GET(request: Request): Promise<Response> {
  if (!isAuthorized(request)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!botToken) {
    return jsonResponse({ error: 'Falta TELEGRAM_BOT_TOKEN.' }, 500);
  }

  const res = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`, {
    method: 'GET',
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: {
      url?: string;
      pending_update_count?: number;
      last_error_message?: string;
    };
  };

  return jsonResponse({
    ok: Boolean(data.ok),
    url: data.result?.url || '',
    pendingUpdateCount: data.result?.pending_update_count ?? 0,
    lastErrorMessage: data.result?.last_error_message ?? null,
  });
}

/**
 * POST /api/telegram/setup (requiere `Authorization: Bearer <TELEGRAM_WEBHOOK_SECRET>`)
 * Registra el webhook HTTPS de este despliegue en Telegram (`setWebhook`).
 */
export async function POST(request: Request): Promise<Response> {
  if (!isAuthorized(request)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const webhookSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  if (!botToken || webhookSecret.length < 16) {
    return jsonResponse(
      { error: 'Configura TELEGRAM_BOT_TOKEN y TELEGRAM_WEBHOOK_SECRET (mín. 16 caracteres).' },
      400
    );
  }

  const explicitBase = (process.env.BOT_BASE_URL || '').trim().replace(/\/+$/, '');
  const reqOrigin = new URL(request.url).origin;
  const baseUrl = explicitBase || reqOrigin;

  if (!baseUrl.startsWith('https://')) {
    return jsonResponse(
      { error: 'El webhook de Telegram requiere una URL pública HTTPS (ej. https://bot.fullventasvenezuela.com).' },
      400
    );
  }

  const webhookUrl = `${baseUrl}/api/telegram/webhook`;
  const res = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({
      url: webhookUrl,
      secret_token: webhookSecret,
      allowed_updates: ['message', 'callback_query'],
    }),
  });

  const payload = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  if (!res.ok || !payload.ok) {
    return jsonResponse(
      { ok: false, error: payload.description || `Telegram HTTP ${res.status}` },
      502
    );
  }

  return jsonResponse({
    ok: true,
    webhookUrl,
    message: 'Webhook HTTPS del bot de inventario registrado en Telegram correctamente.',
  });
}
