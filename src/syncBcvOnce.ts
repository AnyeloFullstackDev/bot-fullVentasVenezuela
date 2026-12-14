import { ejecutarSyncTasasBcv } from './jobs/bcvRatesCron.ts';
import { TelegramProvider } from './providers/telegram.ts';
import { SupabaseGatewayRepository } from './supabase/gatewayClient.ts';

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Falta variable de entorno obligatoria: ${name}`);
  }
  return val;
}

async function main(): Promise<void> {
  const repo = new SupabaseGatewayRepository(
    requireEnv('SUPABASE_URL'),
    requireEnv('SUPABASE_SERVICE_ROLE_KEY')
  );
  const provider = new TelegramProvider(requireEnv('TELEGRAM_BOT_TOKEN'));

  const result = await ejecutarSyncTasasBcv({
    repo,
    provider,
    bdvUrl: process.env.BCV_RATES_URL?.trim() || undefined,
    notifyOnFailure: true,
  });

  console.log('[sync:bcv] Resultado:', JSON.stringify(result));
  if (!result.ok) {
    process.exitCode = 1;
  }
}

void main();
