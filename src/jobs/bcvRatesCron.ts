import type { MessagingProvider } from '../providers/types.ts';

export const DEFAULT_BDV_TASAS_URL = 'https://www.bancodevenezuela.com/files/tasas/tasas2.json';

export type ParsedBdvRates = {
  tasaUsd: number;
  tasaEur: number | null;
};

export type BcvAlertRecipient = {
  empresa_id: string;
  empresa_nombre: string;
  external_user_id: string;
  canal: string;
};

export interface BcvRatesRepository {
  aplicarTasaBcvDiaria(params: {
    tasaUsd: number;
    tasaEur: number | null;
    fechaVe: string;
    fuente?: string;
  }): Promise<{ empresas_actualizadas: number }>;
  registrarErrorSyncTasaBcv(params: {
    fechaVe: string;
    fuente: string;
    error: string;
  }): Promise<void>;
  obtenerDestinatariosAlertaTasaBcv(fechaVe: string): Promise<BcvAlertRecipient[]>;
  registrarAlertaTasaBcvEnviada(params: {
    empresaId: string;
    fechaVe: string;
    motivo: string;
  }): Promise<void>;
}

/**
 * Parsea números provenientes del JSON de Banco de Venezuela:
 * - "939.3233" -> 939.3233
 * - "1.446,25000000 Bs" -> 1446.25
 */
export function parsearNumeroTasa(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 && raw < 1_000_000_000 ? raw : null;
  }
  if (typeof raw !== 'string') return null;

  const cleaned = raw.replace(/[^0-9.,]/g, '').trim();
  if (!cleaned) return null;

  let normalized = cleaned;
  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');

  if (hasComma && hasDot) {
    // El separador decimal es el último que aparece (ej: 1.446,25 -> coma decimal)
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      normalized = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      normalized = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    normalized = cleaned.replace(',', '.');
  }

  const num = Number(normalized);
  if (!Number.isFinite(num) || num <= 0 || num >= 1_000_000_000) {
    return null;
  }
  return Math.round(num * 1_000_000) / 1_000_000;
}

/**
 * Valida y extrae `mesacambio.bcv.dolares` y `mesacambio.bcv.euros` del JSON de BDV.
 */
export function parseBdvTasasJson(
  raw: unknown
): { ok: true; data: ParsedBdvRates } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Respuesta JSON de Banco de Venezuela inválida.' };
  }

  const root = raw as Record<string, unknown>;
  const mesacambio = root.mesacambio as Record<string, unknown> | undefined;
  const bcv = mesacambio?.bcv as Record<string, unknown> | undefined;

  const tasaUsd = parsearNumeroTasa(bcv?.dolares);
  if (tasaUsd === null) {
    return {
      ok: false,
      error: 'No se encontró un valor numérico válido en mesacambio.bcv.dolares.',
    };
  }

  const tasaEur = parsearNumeroTasa(bcv?.euros);
  return {
    ok: true,
    data: { tasaUsd, tasaEur },
  };
}

/**
 * Devuelve la fecha (YYYY-MM-DD), hora y minuto actuales en zona horaria Venezuela (America/Caracas).
 */
export function obtenerFechaHoraVenezuela(now: Date = new Date()): {
  fechaVe: string;
  hour: number;
  minute: number;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Caracas',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));

  return {
    fechaVe: `${year}-${month}-${day}`,
    hour,
    minute,
  };
}

async function notificarFalloPorTelegram(params: {
  repo: BcvRatesRepository;
  provider: Pick<MessagingProvider, 'sendMessage'>;
  fechaVe: string;
  motivo: string;
}): Promise<number> {
  let enviados = 0;
  try {
    const destinatarios = await params.repo.obtenerDestinatariosAlertaTasaBcv(params.fechaVe);
    const empresasNotificadas = new Set<string>();

    for (const dest of destinatarios) {
      const texto = [
        `Aviso FullVentasVenezuela (${dest.empresa_nombre}):`,
        `Hoy (${params.fechaVe}) no se pudo actualizar automáticamente la tasa BCV desde Banco de Venezuela.`,
        'Por favor actualiza la tasa manualmente en la app: Perfil → Monedas y Tasas de Cambio.',
      ].join('\n');

      try {
        await params.provider.sendMessage(dest.external_user_id, texto);
        enviados += 1;
        empresasNotificadas.add(dest.empresa_id);
      } catch (sendErr: unknown) {
        const msg = sendErr instanceof Error ? sendErr.message : String(sendErr);
        console.error(`[bcv-cron] Error enviando alerta Telegram: ${msg}`);
      }
    }

    for (const empresaId of empresasNotificadas) {
      await params.repo.registrarAlertaTasaBcvEnviada({
        empresaId,
        fechaVe: params.fechaVe,
        motivo: params.motivo,
      });
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[bcv-cron] Error obteniendo destinatarios de alerta BCV: ${msg}`);
  }
  return enviados;
}

export type SyncBcvResult =
  | {
      ok: true;
      fechaVe: string;
      tasaUsd: number;
      tasaEur: number | null;
      empresasActualizadas: number;
    }
  | {
      ok: false;
      fechaVe: string;
      error: string;
      alertasEnviadas: number;
    };

/**
 * Ejecuta una sincronización de tasa BCV contra bancodevenezuela.com/files/tasas/tasas2.json.
 * Si falla (red, HTTP, JSON inválido o BD), audita el fallo y notifica por Telegram a los
 * dueños/administradores de empresas con plan elegible que no tengan tasa actualizada hoy.
 */
export async function ejecutarSyncTasasBcv(params: {
  repo: BcvRatesRepository;
  provider: Pick<MessagingProvider, 'sendMessage'>;
  bdvUrl?: string;
  fetchFn?: typeof fetch;
  now?: Date;
  notifyOnFailure?: boolean;
}): Promise<SyncBcvResult> {
  const bdvUrl = params.bdvUrl || DEFAULT_BDV_TASAS_URL;
  const doFetch = params.fetchFn || fetch;
  const { fechaVe } = obtenerFechaHoraVenezuela(params.now);
  const notifyOnFailure = params.notifyOnFailure ?? true;

  try {
    const res = await doFetch(bdvUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'FullVentasVenezuela-BCV-Sync/1.0',
      },
      signal: AbortSignal.timeout(12_000),
    });

    if (!res.ok) {
      throw new Error(`Banco de Venezuela devolvió HTTP ${res.status}`);
    }

    const rawJson: unknown = await res.json();
    const parsed = parseBdvTasasJson(rawJson);
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }

    const applied = await params.repo.aplicarTasaBcvDiaria({
      tasaUsd: parsed.data.tasaUsd,
      tasaEur: parsed.data.tasaEur,
      fechaVe,
      fuente: 'bancodevenezuela_bcv',
    });

    console.log(
      `[bcv-cron] OK (${fechaVe}): USD=${parsed.data.tasaUsd} VES` +
        (parsed.data.tasaEur ? `, EUR=${parsed.data.tasaEur} VES` : '') +
        ` | empresas actualizadas: ${applied.empresas_actualizadas}`
    );

    return {
      ok: true,
      fechaVe,
      tasaUsd: parsed.data.tasaUsd,
      tasaEur: parsed.data.tasaEur,
      empresasActualizadas: applied.empresas_actualizadas,
    };
  } catch (err: unknown) {
    const motivo = err instanceof Error ? err.message : 'Error desconocido consultando tasa BCV.';
    console.error(`[bcv-cron] Fallo en sincronización BCV (${fechaVe}): ${motivo}`);

    try {
      await params.repo.registrarErrorSyncTasaBcv({
        fechaVe,
        fuente: 'bancodevenezuela_bcv',
        error: motivo,
      });
    } catch (logErr: unknown) {
      console.error(
        `[bcv-cron] No se pudo guardar log de error BCV: ${logErr instanceof Error ? logErr.message : String(logErr)}`
      );
    }

    const alertasEnviadas = notifyOnFailure
      ? await notificarFalloPorTelegram({
          repo: params.repo,
          provider: params.provider,
          fechaVe,
          motivo,
        })
      : 0;

    return {
      ok: false,
      fechaVe,
      error: motivo,
      alertasEnviadas,
    };
  }
}

/**
 * Cron ligero en JavaScript puro (sin dependencias externas).
 * Verifica cada minuto la hora en Venezuela (America/Caracas) y dispara la sincronización
 * en las horas configuradas (por defecto 09:00 y 14:00 hora VE).
 * Si en la última corrida del día no se pudo actualizar, notifica al dueño por Telegram.
 */
export function iniciarCronTasasBcv(params: {
  repo: BcvRatesRepository;
  provider: Pick<MessagingProvider, 'sendMessage'>;
  bdvUrl?: string;
  hoursVe?: number[];
  runOnStart?: boolean;
}): { stop: () => void } {
  const hours = (params.hoursVe && params.hoursVe.length > 0 ? params.hoursVe : [9, 14])
    .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23)
    .sort((a, b) => a - b);

  const lastAlertHour = hours[hours.length - 1] ?? 14;
  let lastSlotRun = '';
  let running = false;

  const trigger = async (notifyOnFailure: boolean) => {
    if (running) return;
    running = true;
    try {
      await ejecutarSyncTasasBcv({
        repo: params.repo,
        provider: params.provider,
        bdvUrl: params.bdvUrl,
        notifyOnFailure,
      });
    } finally {
      running = false;
    }
  };

  console.log(
    `[bcv-cron] Programado para ejecutarse a las ${hours.map((h) => `${String(h).padStart(2, '0')}:00`).join(', ')} (hora Venezuela).`
  );

  if (params.runOnStart) {
    void trigger(false);
  }

  const timer = setInterval(() => {
    const { fechaVe, hour, minute } = obtenerFechaHoraVenezuela(new Date());
    if (minute !== 0 || !hours.includes(hour)) return;

    const slot = `${fechaVe}_${hour}`;
    if (slot === lastSlotRun) return;
    lastSlotRun = slot;

    // En la primera corrida del día reintenta en silencio si falla; en la última hora
    // del día (o si solo hay una hora configurada) notifica al dueño por Telegram.
    const notifyOnFailure = hour >= lastAlertHour;
    void trigger(notifyOnFailure);
  }, 30_000);

  return {
    stop: () => clearInterval(timer),
  };
}
