import type {
  CatalogCategory,
  CatalogDeposit,
  CatalogPresentation,
  CatalogProduct,
} from '../domain/resolver.ts';
import type { BcvAlertRecipient, BcvRatesRepository } from '../jobs/bcvRatesCron.ts';
import type { ChannelType } from '../providers/types.ts';

export type ActiveChannelContext = {
  canal_usuario_id: string;
  empresa_id: string;
  empresa_nombre: string;
  moneda_principal: string;
  user_id: string;
  rol: 'admin' | 'operador';
};

export type TenantCatalogSnapshot = {
  productos: CatalogProduct[];
  presentaciones: CatalogPresentation[];
  depositos: CatalogDeposit[];
  categorias: CatalogCategory[];
  stocks: { producto_id: string; deposito_id: string; cantidad: number }[];
  tasaVigente: number;
};

export type PendingActionRecord = {
  id: string;
  intent: string;
  resumen_legible: string;
};

export interface GatewayRepository {
  vincularCanalConCodigo(params: {
    canal: ChannelType;
    externalUserId: string;
    externalUsername: string | null;
    codigo: string;
  }): Promise<{ empresa_nombre: string; rol: string }>;
  resolverCanalActivo(
    canal: ChannelType,
    externalUserId: string
  ): Promise<ActiveChannelContext | null>;
  registrarMensajeSiNuevo(params: {
    ctx: ActiveChannelContext;
    canal: ChannelType;
    providerMessageId: string;
    textoResumido: string;
  }): Promise<boolean>;
  consumirCuotaIa(
    empresaId: string,
    metrica?: 'bot_mensajes' | 'bot_voz'
  ): Promise<{ restante: number; limite: number }>;
  obtenerCatalogoTenant(ctx: ActiveChannelContext): Promise<TenantCatalogSnapshot>;
  crearAccionPendiente(params: {
    ctx: ActiveChannelContext;
    canal: ChannelType;
    intent: string;
    payloadResuelto: Record<string, unknown>;
    resumenLegible: string;
  }): Promise<PendingActionRecord>;
  obtenerAccionPendienteReciente(
    canalUsuarioId: string
  ): Promise<PendingActionRecord | null>;
  cancelarAccionPendiente(accionId: string): Promise<void>;
  ejecutarAccionConfirmada(params: {
    accionId: string;
    canal: ChannelType;
    externalUserId: string;
  }): Promise<Record<string, unknown>>;
}

/**
 * Cliente REST/RPC hacia Supabase para el servidor `bot-gateway`.
 * Usa la clave privada de servidor ÚNICAMENTE para invocar RPCs con validación
 * de identidad, membresía, rol, suscripción e idempotencia dentro de PostgreSQL.
 */
export class SupabaseGatewayRepository implements GatewayRepository, BcvRatesRepository {
  private readonly baseUrl: string;
  private readonly serviceKey: string;

  constructor(baseUrl: string, serviceKey: string) {
    if (serviceKey.startsWith('sb_publishable_')) {
      throw new Error(
        'SUPABASE_SERVICE_ROLE_KEY tiene una clave pública (sb_publishable_). ' +
          'Usa la Secret key (sb_secret_...) de Supabase → Project Settings → API Keys → Secret keys.'
      );
    }
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.serviceKey = serviceKey;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const base: Record<string, string> = {
      apikey: this.serviceKey,
      'Content-Type': 'application/json',
      ...extra,
    };
    // Las claves nuevas `sb_secret_*` no son JWT y se envían únicamente en `apikey`;
    // las claves `service_role` JWT legacy requieren además `Authorization: Bearer`.
    if (!this.serviceKey.startsWith('sb_secret_')) {
      base.Authorization = `Bearer ${this.serviceKey}`;
    }
    return base;
  }

  private async rpc<T>(name: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.baseUrl}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: this.headers(),
      signal: AbortSignal.timeout(12_000),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { message?: string };
      throw new Error(err.message || `Error en RPC ${name}`);
    }
    return (await res.json()) as T;
  }

  private async select<T>(path: string): Promise<T[]> {
    const res = await fetch(`${this.baseUrl}/rest/v1/${path}`, {
      method: 'GET',
      headers: this.headers(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`Error consultando ${path}`);
    }
    return (await res.json()) as T[];
  }

  async vincularCanalConCodigo(params: {
    canal: ChannelType;
    externalUserId: string;
    externalUsername: string | null;
    codigo: string;
  }): Promise<{ empresa_nombre: string; rol: string }> {
    return this.rpc('vincular_canal_con_codigo', {
      p_canal: params.canal,
      p_external_user_id: params.externalUserId,
      p_external_username: params.externalUsername,
      p_codigo: params.codigo,
    });
  }

  async resolverCanalActivo(
    canal: ChannelType,
    externalUserId: string
  ): Promise<ActiveChannelContext | null> {
    const rows = await this.select<{
      id: string;
      empresa_id: string;
      user_id: string;
      empresa?: { nombre: string; moneda_principal: string; activa: boolean };
    }>(
      `canales_usuario?select=id,empresa_id,user_id,empresa:empresa(nombre,moneda_principal,activa)&canal=eq.${encodeURIComponent(canal)}&external_user_id=eq.${encodeURIComponent(externalUserId)}&activo=eq.true&limit=1`
    );

    const row = rows[0];
    if (!row || !row.empresa?.activa) return null;

    const miembros = await this.select<{ rol: 'admin' | 'operador' }>(
      `usuarios_empresa?select=rol&user_id=eq.${row.user_id}&empresa_id=eq.${row.empresa_id}&activo=eq.true&limit=1`
    );
    const miembro = miembros[0];
    if (!miembro) return null;

    return {
      canal_usuario_id: row.id,
      empresa_id: row.empresa_id,
      empresa_nombre: row.empresa.nombre,
      moneda_principal: row.empresa.moneda_principal || 'USD',
      user_id: row.user_id,
      rol: miembro.rol,
    };
  }

  async registrarMensajeSiNuevo(params: {
    ctx: ActiveChannelContext;
    canal: ChannelType;
    providerMessageId: string;
    textoResumido: string;
  }): Promise<boolean> {
    const res = await fetch(`${this.baseUrl}/rest/v1/mensajes_bot`, {
      method: 'POST',
      headers: this.headers({ Prefer: 'return=minimal' }),
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        empresa_id: params.ctx.empresa_id,
        user_id: params.ctx.user_id,
        canal_usuario_id: params.ctx.canal_usuario_id,
        canal: params.canal,
        provider_message_id: params.providerMessageId,
        texto_resumido: params.textoResumido.slice(0, 500),
      }),
    });

    if (res.status === 409) {
      // Replay / duplicado de webhook detectado por UNIQUE (canal, provider_message_id)
      return false;
    }
    return res.ok;
  }

  async consumirCuotaIa(
    empresaId: string,
    metrica: 'bot_mensajes' | 'bot_voz' = 'bot_mensajes'
  ): Promise<{ restante: number; limite: number }> {
    return this.rpc('consumir_cuota_ia_mensual', {
      p_empresa_id: empresaId,
      p_metrica: metrica,
    });
  }

  async obtenerCatalogoTenant(ctx: ActiveChannelContext): Promise<TenantCatalogSnapshot> {
    const parOrigen = ctx.moneda_principal === 'VES' ? 'USD' : ctx.moneda_principal;
    const [productos, presentaciones, depositos, categorias, stocks, tasas] = await Promise.all([
      this.select<CatalogProduct>(
        `productos?select=id,nombre,sku,unidad_medida,precio_base,costo_base&empresa_id=eq.${ctx.empresa_id}&activo=eq.true&deleted_at=is.null`
      ),
      this.select<CatalogPresentation>(
        `presentaciones?select=id,producto_id,nombre,factor_conversion,precio_venta&empresa_id=eq.${ctx.empresa_id}&activa=eq.true`
      ),
      this.select<CatalogDeposit>(
        `depositos?select=id,nombre,codigo&empresa_id=eq.${ctx.empresa_id}&activo=eq.true`
      ),
      this.select<CatalogCategory>(
        `categorias?select=id,nombre&empresa_id=eq.${ctx.empresa_id}&activa=eq.true`
      ),
      this.select<{ producto_id: string; deposito_id: string; cantidad: number }>(
        `inventario_stock?select=producto_id,deposito_id,cantidad&empresa_id=eq.${ctx.empresa_id}`
      ),
      this.select<{ tasa: number }>(
        `tasas_cambio_empresa?select=tasa&empresa_id=eq.${ctx.empresa_id}&moneda_origen=eq.${parOrigen}&moneda_destino=eq.VES&order=fecha_efectiva.desc&limit=1`
      ),
    ]);

    return {
      productos: productos.map((p) => ({
        ...p,
        precio_base: Number(p.precio_base ?? 0),
        costo_base: Number(p.costo_base ?? 0),
      })),
      presentaciones: presentaciones.map((pr) => ({
        ...pr,
        factor_conversion: Number(pr.factor_conversion ?? 1),
        precio_venta: pr.precio_venta !== null ? Number(pr.precio_venta) : null,
      })),
      depositos,
      categorias,
      stocks: stocks.map((s) => ({ ...s, cantidad: Number(s.cantidad ?? 0) })),
      tasaVigente: tasas[0] ? Number(tasas[0].tasa) : 1,
    };
  }

  async crearAccionPendiente(params: {
    ctx: ActiveChannelContext;
    canal: ChannelType;
    intent: string;
    payloadResuelto: Record<string, unknown>;
    resumenLegible: string;
  }): Promise<PendingActionRecord> {
    const expira = new Date(Date.now() + 5 * 60_000).toISOString();
    const res = await fetch(`${this.baseUrl}/rest/v1/acciones_pendientes_bot`, {
      method: 'POST',
      headers: this.headers({ Prefer: 'return=representation' }),
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        empresa_id: params.ctx.empresa_id,
        user_id: params.ctx.user_id,
        canal_usuario_id: params.ctx.canal_usuario_id,
        canal: params.canal,
        intent: params.intent,
        payload_resuelto: params.payloadResuelto,
        resumen_legible: params.resumenLegible,
        estado: 'pending',
        expira_at: expira,
      }),
    });

    if (!res.ok) {
      throw new Error('No se pudo crear la solicitud de confirmación.');
    }
    const rows = (await res.json()) as PendingActionRecord[];
    return rows[0];
  }

  async obtenerAccionPendienteReciente(
    canalUsuarioId: string
  ): Promise<PendingActionRecord | null> {
    const nowIso = new Date().toISOString();
    const rows = await this.select<PendingActionRecord>(
      `acciones_pendientes_bot?select=id,intent,resumen_legible&canal_usuario_id=eq.${canalUsuarioId}&estado=eq.pending&expira_at=gt.${encodeURIComponent(nowIso)}&order=created_at.desc&limit=1`
    );
    return rows[0] ?? null;
  }

  async cancelarAccionPendiente(accionId: string): Promise<void> {
    await fetch(`${this.baseUrl}/rest/v1/acciones_pendientes_bot?id=eq.${accionId}`, {
      method: 'PATCH',
      headers: this.headers({ Prefer: 'return=minimal' }),
      signal: AbortSignal.timeout(8_000),
      body: JSON.stringify({
        estado: 'canceled',
        resuelto_at: new Date().toISOString(),
      }),
    });
  }

  async ejecutarAccionConfirmada(params: {
    accionId: string;
    canal: ChannelType;
    externalUserId: string;
  }): Promise<Record<string, unknown>> {
    return this.rpc('ejecutar_accion_bot_confirmada', {
      p_accion_id: params.accionId,
      p_canal: params.canal,
      p_external_user_id: params.externalUserId,
    });
  }

  async aplicarTasaBcvDiaria(params: {
    tasaUsd: number;
    tasaEur: number | null;
    fechaVe: string;
    fuente?: string;
  }): Promise<{ empresas_actualizadas: number }> {
    return this.rpc('aplicar_tasa_bcv_diaria', {
      p_tasa_usd: params.tasaUsd,
      p_tasa_eur: params.tasaEur,
      p_fecha_ve: params.fechaVe,
      p_fuente: params.fuente || 'bancodevenezuela_bcv',
    });
  }

  async registrarErrorSyncTasaBcv(params: {
    fechaVe: string;
    fuente: string;
    error: string;
  }): Promise<void> {
    await this.rpc('registrar_error_sync_tasa_bcv', {
      p_fecha_ve: params.fechaVe,
      p_fuente: params.fuente,
      p_error: params.error,
    });
  }

  async obtenerDestinatariosAlertaTasaBcv(fechaVe: string): Promise<BcvAlertRecipient[]> {
    const data = await this.rpc<BcvAlertRecipient[] | null>(
      'obtener_destinatarios_alerta_tasa_bcv',
      { p_fecha_ve: fechaVe }
    );
    return Array.isArray(data) ? data : [];
  }

  async registrarAlertaTasaBcvEnviada(params: {
    empresaId: string;
    fechaVe: string;
    motivo: string;
  }): Promise<void> {
    await this.rpc('registrar_alerta_tasa_bcv_enviada', {
      p_empresa_id: params.empresaId,
      p_fecha_ve: params.fechaVe,
      p_motivo: params.motivo,
    });
  }
}
