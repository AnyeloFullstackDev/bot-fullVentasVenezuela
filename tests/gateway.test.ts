import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAiRuntimeFromEnv,
  createGeminiTranscribeFn,
  createGroqTranscribeFn,
  GeminiInterpreter,
  GroqInterpreter,
  resolveGeminiEndpoint,
} from '../src/ai/cloudInterpreter.ts';
import { POST as vercelWebhookPost } from '../api/telegram/webhook.ts';
import { GET as vercelSetupGet } from '../api/telegram/setup.ts';
import { validarIntencionEstructurada } from '../src/ai/intentSchema.ts';
import { extractJsonFromModelOutput } from '../src/ai/ollamaClient.ts';
import { resolverMutacionCompleta, resolverPresentacion, resolverProducto } from '../src/domain/resolver.ts';
import { createGatewayServer, handleIncomingMessage } from '../src/server.ts';
import {
  ejecutarSyncTasasBcv,
  parseBdvTasasJson,
  type BcvRatesRepository,
} from '../src/jobs/bcvRatesCron.ts';
import { prepararTextoParaVoz, validarNotaDeVoz } from '../src/voice/voicePipeline.ts';
import type { MessagingProvider } from '../src/providers/types.ts';
import type { GatewayRepository } from '../src/supabase/gatewayClient.ts';

test('intentSchema rechaza cantidades negativas, cero, infinitas o enormes y descarta campos privilegiados', () => {
  assert.equal(validarIntencionEstructurada({ intent: 'inventory_inbound', product_query: 'harina', quantity: -2 }).ok, false);
  assert.equal(validarIntencionEstructurada({ intent: 'inventory_inbound', product_query: 'harina', quantity: 0 }).ok, false);
  assert.equal(validarIntencionEstructurada({ intent: 'inventory_inbound', product_query: 'harina', quantity: Infinity }).ok, false);
  assert.equal(validarIntencionEstructurada({ intent: 'inventory_inbound', product_query: 'harina', quantity: 9999999 }).ok, false);
  assert.equal(validarIntencionEstructurada({ intent: 'drop_table', product_query: 'x', quantity: 1 }).ok, false);

  // Aunque el LLM intente inyectar empresa_id, product_id o factor, se descartan
  const res = validarIntencionEstructurada({
    intent: 'inventory_inbound',
    product_query: 'harina pan',
    quantity: 2,
    presentation_query: 'bulto',
    empresa_id: 'empresa_atacante',
    product_id: 'prod_falso',
    factor: 999,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal('empresa_id' in res.value, false);
    assert.equal('product_id' in res.value, false);
    assert.equal('factor' in res.value, false);
    assert.equal(res.value.quantity, 2);
  }
});

test('extractJsonFromModelOutput limpia bloques markdown y etiquetas <think>', () => {
  const fenced = '<think>razonamiento</think>\n```json\n{"intent":"stock_query","product_query":"Harina pan","quantity":null}\n```';
  const parsed = extractJsonFromModelOutput(fenced) as Record<string, unknown>;
  assert.equal(parsed.intent, 'stock_query');
  assert.equal(parsed.product_query, 'Harina pan');
});

test('resolverProducto y resolverPresentacion detectan ambigüedad y no inventan factores', () => {
  const catalogo = [
    { id: 'p1', nombre: 'Harina PAN Amarilla', sku: 'HAR-1', unidad_medida: 'UND', precio_base: 1.5, costo_base: 1.0 },
    { id: 'p2', nombre: 'Harina PAN Blanca', sku: 'HAR-2', unidad_medida: 'UND', precio_base: 1.5, costo_base: 1.0 },
  ];

  const amb = resolverProducto('harina pan', catalogo);
  assert.equal(amb.status, 'ambiguous');

  const exactSku = resolverProducto('HAR-2', catalogo);
  assert.equal(exactSku.status, 'resolved');

  // Presentación inexistente no inventa factor
  const presMissing = resolverPresentacion('bulto', 'UND', []);
  assert.equal(presMissing.status, 'not_found');

  const presOk = resolverPresentacion('bulto', 'UND', [
    { id: 'pr1', producto_id: 'p1', nombre: 'Bulto x 12', factor_conversion: 12, precio_venta: 17.5 },
  ]);
  assert.equal(presOk.status, 'resolved');

  // Sinónimos de la propia unidad base (KG <-> kilos) resuelven a unidad base (null);
  // pero NO inventa conversión si el producto está en UND y piden kilos
  const kgBase = resolverPresentacion('kilos', 'KG', []);
  assert.equal(kgBase.status, 'resolved');
  if (kgBase.status === 'resolved') assert.equal(kgBase.item, null);

  const undConKilos = resolverPresentacion('kilos', 'UND', []);
  assert.equal(undConKilos.status, 'not_found');
});

test('resolverMutacionCompleta bloquea ajustes para operadores y construye resumen con conversión real', () => {
  const productos = [
    { id: 'p1', nombre: 'Harina PAN', sku: 'HAR-1', unidad_medida: 'UND', precio_base: 1.5, costo_base: 1.0 },
  ];
  const presentaciones = [
    { id: 'pr1', producto_id: 'p1', nombre: 'Bulto x 12', factor_conversion: 12, precio_venta: 17.5 },
  ];
  const depositos = [{ id: 'd1', nombre: 'Depósito General', codigo: 'DEP-01' }];

  const blocked = resolverMutacionCompleta({
    intent: {
      intent: 'inventory_adjust_positive',
      product_query: 'Harina PAN',
      quantity: 5,
      presentation_query: null,
      deposit_query: null,
      destination_deposit_query: null,
      payment_method: null,
      unit_of_measure: null,
      price: null,
      cost: null,
      sku: null,
      category_query: null,
      notes: null,
    },
    empresaNombre: 'Empresa Test',
    moneda: 'USD',
    tasaVigente: 55,
    rol: 'operador',
    productos,
    presentaciones,
    depositos,
  });
  assert.equal(blocked.ok, false);

  const okRes = resolverMutacionCompleta({
    intent: {
      intent: 'inventory_inbound',
      product_query: 'Harina PAN',
      quantity: 2,
      presentation_query: 'bulto',
      deposit_query: null,
      destination_deposit_query: null,
      payment_method: null,
      unit_of_measure: null,
      price: null,
      cost: null,
      sku: null,
      category_query: null,
      notes: null,
    },
    empresaNombre: 'Empresa Test',
    moneda: 'USD',
    tasaVigente: 55,
    rol: 'operador',
    productos,
    presentaciones,
    depositos,
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.match(okRes.resumen, /= 24 UND/);
    assert.equal(okRes.payload.presentacion_id, 'pr1');
  }
});

test('validarNotaDeVoz rechaza formatos inválidos, duración > 60s y tamaño > 5MB', () => {
  assert.equal(validarNotaDeVoz({ mimeType: 'application/exe', durationSec: 5, fileSizeBytes: 1000 }).ok, false);
  assert.equal(validarNotaDeVoz({ mimeType: 'audio/ogg', durationSec: 90, fileSizeBytes: 1000 }).ok, false);
  assert.equal(validarNotaDeVoz({ mimeType: 'audio/ogg', durationSec: 10, fileSizeBytes: 6 * 1024 * 1024 }).ok, false);
  assert.equal(validarNotaDeVoz({ mimeType: 'audio/ogg', durationSec: 12, fileSizeBytes: 40_000 }).ok, true);
});

test('HTTP security: cabeceras OWASP, rechazo sin secreto webhook, 413 payload grande y sin commit sin confirmación', async () => {
  const sentMessages: string[] = [];
  let executedMutations = 0;

  const mockProvider: MessagingProvider = {
    canal: 'telegram',
    async sendMessage(_chatId, text) {
      sentMessages.push(text);
    },
  };

  const mockRepo: GatewayRepository = {
    async vincularCanalConCodigo() {
      return { empresa_nombre: 'Demo', rol: 'admin' };
    },
    async resolverCanalActivo() {
      return {
        canal_usuario_id: 'c1',
        empresa_id: 'e1',
        empresa_nombre: 'Empresa Demo',
        moneda_principal: 'USD',
        user_id: 'u1',
        rol: 'admin',
      };
    },
    async registrarMensajeSiNuevo() {
      return true;
    },
    async consumirCuotaIa() {
      return { restante: 299, limite: 300 };
    },
    async obtenerCatalogoTenant() {
      return {
        productos: [{ id: 'p1', nombre: 'Harina PAN', sku: 'HAR-1', unidad_medida: 'UND', precio_base: 1.5, costo_base: 1 }],
        presentaciones: [{ id: 'pr1', producto_id: 'p1', nombre: 'Bulto x 12', factor_conversion: 12, precio_venta: 17.5 }],
        depositos: [{ id: 'd1', nombre: 'Depósito General', codigo: 'DEP-01' }],
        categorias: [],
        stocks: [],
        tasaVigente: 55,
      };
    },
    async crearAccionPendiente(p) {
      return { id: 'acc-1', intent: p.intent, resumen_legible: p.resumenLegible };
    },
    async obtenerAccionPendienteReciente() {
      return null;
    },
    async cancelarAccionPendiente() {},
    async ejecutarAccionConfirmada() {
      executedMutations += 1;
      return { ok: true };
    },
  };

  const server = createGatewayServer({
    repo: mockRepo,
    provider: mockProvider,
    interpreter: {
      async interpret() {
        return {
          ok: true,
          intent: {
            intent: 'inventory_inbound',
            product_query: 'Harina PAN',
            quantity: 1,
            presentation_query: 'bulto',
            deposit_query: null,
            destination_deposit_query: null,
            payment_method: null,
            unit_of_measure: null,
            price: null,
            cost: null,
            sku: null,
            category_query: null,
            notes: null,
          },
        };
      },
    },
    telegramWebhookSecret: 'secreto-super-fuerte-123',
    security: {
      isProduction: false,
      corsAllowedOrigins: ['https://app.fullventas.test'],
      maxBodyBytes: 1024,
      rateLimitMaxPerMinute: 10,
    },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Health check con cabeceras OWASP
    const health = await fetch(`${base}/health`, {
      headers: { Origin: 'https://app.fullventas.test' },
    });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.equal(health.headers.get('x-powered-by'), null);
    assert.equal(health.headers.get('access-control-allow-origin'), 'https://app.fullventas.test');

    // 2. Webhook sin secreto -> 401
    const unauth = await fetch(`${base}/webhooks/telegram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(unauth.status, 401);

    // 3. Payload > 1024 bytes -> 413
    const tooLarge = await fetch(`${base}/webhooks/telegram`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telegram-bot-api-secret-token': 'secreto-super-fuerte-123',
      },
      body: JSON.stringify({ pad: 'a'.repeat(2000) }),
    });
    assert.equal(tooLarge.status, 413);

    // 4. Mensaje válido propone confirmación pero NO ejecuta mutación sin confirmación explícita
    const valid = await fetch(`${base}/webhooks/telegram`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-telegram-bot-api-secret-token': 'secreto-super-fuerte-123',
      },
      body: JSON.stringify({
        update_id: 101,
        message: {
          message_id: 5,
          from: { id: 12345, username: 'owner_test' },
          chat: { id: 12345 },
          text: 'Entró 1 bulto de harina pan',
        },
      }),
    });
    assert.equal(valid.status, 200);
    assert.equal(executedMutations, 0);
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0], /Confirma esta operación/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Flujo de voz STT + TTS exige cuota bot_voz, responde con audio y mantiene confirmación obligatoria', async () => {
  const spoken = prepararTextoParaVoz('Stock:\n- Depósito 1: 10 UND');
  assert.match(spoken, /Depósito 1: 10 UND/);
  assert.equal(spoken.includes('\n'), false);

  let cuotaMetricaUsada: string | undefined;
  let downloadedCalls = 0;
  let executedMutations = 0;
  const sentVoices: { caption?: string; hasButtons: boolean; bytes: number }[] = [];
  const sentTexts: string[] = [];

  const mockRepo: GatewayRepository = {
    vincularCanalConCodigo: async () => ({ empresa_nombre: 'Omagon', rol: 'admin' }),
    resolverCanalActivo: async (_c, extId) =>
      extId === '777'
        ? {
            canal_usuario_id: 'cu-777',
            empresa_id: 'emp-1',
            empresa_nombre: 'Omagon',
            moneda_principal: 'USD',
            user_id: 'usr-1',
            rol: 'admin',
          }
        : null,
    registrarMensajeSiNuevo: async () => true,
    consumirCuotaIa: async (_emp, metrica) => {
      cuotaMetricaUsada = metrica;
      return { restante: 100, limite: 1500 };
    },
    obtenerCatalogoTenant: async () => ({
      productos: [
        { id: 'p1', nombre: 'Harina PAN', sku: 'HAR-1', unidad_medida: 'UND', precio_base: 1.5, costo_base: 1.0 },
      ],
      presentaciones: [
        { id: 'pr1', producto_id: 'p1', nombre: 'Bulto', factor_conversion: 12, precio_venta: 18 },
      ],
      depositos: [{ id: 'd1', nombre: 'Depósito Principal', codigo: 'DEP-01' }],
      categorias: [],
      stocks: [{ producto_id: 'p1', deposito_id: 'd1', cantidad: 24 }],
      tasaVigente: 40,
    }),
    crearAccionPendiente: async ({ resumenLegible }) => ({
      id: 'acc-voz-1',
      intent: 'inventory_inbound',
      resumen_legible: resumenLegible,
    }),
    obtenerAccionPendienteReciente: async () => null,
    cancelarAccionPendiente: async () => {},
    ejecutarAccionConfirmada: async () => {
      executedMutations += 1;
      return { ok: true };
    },
  };

  const mockProvider: MessagingProvider = {
    canal: 'telegram',
    sendMessage: async (_chatId, text) => {
      sentTexts.push(text);
    },
    downloadVoiceFile: async () => {
      downloadedCalls += 1;
      return { buffer: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/ogg' };
    },
    sendVoice: async (_chatId, audioBuffer, _mimeType, caption, buttons) => {
      sentVoices.push({
        caption,
        hasButtons: Boolean(buttons),
        bytes: audioBuffer.byteLength,
      });
    },
  };

  const deps = {
    repo: mockRepo,
    provider: mockProvider,
    interpreter: {
      interpret: async () => ({
        ok: true as const,
        intent: {
          intent: 'inventory_inbound' as const,
          product_query: 'Harina PAN',
          quantity: 1,
          presentation_query: 'Bulto',
          deposit_query: null,
          destination_deposit_query: null,
          payment_method: null,
          unit_of_measure: null,
          price: null,
          cost: null,
          sku: null,
          category_query: null,
          notes: null,
        },
      }),
    },
    telegramWebhookSecret: 'dev',
    whisperUrl: 'http://127.0.0.1:8090',
    piperTtsUrl: 'http://127.0.0.1:8090',
    transcribeFn: async () => ({ ok: true as const, text: 'Entró 1 bulto de Harina PAN' }),
    synthesizeFn: async () => ({
      ok: true as const,
      audioBuffer: new Uint8Array([9, 8, 7]),
      mimeType: 'audio/ogg',
    }),
    security: {
      isProduction: false,
      corsAllowedOrigins: [],
      maxBodyBytes: 64 * 1024,
      rateLimitMaxPerMinute: 30,
    },
  };

  // 1. Usuario NO vinculado envía nota de voz -> NO debe descargar audio ni llamar a Whisper
  await handleIncomingMessage(
    {
      canal: 'telegram',
      providerMessageId: 'v-unauth',
      chatId: '999',
      externalUserId: '999',
      externalUsername: 'intruso',
      text: null,
      callbackData: null,
      callbackQueryId: null,
      voice: { fileId: 'f1', mimeType: 'audio/ogg', durationSec: 4, fileSizeBytes: 5000 },
    },
    deps
  );
  assert.equal(downloadedCalls, 0);
  assert.equal(sentTexts.length, 1);
  assert.match(sentTexts[0], /no está vinculada/i);

  // 2. Usuario vinculado envía nota de voz -> consume cuota bot_voz, responde con audio + botones y NO ejecuta sin confirmación
  await handleIncomingMessage(
    {
      canal: 'telegram',
      providerMessageId: 'v-ok-1',
      chatId: '777',
      externalUserId: '777',
      externalUsername: 'owner',
      text: null,
      callbackData: null,
      callbackQueryId: null,
      voice: { fileId: 'f2', mimeType: 'audio/ogg', durationSec: 5, fileSizeBytes: 8000 },
    },
    deps
  );
  assert.equal(cuotaMetricaUsada, 'bot_voz');
  assert.equal(downloadedCalls, 1);
  assert.equal(executedMutations, 0);
  assert.equal(sentVoices.length, 1);
  assert.equal(sentVoices[0].hasButtons, true);
  assert.equal(sentVoices[0].bytes, 3);
  assert.match(sentVoices[0].caption || '', /Confirma esta operación/);
});

test('create_product exige rol admin, precio, evita duplicados y propone confirmación con stock inicial', () => {
  const productos = [
    { id: 'p1', nombre: 'Harina PAN', sku: 'HAR-1', unidad_medida: 'UND', precio_base: 1.5, costo_base: 1.0 },
  ];
  const depositos = [{ id: 'd1', nombre: 'Depósito Principal', codigo: 'DEP-01' }];
  const categorias = [{ id: 'cat-1', nombre: 'Víveres' }];

  const baseIntent = {
    intent: 'create_product' as const,
    product_query: 'Arroz Mary',
    quantity: 10,
    presentation_query: null,
    deposit_query: null,
    destination_deposit_query: null,
    payment_method: null,
    unit_of_measure: 'KG',
    price: 2.5,
    cost: 1.8,
    sku: 'ARR-01',
    category_query: 'Víveres',
    notes: null,
  };

  // Operador bloqueado
  const opBlocked = resolverMutacionCompleta({
    intent: baseIntent,
    empresaNombre: 'Omagon',
    moneda: 'USD',
    tasaVigente: 40,
    rol: 'operador',
    productos,
    presentaciones: [],
    depositos,
    categorias,
  });
  assert.equal(opBlocked.ok, false);
  if (!opBlocked.ok) assert.match(opBlocked.reply, /administrador/i);

  // Sin precio pide aclaración
  const noPrice = resolverMutacionCompleta({
    intent: { ...baseIntent, price: null },
    empresaNombre: 'Omagon',
    moneda: 'USD',
    tasaVigente: 40,
    rol: 'admin',
    productos,
    presentaciones: [],
    depositos,
    categorias,
  });
  assert.equal(noPrice.ok, false);
  if (!noPrice.ok) assert.match(noPrice.reply, /precio/i);

  // Duplicado por nombre
  const dup = resolverMutacionCompleta({
    intent: { ...baseIntent, product_query: 'harina pan' },
    empresaNombre: 'Omagon',
    moneda: 'USD',
    tasaVigente: 40,
    rol: 'admin',
    productos,
    presentaciones: [],
    depositos,
    categorias,
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.match(dup.reply, /ya existe/i);

  // Admin válido con categoría y stock inicial
  const ok = resolverMutacionCompleta({
    intent: baseIntent,
    empresaNombre: 'Omagon',
    moneda: 'USD',
    tasaVigente: 40,
    rol: 'admin',
    productos,
    presentaciones: [],
    depositos,
    categorias,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.intent, 'create_product');
    assert.equal(ok.payload.nombre, 'Arroz Mary');
    assert.equal(ok.payload.precio_base, 2.5);
    assert.equal(ok.payload.costo_base, 1.8);
    assert.equal(ok.payload.categoria_id, 'cat-1');
    assert.equal(ok.payload.cantidad_inicial, 10);
    assert.equal(ok.payload.deposito_destino_id, 'd1');
    assert.match(ok.resumen, /Crear producto nuevo/);
    assert.match(ok.resumen, /Arroz Mary/);
    assert.match(ok.resumen, /10 KG en Depósito Principal/);
  }
});

test('parseBdvTasasJson extrae BCV dolares y euros del JSON real de BDV y rechaza corruptos', () => {
  const sample = {
    petro: { compra: '1.446,25000000 Bs', venta: '1.446,25000000 Bs' },
    mesacambio: {
      bcv: { dolares: '939.3233', euros: '1014.0371' },
      bdv: { dolares: '939.3233', euros: '1014.0371' },
    },
    menudeo: { compra: { dolares: '939.3223', euros: '1014.0370' } },
    idi: '4,59230235',
  };

  const parsed = parseBdvTasasJson(sample);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.data.tasaUsd, 939.3233);
    assert.equal(parsed.data.tasaEur, 1014.0371);
  }

  assert.equal(parseBdvTasasJson({ mesacambio: { bcv: { dolares: '0' } } }).ok, false);
  assert.equal(parseBdvTasasJson({ mesacambio: {} }).ok, false);
});

test('ejecutarSyncTasasBcv actualiza tasas cuando BDV responde y avisa por Telegram al admin si falla', async () => {
  const sentAlerts: { chatId: string; text: string }[] = [];
  const registeredAlerts: string[] = [];
  let appliedUsd = 0;

  const mockRepo: BcvRatesRepository = {
    aplicarTasaBcvDiaria: async ({ tasaUsd }) => {
      appliedUsd = tasaUsd;
      return { empresas_actualizadas: 2 };
    },
    registrarErrorSyncTasaBcv: async () => {},
    obtenerDestinatariosAlertaTasaBcv: async () => [
      {
        empresa_id: 'emp-1',
        empresa_nombre: 'Omagon',
        external_user_id: '555001',
        canal: 'telegram',
      },
    ],
    registrarAlertaTasaBcvEnviada: async ({ empresaId }) => {
      registeredAlerts.push(empresaId);
    },
  };

  const mockProvider = {
    sendMessage: async (chatId: string, text: string) => {
      sentAlerts.push({ chatId, text });
    },
  };

  // 1. Caso exitoso
  const okRes = await ejecutarSyncTasasBcv({
    repo: mockRepo,
    provider: mockProvider,
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          mesacambio: { bcv: { dolares: '939.3233', euros: '1014.0371' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
  });
  assert.equal(okRes.ok, true);
  assert.equal(appliedUsd, 939.3233);
  assert.equal(sentAlerts.length, 0);

  // 2. Caso fallo -> alerta enviada a Telegram del dueño/admin con instrucción manual
  const failRes = await ejecutarSyncTasasBcv({
    repo: mockRepo,
    provider: mockProvider,
    notifyOnFailure: true,
    fetchFn: async () => new Response('Service Unavailable', { status: 503 }),
  });
  assert.equal(failRes.ok, false);
  assert.equal(sentAlerts.length, 1);
  assert.equal(sentAlerts[0].chatId, '555001');
  assert.match(sentAlerts[0].text, /Omagon/);
  assert.match(sentAlerts[0].text, /actualiza la tasa manualmente/i);
  assert.deepEqual(registeredAlerts, ['emp-1']);
});

test('GroqInterpreter valida intención estructurada, descarta campos inyectados y rechaza salida inválida', async () => {
  const groq = new GroqInterpreter({
    apiKey: 'gsk_test_fake',
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  intent: 'sale',
                  product_query: 'harina pan',
                  quantity: 3,
                  payment_method: 'PAGO_MOVIL',
                  empresa_id: 'attacker_tenant',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
  });

  const okRes = await groq.interpret('vendí 3 harina pan por pago móvil');
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.intent.intent, 'sale');
    assert.equal(okRes.intent.quantity, 3);
    assert.equal(okRes.intent.payment_method, 'PAGO_MOVIL');
    assert.equal('empresa_id' in okRes.intent, false);
  }

  const groqBad = new GroqInterpreter({
    apiKey: 'gsk_test_fake',
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ intent: 'drop_database' }) } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
  });
  const badRes = await groqBad.interpret('borra todo');
  assert.equal(badRes.ok, false);
});

test('GeminiInterpreter interpreta intención JSON válida con gemini-3.5-flash-lite en AI Studio/Vertex y transcribe audio', async () => {
  const studioEp = resolveGeminiEndpoint('AQ.fake_aistudio_key', 'gemini-3.5-flash-lite');
  assert.match(studioEp.url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(studioEp.headers['x-goog-api-key'], 'AQ.fake_aistudio_key');

  const vertexEp = resolveGeminiEndpoint('AQ.fake_vertex_key', 'gemini-3.5-flash-lite', 'vertex');
  assert.match(vertexEp.url, /^https:\/\/aiplatform\.googleapis\.com\/v1\/publishers\/google\/models\/gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(vertexEp.headers['x-goog-api-key'], 'AQ.fake_vertex_key');

  let calledUrl = '';
  const gemini = new GeminiInterpreter({
    apiKey: 'AQ.test_studio_fake',
    fetchFn: async (url) => {
      calledUrl = String(url);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      intent: 'stock_query',
                      product_query: 'arroz mary',
                      quantity: null,
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  const res = await gemini.interpret('cuánto arroz mary queda');
  assert.match(calledUrl, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent/);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.intent.intent, 'stock_query');
    assert.equal(res.intent.product_query, 'arroz mary');
  }

  const stt = createGeminiTranscribeFn({
    apiKey: 'AQ.test_vertex_fake',
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'llegaron 2 bultos de harina pan' }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ),
  });
  const sttRes = await stt({
    whisperUrl: '',
    audioBuffer: new Uint8Array([1, 2, 3, 4]),
    mimeType: 'audio/ogg',
    hotwords: 'Harina PAN, Arroz Mary',
  });
  assert.equal(sttRes.ok, true);
  if (sttRes.ok) {
    assert.equal(sttRes.text, 'llegaron 2 bultos de harina pan');
  }
});

test('createGroqTranscribeFn envía multipart Whisper y maneja errores HTTP con seguridad', async () => {
  let sawFormData = false;
  const sttOk = createGroqTranscribeFn({
    apiKey: 'gsk_test_fake',
    fetchFn: async (_url, init) => {
      sawFormData = init?.body instanceof FormData;
      return new Response(JSON.stringify({ text: 'vendí 5 maltas' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  const ok = await sttOk({
    whisperUrl: '',
    audioBuffer: new Uint8Array([10, 20, 30]),
    mimeType: 'audio/ogg',
    hotwords: 'Malta Polar',
  });
  assert.equal(sawFormData, true);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.text, 'vendí 5 maltas');

  const sttFail = createGroqTranscribeFn({
    apiKey: 'gsk_test_fake',
    fetchFn: async () => new Response('rate limited', { status: 429 }),
  });
  const fail = await sttFail({
    whisperUrl: '',
    audioBuffer: new Uint8Array([10, 20]),
    mimeType: 'audio/ogg',
  });
  assert.equal(fail.ok, false);
});

test('createAiRuntimeFromEnv prioriza groq > gemini > ollama y valida claves explícitas', () => {
  const groqRt = createAiRuntimeFromEnv({ GROQ_API_KEY: 'gsk_123' });
  assert.equal(groqRt.providerKind, 'groq');
  assert.equal(groqRt.voiceEnabled, true);
  assert.equal(typeof groqRt.transcribeFn, 'function');

  const geminiRt = createAiRuntimeFromEnv({ GEMINI_API_KEY: 'AIza_123' });
  assert.equal(geminiRt.providerKind, 'gemini');
  assert.equal(geminiRt.voiceEnabled, true);
  assert.equal(typeof geminiRt.transcribeFn, 'function');

  const ollamaRt = createAiRuntimeFromEnv({});
  assert.equal(ollamaRt.providerKind, 'ollama');
  assert.equal(ollamaRt.voiceEnabled, false);

  assert.throws(() => createAiRuntimeFromEnv({ AI_PROVIDER: 'groq' }), /GROQ_API_KEY/);
  assert.throws(() => createAiRuntimeFromEnv({ AI_PROVIDER: 'gemini' }), /GEMINI_API_KEY/);
});

test('Endpoints Vercel /api/telegram/webhook y /api/telegram/setup exigen secreto válido y aplican cabeceras OWASP', async () => {
  const prevSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  process.env.TELEGRAM_WEBHOOK_SECRET = 'secreto_de_prueba_muy_seguro_12345';

  try {
    // Sin token -> 401
    const unauth = await vercelWebhookPost(
      new Request('https://bot.fullventasvenezuela.com/api/telegram/webhook', {
        method: 'POST',
        body: JSON.stringify({ update_id: 1 }),
      })
    );
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(unauth.headers.get('x-frame-options'), 'DENY');
    assert.match(unauth.headers.get('x-robots-tag') || '', /noindex/);

    // Payload > 64KB -> 413
    const huge = await vercelWebhookPost(
      new Request('https://bot.fullventasvenezuela.com/api/telegram/webhook', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'secreto_de_prueba_muy_seguro_12345' },
        body: 'x'.repeat(70 * 1024),
      })
    );
    assert.equal(huge.status, 413);

    // JSON inválido -> 400
    const badJson = await vercelWebhookPost(
      new Request('https://bot.fullventasvenezuela.com/api/telegram/webhook', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'secreto_de_prueba_muy_seguro_12345' },
        body: '{malformed',
      })
    );
    assert.equal(badJson.status, 400);

    // Setup sin Authorization Bearer -> 401
    const setupUnauth = await vercelSetupGet(
      new Request('https://bot.fullventasvenezuela.com/api/telegram/setup', { method: 'GET' })
    );
    assert.equal(setupUnauth.status, 401);
  } finally {
    if (prevSecret === undefined) {
      delete process.env.TELEGRAM_WEBHOOK_SECRET;
    } else {
      process.env.TELEGRAM_WEBHOOK_SECRET = prevSecret;
    }
  }
});
