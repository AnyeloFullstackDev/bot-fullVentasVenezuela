export const ALLOWED_INTENTS = [
  'inventory_inbound',
  'inventory_outbound',
  'inventory_transfer',
  'inventory_adjust_positive',
  'inventory_adjust_negative',
  'sale',
  'create_product',
  'stock_query',
  'unknown',
] as const;

export type BotIntent = (typeof ALLOWED_INTENTS)[number];

export type StructuredIntent = {
  intent: BotIntent;
  product_query: string | null;
  quantity: number | null;
  presentation_query: string | null;
  deposit_query: string | null;
  destination_deposit_query: string | null;
  payment_method: string | null;
  unit_of_measure: string | null;
  price: number | null;
  cost: number | null;
  sku: string | null;
  category_query: string | null;
  notes: string | null;
};

export const MAX_ALLOWED_QUANTITY = 100_000;
export const MAX_ALLOWED_MONEY = 10_000_000;

export const OLLAMA_INTENT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'intent',
    'product_query',
    'quantity',
    'presentation_query',
    'deposit_query',
    'destination_deposit_query',
    'payment_method',
    'unit_of_measure',
    'price',
    'cost',
    'sku',
    'category_query',
    'notes',
  ],
  properties: {
    intent: { type: 'string', enum: [...ALLOWED_INTENTS] },
    product_query: { type: ['string', 'null'] },
    quantity: { type: ['number', 'null'] },
    presentation_query: { type: ['string', 'null'] },
    deposit_query: { type: ['string', 'null'] },
    destination_deposit_query: { type: ['string', 'null'] },
    payment_method: {
      type: ['string', 'null'],
      enum: [
        'EFECTIVO_USD',
        'EFECTIVO_VES',
        'PAGO_MOVIL',
        'PUNTO_VENTA',
        'ZELLE',
        'TRANSFERENCIA',
        'MIXTO',
        null,
      ],
    },
    unit_of_measure: { type: ['string', 'null'] },
    price: { type: ['number', 'null'] },
    cost: { type: ['number', 'null'] },
    sku: { type: ['string', 'null'] },
    category_query: { type: ['string', 'null'] },
    notes: { type: ['string', 'null'] },
  },
} as const;

const ALLOWED_PAYMENT_METHODS = new Set([
  'EFECTIVO_USD',
  'EFECTIVO_VES',
  'PAGO_MOVIL',
  'PUNTO_VENTA',
  'ZELLE',
  'TRANSFERENCIA',
  'MIXTO',
]);

function sanitizeOptionalString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  // Eliminar caracteres de control y acotar longitud
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

export type ValidationResult =
  | { ok: true; value: StructuredIntent }
  | { ok: false; reason: string };

/**
 * Valida determinísticamente la salida del LLM.
 * Descarta cualquier campo privilegiado (empresa_id, product_id, factor, precio, rol)
 * y exige enum cerrado + cantidad finita positiva dentro de límites.
 */
export function validarIntencionEstructurada(raw: unknown): ValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'La salida del modelo no es un objeto JSON válido.' };
  }

  const obj = raw as Record<string, unknown>;
  const intentRaw = obj.intent;

  if (typeof intentRaw !== 'string' || !(ALLOWED_INTENTS as readonly string[]).includes(intentRaw)) {
    return { ok: false, reason: 'Intención fuera del catálogo permitido.' };
  }

  const intent = intentRaw as BotIntent;
  const product_query = sanitizeOptionalString(obj.product_query, 120);
  const presentation_query = sanitizeOptionalString(obj.presentation_query, 80);
  const deposit_query = sanitizeOptionalString(obj.deposit_query, 80);
  const destination_deposit_query = sanitizeOptionalString(obj.destination_deposit_query, 80);
  const unit_of_measure = sanitizeOptionalString(obj.unit_of_measure, 20);
  const sku = sanitizeOptionalString(obj.sku, 40);
  const category_query = sanitizeOptionalString(obj.category_query, 80);
  const notes = sanitizeOptionalString(obj.notes, 240);

  const paymentRaw = sanitizeOptionalString(obj.payment_method, 30)?.toUpperCase() ?? null;
  const payment_method =
    paymentRaw && ALLOWED_PAYMENT_METHODS.has(paymentRaw) ? paymentRaw : null;

  let price: number | null = null;
  if (obj.price !== null && obj.price !== undefined) {
    if (typeof obj.price !== 'number' || !Number.isFinite(obj.price)) {
      return { ok: false, reason: 'Precio inválido o no finito.' };
    }
    if (obj.price < 0 || obj.price > MAX_ALLOWED_MONEY) {
      return { ok: false, reason: 'El precio debe ser mayor o igual a 0 y dentro de límites válidos.' };
    }
    price = Math.round(obj.price * 100) / 100;
  }

  let cost: number | null = null;
  if (obj.cost !== null && obj.cost !== undefined) {
    if (typeof obj.cost !== 'number' || !Number.isFinite(obj.cost)) {
      return { ok: false, reason: 'Costo inválido o no finito.' };
    }
    if (obj.cost < 0 || obj.cost > MAX_ALLOWED_MONEY) {
      return { ok: false, reason: 'El costo debe ser mayor o igual a 0 y dentro de límites válidos.' };
    }
    cost = Math.round(obj.cost * 100) / 100;
  }

  let quantity: number | null = null;
  if (obj.quantity !== null && obj.quantity !== undefined) {
    if (typeof obj.quantity !== 'number' || !Number.isFinite(obj.quantity)) {
      return { ok: false, reason: 'Cantidad inválida o no finita.' };
    }
    if (obj.quantity <= 0 || obj.quantity > MAX_ALLOWED_QUANTITY) {
      return {
        ok: false,
        reason: `La cantidad debe ser mayor a 0 y menor o igual a ${MAX_ALLOWED_QUANTITY}.`,
      };
    }
    quantity = Math.round(obj.quantity * 10_000) / 10_000;
  }

  const isInventoryMutation =
    intent !== 'stock_query' && intent !== 'unknown' && intent !== 'create_product';
  if (isInventoryMutation) {
    if (!product_query) {
      return { ok: false, reason: 'Falta especificar el producto para la operación.' };
    }
    if (quantity === null) {
      return { ok: false, reason: 'Falta especificar una cantidad válida para la operación.' };
    }
  }

  if (intent === 'create_product' && (!product_query || product_query.length < 2)) {
    return {
      ok: false,
      reason: 'Indica el nombre del producto nuevo (al menos 2 caracteres) para poder crearlo.',
    };
  }

  return {
    ok: true,
    value: {
      intent,
      product_query,
      quantity,
      presentation_query,
      deposit_query,
      destination_deposit_query,
      payment_method,
      unit_of_measure,
      price,
      cost,
      sku,
      category_query,
      notes,
    },
  };
}
