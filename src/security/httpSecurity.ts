import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export type SecurityConfig = {
  isProduction: boolean;
  corsAllowedOrigins: string[];
  maxBodyBytes: number;
  rateLimitMaxPerMinute: number;
};

/**
 * Aplica cabeceras de seguridad HTTP según OWASP Secure Headers.
 * No añade X-XSS-Protection (obsoleta) ni expone X-Powered-By.
 */
export function applyOwaspHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: SecurityConfig
): void {
  res.removeHeader('X-Powered-By');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  if (cfg.isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }

  // CORS estrictamente restringido por allowlist explícita (jamás '*' con credenciales)
  const origin = req.headers.origin;
  if (typeof origin === 'string' && cfg.corsAllowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
}

/**
 * Comparación en tiempo constante para verificar secretos de webhook (evita timing attacks).
 */
export function verifySecretToken(received: string | undefined, expected: string): boolean {
  if (!received || !expected) return false;
  const a = Buffer.from(received, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Rate limiter simple por ventana fija (por IP y por usuario externo).
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private readonly maxPerWindow: number;
  private readonly windowMs: number;

  constructor(maxPerWindow: number, windowMs = 60_000) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
  }

  allow(key: string, now = Date.now()): boolean {
    const existing = this.buckets.get(key);
    if (!existing || now >= existing.resetAt) {
      this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (existing.count >= this.maxPerWindow) {
      return false;
    }
    existing.count += 1;
    return true;
  }
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super('Payload excede el tamaño máximo permitido.');
  }
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>) {
  const serialized = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(serialized);
}
