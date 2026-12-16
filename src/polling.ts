import dns from 'node:dns';
import { createAiRuntimeFromEnv } from './ai/cloudInterpreter.ts';
import { iniciarCronTasasBcv } from './jobs/bcvRatesCron.ts';
import { parseTelegramUpdate, TelegramProvider } from './providers/telegram.ts';
import { handleIncomingMessage, type GatewayDeps } from './server.ts';
import { SupabaseGatewayRepository } from './supabase/gatewayClient.ts';

// Priorizar IPv4 para evitar timeouts de IPv6 hacia api.telegram.org en WSL2 / redes corporativas
dns.setDefaultResultOrder('ipv4first');

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Falta variable de entorno obligatoria: ${name}`);
  }
  return val;
}

if (process.env.NODE_ENV === 'production') {
  console.error(
    'El modo polling solo está permitido en desarrollo local. En producción utiliza `npm start` con webhook HTTPS.'
  );
  process.exit(1);
}

const repo = new SupabaseGatewayRepository(
  requireEnv('SUPABASE_URL'),
  requireEnv('SUPABASE_SERVICE_ROLE_KEY')
);

const provider = new TelegramProvider(requireEnv('TELEGRAM_BOT_TOKEN'));
const ai = createAiRuntimeFromEnv();

const deps: GatewayDeps = {
  repo,
  provider,
  interpreter: ai.interpreter,
  telegramWebhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || 'dev-polling',
  whisperUrl: ai.whisperUrl,
  transcribeFn: ai.transcribeFn,
  piperTtsUrl: process.env.PIPER_TTS_URL?.trim() || undefined,
  security: {
    isProduction: false,
    corsAllowedOrigins: [],
    maxBodyBytes: 64 * 1024,
    rateLimitMaxPerMinute: Number(process.env.RATE_LIMIT_MAX_PER_MIN || 30),
  },
};

let cronHandle: { stop: () => void } | null = null;
if (process.env.BCV_CRON_ENABLED !== 'false') {
  const hoursVe = (process.env.BCV_CRON_HOURS_VE || '9,14')
    .split(',')
    .map((h) => Number(h.trim()))
    .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23);

  cronHandle = iniciarCronTasasBcv({
    repo,
    provider,
    bdvUrl: process.env.BCV_RATES_URL?.trim() || undefined,
    hoursVe,
    runOnStart: process.env.BCV_SYNC_ON_START === 'true',
  });
}

let running = true;
process.on('SIGINT', () => {
  running = false;
  cronHandle?.stop();
  console.log('\nDeteniendo bot-gateway (polling)...');
});
process.on('SIGTERM', () => {
  running = false;
  cronHandle?.stop();
});

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  await provider.deleteWebhook(false);
  console.log(
    `FullVentas bot-gateway activo en modo desarrollo (Telegram long-polling | IA: ${ai.providerKind} | voz: ${ai.voiceEnabled ? 'activa' : 'inactiva'}).`
  );
  console.log('Ya puedes escribirle a tu bot en Telegram. Presiona Ctrl+C para detener.');

  let offset = 0;
  const pollTimeoutSec = Math.max(5, Math.min(25, Number(process.env.TELEGRAM_POLL_TIMEOUT_SEC || 10)));

  while (running) {
    try {
      const updates = await provider.getUpdates(offset, pollTimeoutSec);
      for (const update of updates) {
        if (typeof update.update_id === 'number') {
          offset = Math.max(offset, update.update_id + 1);
        }
        const parsed = parseTelegramUpdate(update);
        if (!parsed) continue;
        try {
          await handleIncomingMessage(parsed, deps);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : 'Error procesando mensaje';
          console.error('[bot-gateway] Error en mensaje entrante:', msg);
        }
      }
    } catch (err: unknown) {
      if (!running) break;
      const msg = err instanceof Error ? err.message : 'Error de polling';
      const causeCode =
        err instanceof Error &&
        err.cause &&
        typeof err.cause === 'object' &&
        'code' in err.cause &&
        typeof (err.cause as { code?: unknown }).code === 'string'
          ? ` (${(err.cause as { code: string }).code})`
          : '';
      console.error(`[bot-gateway] Error consultando Telegram: ${msg}${causeCode}`);
      await sleep(3000);
    }
  }
}

void main();
