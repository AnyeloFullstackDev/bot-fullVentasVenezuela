import http from 'node:http';
import { OllamaInterpreter } from './ai/ollamaClient.ts';
import { resolverMutacionCompleta, resolverProducto } from './domain/resolver.ts';
import { parseTelegramUpdate } from './providers/telegram.ts';
import type { IncomingBotMessage, MessagingProvider } from './providers/types.ts';
import {
  applyOwaspHeaders,
  FixedWindowRateLimiter,
  PayloadTooLargeError,
  readJsonBody,
  type SecurityConfig,
  sendJson,
  verifySecretToken,
} from './security/httpSecurity.ts';
import type { GatewayRepository } from './supabase/gatewayClient.ts';
import {
  MAX_VOICE_BYTES,
  sintetizarVozTts,
  transcribirAudioWhisper,
  validarNotaDeVoz,
} from './voice/voicePipeline.ts';

export type GatewayDeps = {
  repo: GatewayRepository;
  provider: MessagingProvider;
  interpreter: Pick<OllamaInterpreter, 'interpret'>;
  telegramWebhookSecret: string;
  telegramBotToken?: string;
  botBaseUrl?: string;
  aiProviderKind?: string;
  whisperUrl?: string;
  piperTtsUrl?: string;
  transcribeFn?: typeof transcribirAudioWhisper;
  synthesizeFn?: typeof sintetizarVozTts;
  security: SecurityConfig;
};

async function replyToUser(
  deps: GatewayDeps,
  chatId: string,
  text: string,
  options?: { speak?: boolean; buttons?: { confirmData: string; cancelData: string } }
): Promise<void> {
  const shouldSpeak = Boolean(options?.speak);
  if (shouldSpeak && deps.provider.sendVoice && (deps.piperTtsUrl || deps.synthesizeFn)) {
    const synth = deps.synthesizeFn ?? sintetizarVozTts;
    const ttsRes = await synth({
      ttsUrl: deps.piperTtsUrl || '',
      text,
    });
    if (ttsRes.ok) {
      try {
        await deps.provider.sendVoice(
          chatId,
          ttsRes.audioBuffer,
          ttsRes.mimeType,
          text,
          options?.buttons
        );
        return;
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : String(err);
        console.error(`[voice/send] Fallo enviando audio a Telegram, fallback a texto: ${detail}`);
      }
    }
  }

  await deps.provider.sendMessage(chatId, text, options?.buttons);
}

export async function handleIncomingMessage(
  msg: IncomingBotMessage,
  deps: GatewayDeps
): Promise<void> {
  const { repo, provider, interpreter } = deps;

  // 1. Callback inline de confirmación / cancelación
  if (msg.callbackData) {
    if (msg.callbackQueryId && provider.answerCallback) {
      await provider.answerCallback(msg.callbackQueryId);
    }
    const [action, accionId] = msg.callbackData.split(':');
    if (!accionId) return;

    if (action === 'cancel') {
      await repo.cancelarAccionPendiente(accionId);
      await provider.sendMessage(msg.chatId, 'Operación cancelada. No se modificó el inventario.');
      return;
    }

    if (action === 'confirm') {
      try {
        await repo.ejecutarAccionConfirmada({
          accionId,
          canal: msg.canal,
          externalUserId: msg.externalUserId,
        });
        await provider.sendMessage(
          msg.chatId,
          'Operación confirmada y aplicada correctamente en el servidor.'
        );
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : 'No se pudo completar la operación.';
        await provider.sendMessage(msg.chatId, `Operación rechazada: ${message}`);
      }
      return;
    }
  }

  const initialText = (msg.text || '').trim();
  const isVoiceMessage = Boolean(msg.voice);

  if (!isVoiceMessage && !initialText) return;

  // 2. Comandos públicos de ayuda y vinculación (/start, /ayuda, /vincular FV-XXXXXX)
  if (!isVoiceMessage) {
    if (initialText.toLowerCase().startsWith('/start') || initialText.toLowerCase().startsWith('/ayuda')) {
      await provider.sendMessage(
        msg.chatId,
        [
          'Hola, soy el asistente de FullVentasVenezuela.',
          'Para vincular tu cuenta:',
          '1. Abre la app FullVentasVenezuela → Perfil → Asistente IA (Telegram).',
          '2. Genera un código temporal (FV-XXXXXX).',
          '3. Envíame: /vincular FV-XXXXXX',
        ].join('\n')
      );
      return;
    }

    const linkMatch = initialText.match(/^\/vincular\s+(FV-[A-Z0-9]{6})$/i);
    if (linkMatch) {
      try {
        const res = await repo.vincularCanalConCodigo({
          canal: msg.canal,
          externalUserId: msg.externalUserId,
          externalUsername: msg.externalUsername,
          codigo: linkMatch[1].toUpperCase(),
        });
        await provider.sendMessage(
          msg.chatId,
          `Canal vinculado con éxito a ${res.empresa_nombre} (rol: ${res.rol}). Ya puedes consultar stock o registrar operaciones por texto o nota de voz con confirmación.`
        );
      } catch (e: unknown) {
        await provider.sendMessage(
          msg.chatId,
          e instanceof Error ? e.message : 'No se pudo vincular el canal.'
        );
      }
      return;
    }
  }

  // 3. Exigir identidad verificada y tenant activo ANTES de descargar voz o consumir IA
  const ctx = await repo.resolverCanalActivo(msg.canal, msg.externalUserId);
  if (!ctx) {
    await provider.sendMessage(
      msg.chatId,
      'Tu cuenta de Telegram no está vinculada a ninguna empresa activa. Genera un código en la app y envía /vincular FV-XXXXXX.'
    );
    return;
  }

  // 4. Idempotencia y prevención de replay por provider_message_id
  const esNuevo = await repo.registrarMensajeSiNuevo({
    ctx,
    canal: msg.canal,
    providerMessageId: msg.providerMessageId,
    textoResumido: isVoiceMessage ? '[nota de voz]' : initialText,
  });
  if (!esNuevo) return;

  // 5. Procesamiento seguro de notas de voz (validación + cuota de voz + descarga + Whisper STT)
  let rawText = initialText;
  let quotaAlreadyConsumed = false;

  if (msg.voice) {
    const check = validarNotaDeVoz(msg.voice);
    if (!check.ok) {
      await replyToUser(deps, msg.chatId, check.reason, { speak: false });
      return;
    }

    if (!deps.whisperUrl && !deps.transcribeFn) {
      await provider.sendMessage(
        msg.chatId,
        'Las notas de voz se activan al conectar Whisper (WHISPER_URL). Por ahora envía tu comando por texto.'
      );
      return;
    }

    if (!provider.downloadVoiceFile) {
      await provider.sendMessage(
        msg.chatId,
        'Este canal aún no soporta descarga de notas de voz. Envía tu comando por texto.'
      );
      return;
    }

    // Validar permiso `permite_ia_voz` y cuota mensual en servidor ANTES de descargar/transcribir
    try {
      await repo.consumirCuotaIa(ctx.empresa_id, 'bot_voz');
      quotaAlreadyConsumed = true;
    } catch (e: unknown) {
      await provider.sendMessage(
        msg.chatId,
        e instanceof Error ? e.message : 'Tu plan actual no incluye notas de voz con IA.'
      );
      return;
    }

    let downloaded: { buffer: Uint8Array; mimeType: string };
    try {
      downloaded = await provider.downloadVoiceFile(msg.voice.fileId, MAX_VOICE_BYTES);
    } catch (e: unknown) {
      await provider.sendMessage(
        msg.chatId,
        e instanceof Error ? e.message : 'No se pudo descargar la nota de voz.'
      );
      return;
    }

    // Cargar nombres de productos y depósitos del propio tenant como hotwords (aislado por empresa)
    let tenantHotwords = '';
    try {
      const snap = await repo.obtenerCatalogoTenant(ctx);
      tenantHotwords = [
        ...snap.productos.slice(0, 35).map((p) => p.nombre),
        ...snap.depositos.slice(0, 10).map((d) => d.nombre),
      ].join(', ');
    } catch {
      tenantHotwords = '';
    }

    const transcribe = deps.transcribeFn ?? transcribirAudioWhisper;
    const stt = await transcribe({
      whisperUrl: deps.whisperUrl || '',
      audioBuffer: downloaded.buffer,
      mimeType: downloaded.mimeType || msg.voice.mimeType,
      hotwords: tenantHotwords || undefined,
    });

    if (!stt.ok) {
      await replyToUser(deps, msg.chatId, stt.error, { speak: true });
      return;
    }

    rawText = stt.text.trim();
    if (!rawText) {
      await replyToUser(
        deps,
        msg.chatId,
        'No logré entender la nota de voz. Repite tu mensaje o escríbelo por texto.',
        { speak: true }
      );
      return;
    }
  }

  // 6. Confirmación / cancelación textual (o dictada por voz) para la última acción pendiente
  const normalizedConfirm = rawText
    .toUpperCase()
    .replace(/[¡!¿?.,;:]/g, '')
    .trim();

  if (normalizedConfirm === 'CONFIRMAR' || normalizedConfirm === 'SI' || normalizedConfirm === 'SÍ') {
    const pending = await repo.obtenerAccionPendienteReciente(ctx.canal_usuario_id);
    if (!pending) {
      await replyToUser(deps, msg.chatId, 'No tienes ninguna operación pendiente por confirmar.', {
        speak: isVoiceMessage,
      });
      return;
    }
    try {
      await repo.ejecutarAccionConfirmada({
        accionId: pending.id,
        canal: msg.canal,
        externalUserId: msg.externalUserId,
      });
      await replyToUser(
        deps,
        msg.chatId,
        'Operación confirmada y aplicada correctamente en el servidor.',
        { speak: isVoiceMessage }
      );
    } catch (e: unknown) {
      await replyToUser(
        deps,
        msg.chatId,
        `Operación rechazada: ${e instanceof Error ? e.message : 'Error en servidor.'}`,
        { speak: isVoiceMessage }
      );
    }
    return;
  }

  if (normalizedConfirm === 'CANCELAR' || normalizedConfirm === 'NO') {
    const pending = await repo.obtenerAccionPendienteReciente(ctx.canal_usuario_id);
    if (pending) {
      await repo.cancelarAccionPendiente(pending.id);
      await replyToUser(deps, msg.chatId, 'Operación cancelada. No se modificó el inventario.', {
        speak: isVoiceMessage,
      });
    } else {
      await replyToUser(deps, msg.chatId, 'No hay operaciones pendientes por cancelar.', {
        speak: isVoiceMessage,
      });
    }
    return;
  }

  // 7. Validar suscripción y consumir cuota mensual de IA en servidor (si entró por texto)
  if (!quotaAlreadyConsumed) {
    try {
      await repo.consumirCuotaIa(ctx.empresa_id, 'bot_mensajes');
    } catch (e: unknown) {
      await provider.sendMessage(
        msg.chatId,
        e instanceof Error ? e.message : 'No tienes cuota de IA disponible en tu plan actual.'
      );
      return;
    }
  }

  // 8. Interpretación estructurada con Ollama (sin SQL ni credenciales)
  const interpreted = await interpreter.interpret(rawText);
  if (!interpreted.ok) {
    await replyToUser(deps, msg.chatId, interpreted.error, { speak: isVoiceMessage });
    return;
  }

  const intent = interpreted.intent;
  if (intent.intent === 'unknown') {
    const prefix = isVoiceMessage ? `Escuché: "${rawText}". ` : '';
    await replyToUser(
      deps,
      msg.chatId,
      `${prefix}No logré identificar una operación de inventario o venta. Ejemplo: "Entraron 2 bultos de harina pan" o "Stock de harina".`,
      { speak: isVoiceMessage }
    );
    return;
  }

  const catalogo = await repo.obtenerCatalogoTenant(ctx);

  // 9. Consulta de stock (solo lectura, sin mutación)
  if (intent.intent === 'stock_query') {
    if (!intent.product_query) {
      await replyToUser(
        deps,
        msg.chatId,
        'Indica el nombre o SKU del producto para consultar su stock.',
        { speak: isVoiceMessage }
      );
      return;
    }
    const prodRes = resolverProducto(intent.product_query, catalogo.productos);
    if (prodRes.status === 'not_found') {
      await replyToUser(
        deps,
        msg.chatId,
        `No encontré "${intent.product_query}" en tu catálogo.`,
        { speak: isVoiceMessage }
      );
      return;
    }
    if (prodRes.status === 'ambiguous') {
      const lista = prodRes.candidates.map((p) => `- ${p.nombre}`).join('\n');
      await replyToUser(deps, msg.chatId, `Varios productos coinciden:\n${lista}`, {
        speak: isVoiceMessage,
      });
      return;
    }
    const prod = prodRes.item;
    const stocksProd = catalogo.stocks.filter((s) => s.producto_id === prod.id);
    const depMap = new Map(catalogo.depositos.map((d) => [d.id, d.nombre]));
    const detalle =
      stocksProd.length === 0
        ? `0 ${prod.unidad_medida} (sin existencias registradas).`
        : stocksProd
            .map((s) => `- ${depMap.get(s.deposito_id) || 'Depósito'}: ${s.cantidad} ${prod.unidad_medida}`)
            .join('\n');

    await replyToUser(deps, msg.chatId, `Stock de ${prod.nombre}:\n${detalle}`, {
      speak: isVoiceMessage,
    });
    return;
  }

  // 10. Resolución determinista + solicitud de confirmación explícita (jamás mutar sin confirmar)
  const resolved = resolverMutacionCompleta({
    intent,
    empresaNombre: ctx.empresa_nombre,
    moneda: ctx.moneda_principal,
    tasaVigente: catalogo.tasaVigente,
    rol: ctx.rol,
    productos: catalogo.productos,
    presentaciones: catalogo.presentaciones,
    depositos: catalogo.depositos,
    categorias: catalogo.categorias,
  });

  if (!resolved.ok) {
    await replyToUser(deps, msg.chatId, resolved.reply, { speak: isVoiceMessage });
    return;
  }

  const pending = await repo.crearAccionPendiente({
    ctx,
    canal: msg.canal,
    intent: resolved.intent,
    payloadResuelto: resolved.payload,
    resumenLegible: resolved.resumen,
  });

  await replyToUser(deps, msg.chatId, resolved.resumen, {
    speak: isVoiceMessage,
    buttons: {
      confirmData: `confirm:${pending.id}`,
      cancelData: `cancel:${pending.id}`,
    },
  });
}

export function createGatewayServer(deps: GatewayDeps): http.Server {
  const ipLimiter = new FixedWindowRateLimiter(deps.security.rateLimitMaxPerMinute);
  const userLimiter = new FixedWindowRateLimiter(deps.security.rateLimitMaxPerMinute);

  return http.createServer(async (req, res) => {
    applyOwaspHeaders(req, res, deps.security);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url || '/', 'http://localhost');

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/health')) {
      sendJson(res, 200, {
        ok: true,
        status: 'ok',
        service: 'fullventas-bot-gateway',
        aiProvider: deps.aiProviderKind || 'configured',
        voiceEnabled: Boolean(deps.transcribeFn || deps.whisperUrl),
      });
      return;
    }

    if (url.pathname === '/api/telegram/setup' && (req.method === 'GET' || req.method === 'POST')) {
      const authHeader = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization || '';
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
      if (!verifySecretToken(bearer, deps.telegramWebhookSecret)) {
        sendJson(res, 401, { error: 'No autorizado.' });
        return;
      }

      const botToken = (deps.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || '').trim();
      if (!botToken) {
        sendJson(res, 500, { error: 'Falta TELEGRAM_BOT_TOKEN.' });
        return;
      }

      if (req.method === 'GET') {
        try {
          const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/getWebhookInfo`, {
            method: 'GET',
            signal: AbortSignal.timeout(10_000),
          });
          const data = (await tgRes.json().catch(() => ({}))) as {
            ok?: boolean;
            result?: {
              url?: string;
              pending_update_count?: number;
              last_error_message?: string;
            };
          };
          sendJson(res, 200, {
            ok: Boolean(data.ok),
            url: data.result?.url || '',
            pendingUpdateCount: data.result?.pending_update_count ?? 0,
            lastErrorMessage: data.result?.last_error_message ?? null,
          });
        } catch {
          sendJson(res, 502, { error: 'No se pudo consultar Telegram.' });
        }
        return;
      }

      const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host || '';
      const explicitBase = (deps.botBaseUrl || process.env.BOT_BASE_URL || '')
        .trim()
        .replace(/\/+$/, '');
      const baseUrl = explicitBase || (host ? `https://${host}` : '');

      if (!baseUrl.startsWith('https://')) {
        sendJson(res, 400, {
          error: 'El webhook de Telegram requiere una URL pública HTTPS (ej. https://bot.fullventasvenezuela.com).',
        });
        return;
      }

      const webhookUrl = `${baseUrl}/api/telegram/webhook`;
      try {
        const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10_000),
          body: JSON.stringify({
            url: webhookUrl,
            secret_token: deps.telegramWebhookSecret,
            allowed_updates: ['message', 'callback_query'],
          }),
        });
        const data = (await tgRes.json().catch(() => ({}))) as {
          ok?: boolean;
          description?: string;
        };
        if (!tgRes.ok || !data.ok) {
          sendJson(res, 502, { ok: false, error: data.description || `Telegram HTTP ${tgRes.status}` });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          webhookUrl,
          message: 'Webhook HTTPS del bot de inventario registrado en Telegram correctamente.',
        });
      } catch {
        sendJson(res, 502, { error: 'No se pudo registrar el webhook en Telegram.' });
      }
      return;
    }

    if (
      req.method === 'POST' &&
      (url.pathname === '/webhooks/telegram' || url.pathname === '/api/telegram/webhook')
    ) {
      const ip = req.socket.remoteAddress || 'unknown';
      if (!ipLimiter.allow(`ip:${ip}`)) {
        sendJson(res, 429, { error: 'Demasiadas solicitudes.' });
        return;
      }

      const secretHeader = req.headers['x-telegram-bot-api-secret-token'];
      const secretVal = Array.isArray(secretHeader) ? secretHeader[0] : secretHeader;
      if (!verifySecretToken(secretVal, deps.telegramWebhookSecret)) {
        sendJson(res, 401, { error: 'No autorizado.' });
        return;
      }

      let payload: unknown;
      try {
        payload = await readJsonBody(req, deps.security.maxBodyBytes);
      } catch (e: unknown) {
        if (e instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: 'Payload demasiado grande.' });
          return;
        }
        sendJson(res, 400, { error: 'JSON inválido.' });
        return;
      }

      const parsed = parseTelegramUpdate(payload);
      if (!parsed) {
        sendJson(res, 200, { ok: true, ignored: true });
        return;
      }

      if (!userLimiter.allow(`tg:${parsed.externalUserId}`)) {
        sendJson(res, 429, { error: 'Límite de mensajes por minuto excedido.' });
        return;
      }

      try {
        await handleIncomingMessage(parsed, deps);
        sendJson(res, 200, { ok: true });
      } catch (err: unknown) {
        const detail = err instanceof Error ? err.message : 'Error interno';
        console.error(`[bot-gateway] Error procesando update: ${detail}`);
        // Error genérico sin filtrar stack trace ni secretos
        sendJson(res, 500, { error: 'Error interno procesando mensaje.' });
      }
      return;
    }

    sendJson(res, 404, { error: 'Ruta no encontrada.' });
  });
}
