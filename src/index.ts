import { OllamaInterpreter } from './ai/ollamaClient.ts';
import { iniciarCronTasasBcv } from './jobs/bcvRatesCron.ts';
import { TelegramProvider } from './providers/telegram.ts';
import { createGatewayServer } from './server.ts';
import { SupabaseGatewayRepository } from './supabase/gatewayClient.ts';

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Falta variable de entorno obligatoria: ${name}`);
  }
  return val;
}

const port = Number(process.env.PORT || 4000);
const isProduction = process.env.NODE_ENV === 'production';
const corsAllowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const repo = new SupabaseGatewayRepository(
  requireEnv('SUPABASE_URL'),
  requireEnv('SUPABASE_SERVICE_ROLE_KEY')
);

const provider = new TelegramProvider(requireEnv('TELEGRAM_BOT_TOKEN'));
const interpreter = new OllamaInterpreter({
  baseUrl: process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434',
  model: process.env.OLLAMA_MODEL || 'qwen3.5:4b',
  timeoutMs: Number(process.env.OLLAMA_TIMEOUT_MS || 30_000),
});

const server = createGatewayServer({
  repo,
  provider,
  interpreter,
  telegramWebhookSecret: requireEnv('TELEGRAM_WEBHOOK_SECRET'),
  whisperUrl: process.env.WHISPER_URL?.trim() || undefined,
  piperTtsUrl: process.env.PIPER_TTS_URL?.trim() || undefined,
  security: {
    isProduction,
    corsAllowedOrigins,
    maxBodyBytes: 64 * 1024,
    rateLimitMaxPerMinute: Number(process.env.RATE_LIMIT_MAX_PER_MIN || 30),
  },
});

server.listen(port, '127.0.0.1', () => {
  console.log(`FullVentas bot-gateway escuchando en http://127.0.0.1:${port}`);
});

if (process.env.BCV_CRON_ENABLED !== 'false') {
  const hoursVe = (process.env.BCV_CRON_HOURS_VE || '9,14')
    .split(',')
    .map((h) => Number(h.trim()))
    .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23);

  iniciarCronTasasBcv({
    repo,
    provider,
    bdvUrl: process.env.BCV_RATES_URL?.trim() || undefined,
    hoursVe,
    runOnStart: process.env.BCV_SYNC_ON_START === 'true',
  });
}
