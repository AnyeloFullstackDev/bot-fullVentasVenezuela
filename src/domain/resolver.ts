import type { BotIntent, StructuredIntent } from '../ai/intentSchema.ts';

export type CatalogProduct = {
  id: string;
  nombre: string;
  sku: string | null;
  unidad_medida: string;
  precio_base: number;
  costo_base: number;
};

export type CatalogPresentation = {
  id: string;
  producto_id: string;
  nombre: string;
  factor_conversion: number;
  precio_venta: number | null;
};

export type CatalogDeposit = {
  id: string;
  nombre: string;
  codigo: string | null;
};

export type CatalogCategory = {
  id: string;
  nombre: string;
};

function normalizeText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export type ResolveResult<T> =
  | { status: 'resolved'; item: T }
  | { status: 'not_found' }
  | { status: 'ambiguous'; candidates: T[] };

/**
 * Resuelve un producto contra el catálogo del tenant de forma determinista.
 * Nunca inventa IDs; si hay ambigüedad devuelve los candidatos para pedir aclaración.
 */
export function resolverProducto(
  query: string,
  catalogo: CatalogProduct[]
): ResolveResult<CatalogProduct> {
  const q = normalizeText(query);
  if (!q) return { status: 'not_found' };

  // 1. Coincidencia exacta por SKU
  const exactSku = catalogo.find((p) => p.sku && normalizeText(p.sku) === q);
  if (exactSku) return { status: 'resolved', item: exactSku };

  // 2. Coincidencia exacta por nombre
  const exactName = catalogo.filter((p) => normalizeText(p.nombre) === q);
  if (exactName.length === 1) return { status: 'resolved', item: exactName[0] };
  if (exactName.length > 1) return { status: 'ambiguous', candidates: exactName.slice(0, 5) };

  // 3. Coincidencia parcial por tokens
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
  const partial = catalogo.filter((p) => {
    const haystack = normalizeText(`${p.nombre} ${p.sku ?? ''}`);
    return tokens.every((tok) => haystack.includes(tok));
  });

  if (partial.length === 1) return { status: 'resolved', item: partial[0] };
  if (partial.length > 1) return { status: 'ambiguous', candidates: partial.slice(0, 5) };

  return { status: 'not_found' };
}

const BASE_UNIT_SYNONYM_GROUPS: string[][] = [
  ['und', 'u', 'unid', 'unidad', 'unidades', 'pieza', 'piezas', 'base'],
  ['kg', 'kilo', 'kilos', 'kilogramo', 'kilogramos'],
  ['g', 'gr', 'gramo', 'gramos'],
  ['l', 'lt', 'lts', 'litro', 'litros'],
  ['ml', 'mililitro', 'mililitros'],
  ['m', 'mt', 'mts', 'metro', 'metros'],
];

function esSinonimoDeUnidadBase(queryNorm: string, unidadBaseNorm: string): boolean {
  if (queryNorm === unidadBaseNorm || queryNorm === 'base') return true;
  if (`${unidadBaseNorm}s` === queryNorm || `${queryNorm}s` === unidadBaseNorm) return true;

  for (const group of BASE_UNIT_SYNONYM_GROUPS) {
    if (group.includes(unidadBaseNorm) && group.includes(queryNorm)) {
      return true;
    }
  }
  return false;
}

function normalizarUnidadBaseCodigo(raw: string | null): string {
  if (!raw) return 'UND';
  const n = normalizeText(raw);
  if (['kg', 'kilo', 'kilos', 'kilogramo', 'kilogramos'].includes(n)) return 'KG';
  if (['g', 'gr', 'gramo', 'gramos'].includes(n)) return 'GR';
  if (['l', 'lt', 'lts', 'litro', 'litros'].includes(n)) return 'LT';
  if (['ml', 'mililitro', 'mililitros'].includes(n)) return 'ML';
  if (['m', 'mt', 'mts', 'metro', 'metros'].includes(n)) return 'MT';
  if (['und', 'u', 'unid', 'unidad', 'unidades', 'pieza', 'piezas'].includes(n)) return 'UND';
  return raw.trim().toUpperCase().slice(0, 20);
}

/**
 * Resuelve la presentación exclusivamente desde las presentaciones configuradas por la empresa.
 * Reconoce sinónimos exactos de la propia unidad base del producto (factor 1) sin inventar
 * conversiones entre unidades distintas.
 */
export function resolverPresentacion(
  query: string | null,
  unidadBase: string,
  presentacionesProducto: CatalogPresentation[]
): ResolveResult<CatalogPresentation | null> {
  if (!query) return { status: 'resolved', item: null };

  const q = normalizeText(query);
  const baseNorm = normalizeText(unidadBase);
  if (esSinonimoDeUnidadBase(q, baseNorm)) {
    return { status: 'resolved', item: null };
  }

  const exact = presentacionesProducto.filter((pr) => normalizeText(pr.nombre) === q);
  if (exact.length === 1) return { status: 'resolved', item: exact[0] };

  const partial = presentacionesProducto.filter((pr) => normalizeText(pr.nombre).includes(q));
  if (partial.length === 1) return { status: 'resolved', item: partial[0] };
  if (partial.length > 1) return { status: 'ambiguous', candidates: partial.slice(0, 5) };

  return { status: 'not_found' };
}

export function resolverDeposito(
  query: string | null,
  depositosActivos: CatalogDeposit[]
): ResolveResult<CatalogDeposit> {
  if (depositosActivos.length === 0) return { status: 'not_found' };

  if (!query) {
    if (depositosActivos.length === 1) {
      return { status: 'resolved', item: depositosActivos[0] };
    }
    return { status: 'ambiguous', candidates: depositosActivos.slice(0, 5) };
  }

  const q = normalizeText(query);
  const exactCode = depositosActivos.find((d) => d.codigo && normalizeText(d.codigo) === q);
  if (exactCode) return { status: 'resolved', item: exactCode };

  const exactName = depositosActivos.filter((d) => normalizeText(d.nombre) === q);
  if (exactName.length === 1) return { status: 'resolved', item: exactName[0] };

  const partial = depositosActivos.filter((d) =>
    normalizeText(`${d.nombre} ${d.codigo ?? ''}`).includes(q)
  );
  if (partial.length === 1) return { status: 'resolved', item: partial[0] };
  if (partial.length > 1) return { status: 'ambiguous', candidates: partial.slice(0, 5) };

  return { status: 'not_found' };
}

export function resolverCategoria(
  query: string | null,
  categoriasActivas: CatalogCategory[]
): ResolveResult<CatalogCategory | null> {
  if (!query) return { status: 'resolved', item: null };
  const q = normalizeText(query);
  if (!q) return { status: 'resolved', item: null };

  const exact = categoriasActivas.filter((c) => normalizeText(c.nombre) === q);
  if (exact.length === 1) return { status: 'resolved', item: exact[0] };

  const partial = categoriasActivas.filter((c) => normalizeText(c.nombre).includes(q));
  if (partial.length === 1) return { status: 'resolved', item: partial[0] };
  if (partial.length > 1) return { status: 'ambiguous', candidates: partial.slice(0, 5) };

  return { status: 'not_found' };
}

const INTENT_TITLES: Record<Exclude<BotIntent, 'stock_query' | 'unknown'>, string> = {
  inventory_inbound: 'Entrada de inventario',
  inventory_outbound: 'Salida de inventario',
  inventory_transfer: 'Transferencia entre depósitos',
  inventory_adjust_positive: 'Ajuste positivo de inventario',
  inventory_adjust_negative: 'Ajuste negativo de inventario',
  sale: 'Registro de venta',
  create_product: 'Crear producto nuevo',
};

export function construirResumenConfirmacion(params: {
  empresaNombre: string;
  intent: Exclude<BotIntent, 'stock_query' | 'unknown'>;
  producto: CatalogProduct;
  presentacion: CatalogPresentation | null;
  cantidad: number;
  depositoOrigen?: CatalogDeposit | null;
  depositoDestino?: CatalogDeposit | null;
  paymentMethod?: string | null;
  moneda: string;
}): string {
  const factor = params.presentacion ? params.presentacion.factor_conversion : 1;
  const cantidadBase = Math.round(params.cantidad * factor * 10_000) / 10_000;
  const lineas: string[] = [
    `Confirma esta operación en ${params.empresaNombre}:`,
    `• Acción: ${INTENT_TITLES[params.intent]}`,
    `• Producto: ${params.producto.nombre}${params.producto.sku ? ` (${params.producto.sku})` : ''}`,
    params.presentacion
      ? `• Cantidad: ${params.cantidad} × ${params.presentacion.nombre} (= ${cantidadBase} ${params.producto.unidad_medida})`
      : `• Cantidad: ${cantidadBase} ${params.producto.unidad_medida}`,
  ];

  if (params.depositoOrigen) {
    lineas.push(`• Depósito origen: ${params.depositoOrigen.nombre}`);
  }
  if (params.depositoDestino) {
    lineas.push(`• Depósito destino: ${params.depositoDestino.nombre}`);
  }
  if (params.intent === 'sale') {
    const unitPrice = params.presentacion
      ? (params.presentacion.precio_venta ?? params.producto.precio_base * factor)
      : params.producto.precio_base;
    const totalEst = Math.round(params.cantidad * unitPrice * 100) / 100;
    lineas.push(`• Total estimado: ${totalEst.toFixed(2)} ${params.moneda}`);
    lineas.push(`• Método de pago: ${params.paymentMethod || 'EFECTIVO_USD'}`);
  }

  lineas.push('', 'Responde CONFIRMAR para ejecutar o CANCELAR para descartar (expira en 5 min).');
  return lineas.join('\n');
}

export type ResolvedMutation =
  | {
    ok: true;
    intent: Exclude<BotIntent, 'stock_query' | 'unknown'>;
    payload: Record<string, unknown>;
    resumen: string;
    entidades: Record<string, unknown>;
  }
  | { ok: false; reply: string };

export function resolverMutacionCompleta(params: {
  intent: StructuredIntent;
  empresaNombre: string;
  moneda: string;
  tasaVigente: number;
  rol: 'admin' | 'operador';
  productos: CatalogProduct[];
  presentaciones: CatalogPresentation[];
  depositos: CatalogDeposit[];
  categorias?: CatalogCategory[];
}): ResolvedMutation {
  const { intent } = params;
  if (intent.intent === 'stock_query' || intent.intent === 'unknown') {
    return { ok: false, reply: 'No es una operación de mutación.' };
  }

  // Alta de producto nuevo (solo admin + confirmación obligatoria)
  if (intent.intent === 'create_product') {
    if (params.rol !== 'admin') {
      return {
        ok: false,
        reply: 'Solo un administrador puede crear productos nuevos en el catálogo.',
      };
    }

    const nombre = (intent.product_query || '').trim();
    if (nombre.length < 2) {
      return {
        ok: false,
        reply: 'Indica el nombre del producto nuevo (al menos 2 caracteres). Ejemplo: "Crea el producto Arroz Mary a 2.50".',
      };
    }

    const sku = intent.sku ? intent.sku.trim().toUpperCase() : null;
    const dupName = params.productos.find((p) => normalizeText(p.nombre) === normalizeText(nombre));
    if (dupName) {
      return {
        ok: false,
        reply: `Ya existe un producto llamado "${dupName.nombre}" en ${params.empresaNombre}. Si deseas agregar stock, dime por ejemplo: "Entraron 5 unidades de ${dupName.nombre}".`,
      };
    }
    if (sku) {
      const dupSku = params.productos.find((p) => p.sku && normalizeText(p.sku) === normalizeText(sku));
      if (dupSku) {
        return {
          ok: false,
          reply: `Ya existe un producto con el SKU "${sku}" (${dupSku.nombre}). Usa otro código o omite el SKU.`,
        };
      }
    }

    if (intent.price === null || intent.price === undefined) {
      return {
        ok: false,
        reply: `Para crear "${nombre}", indícame el precio de venta en ${params.moneda}. Ejemplo: "Crea el producto ${nombre} precio 2.50 costo 1.80 unidad UND".`,
      };
    }

    const unidad = normalizarUnidadBaseCodigo(intent.unit_of_measure);
    const precio = intent.price;
    const costo = intent.cost ?? 0;

    const categoriasActivas = params.categorias || [];
    const catRes = resolverCategoria(intent.category_query, categoriasActivas);
    if (catRes.status === 'not_found') {
      const disponibles =
        categoriasActivas.length > 0
          ? ` Categorías disponibles: ${categoriasActivas.map((c) => c.nombre).join(', ')}.`
          : ' Aún no tienes categorías creadas; puedes crear el producto sin categoría.';
      return {
        ok: false,
        reply: `No encontré la categoría "${intent.category_query}".${disponibles}`,
      };
    }
    if (catRes.status === 'ambiguous') {
      const lista = catRes.candidates
        .filter((c): c is CatalogCategory => c !== null)
        .map((c) => `- ${c.nombre}`)
        .join('\n');
      return {
        ok: false,
        reply: `La categoría "${intent.category_query}" es ambigua. Indica cuál:\n${lista}`,
      };
    }
    const categoria = catRes.item;

    let depositoInicial: CatalogDeposit | null = null;
    const cantidadInicial = intent.quantity && intent.quantity > 0 ? intent.quantity : 0;
    if (cantidadInicial > 0) {
      const depRes = resolverDeposito(intent.deposit_query, params.depositos);
      if (depRes.status !== 'resolved') {
        const lista = params.depositos
          .map((d) => `- ${d.nombre}${d.codigo ? ` (${d.codigo})` : ''}`)
          .join('\n');
        return {
          ok: false,
          reply: `Para registrar ${cantidadInicial} ${unidad} de stock inicial indica en qué depósito:\n${lista}`,
        };
      }
      depositoInicial = depRes.item;
    }

    const lineas: string[] = [
      `Confirma esta operación en ${params.empresaNombre}:`,
      `• Acción: ${INTENT_TITLES.create_product}`,
      `• Nombre: ${nombre}`,
      `• Unidad base: ${unidad}`,
      `• Precio de venta: ${precio.toFixed(2)} ${params.moneda}`,
      `• Costo base: ${costo.toFixed(2)} ${params.moneda}`,
    ];
    if (sku) lineas.push(`• SKU: ${sku}`);
    if (categoria) lineas.push(`• Categoría: ${categoria.nombre}`);
    if (cantidadInicial > 0 && depositoInicial) {
      lineas.push(`• Stock inicial: ${cantidadInicial} ${unidad} en ${depositoInicial.nombre}`);
    }
    lineas.push('', 'Responde CONFIRMAR para crear el producto o CANCELAR para descartar (expira en 5 min).');

    return {
      ok: true,
      intent: 'create_product',
      resumen: lineas.join('\n'),
      payload: {
        nombre,
        sku,
        unidad_medida: unidad,
        precio_base: precio,
        costo_base: costo,
        categoria_id: categoria?.id ?? null,
        descripcion: intent.notes,
        cantidad_inicial: cantidadInicial,
        deposito_destino_id: depositoInicial?.id ?? null,
        tasa_cambio_usada: params.tasaVigente,
      },
      entidades: {
        nombre,
        sku,
        unidad_medida: unidad,
        categoria_id: categoria?.id ?? null,
        cantidad_inicial: cantidadInicial,
      },
    };
  }

  if (
    (intent.intent === 'inventory_adjust_positive' ||
      intent.intent === 'inventory_adjust_negative') &&
    params.rol !== 'admin'
  ) {
    return {
      ok: false,
      reply: 'Solo un administrador puede registrar ajustes de inventario.',
    };
  }

  if (!intent.product_query || !intent.quantity) {
    return {
      ok: false,
      reply: 'Indica el producto y la cantidad mayor a cero para continuar.',
    };
  }

  const prodRes = resolverProducto(intent.product_query, params.productos);
  if (prodRes.status === 'not_found') {
    const sugerencia =
      params.rol === 'admin'
        ? ` Si deseas crearlo ahora, dime por ejemplo: "Crea el producto ${intent.product_query} precio 2.50".`
        : ' Verifica el nombre o pídele a un administrador que lo cree.';
    return {
      ok: false,
      reply: `No encontré "${intent.product_query}" en el catálogo de ${params.empresaNombre}.${sugerencia}`,
    };
  }
  if (prodRes.status === 'ambiguous') {
    const lista = prodRes.candidates.map((c) => `- ${c.nombre}${c.sku ? ` (${c.sku})` : ''}`).join('\n');
    return {
      ok: false,
      reply: `Encontré varios productos para "${intent.product_query}". Especifica cuál:\n${lista}`,
    };
  }

  const producto = prodRes.item;
  const presDelProd = params.presentaciones.filter((pr) => pr.producto_id === producto.id);
  const presRes = resolverPresentacion(
    intent.presentation_query,
    producto.unidad_medida,
    presDelProd
  );

  if (presRes.status === 'not_found') {
    const disponibles =
      presDelProd.length > 0
        ? ` Presentaciones configuradas: ${presDelProd.map((p) => `${p.nombre} (×${p.factor_conversion})`).join(', ')}.`
        : ` Su unidad base es ${producto.unidad_medida} y aún no tiene presentaciones adicionales configuradas (puedes crearlas en Productos → Presentaciones).`;
    return {
      ok: false,
      reply: `No encontré la presentación "${intent.presentation_query}" para ${producto.nombre}.${disponibles}`,
    };
  }
  if (presRes.status === 'ambiguous') {
    const lista = presRes.candidates
      .filter((c): c is CatalogPresentation => c !== null)
      .map((c) => `- ${c.nombre} (×${c.factor_conversion})`)
      .join('\n');
    return {
      ok: false,
      reply: `La presentación "${intent.presentation_query}" es ambigua. Indica cuál:\n${lista}`,
    };
  }

  const presentacion = presRes.item;

  let depositoOrigen: CatalogDeposit | null = null;
  let depositoDestino: CatalogDeposit | null = null;

  if (intent.intent === 'inventory_transfer') {
    const origRes = resolverDeposito(intent.deposit_query, params.depositos);
    const destRes = resolverDeposito(intent.destination_deposit_query, params.depositos);
    if (origRes.status !== 'resolved' || destRes.status !== 'resolved') {
      const lista = params.depositos.map((d) => `- ${d.nombre}${d.codigo ? ` (${d.codigo})` : ''}`).join('\n');
      return {
        ok: false,
        reply: `Para una transferencia especifica depósito de origen y de destino. Depósitos activos:\n${lista}`,
      };
    }
    if (origRes.item.id === destRes.item.id) {
      return { ok: false, reply: 'El depósito origen y destino deben ser distintos.' };
    }
    depositoOrigen = origRes.item;
    depositoDestino = destRes.item;
  } else if (
    intent.intent === 'inventory_outbound' ||
    intent.intent === 'inventory_adjust_negative' ||
    intent.intent === 'sale'
  ) {
    const origRes = resolverDeposito(intent.deposit_query, params.depositos);
    if (origRes.status !== 'resolved') {
      const lista = params.depositos.map((d) => `- ${d.nombre}${d.codigo ? ` (${d.codigo})` : ''}`).join('\n');
      return {
        ok: false,
        reply: `Indica desde qué depósito deseas operar:\n${lista}`,
      };
    }
    depositoOrigen = origRes.item;
  } else {
    const destRes = resolverDeposito(
      intent.destination_deposit_query ?? intent.deposit_query,
      params.depositos
    );
    if (destRes.status !== 'resolved') {
      const lista = params.depositos.map((d) => `- ${d.nombre}${d.codigo ? ` (${d.codigo})` : ''}`).join('\n');
      return {
        ok: false,
        reply: `Indica en qué depósito deseas ingresar el stock:\n${lista}`,
      };
    }
    depositoDestino = destRes.item;
  }

  const payload: Record<string, unknown> =
    intent.intent === 'sale'
      ? {
        deposito_id: depositoOrigen?.id,
        metodo_pago: intent.payment_method || 'EFECTIVO_USD',
        tasa_cambio_usada: params.tasaVigente,
        observaciones: intent.notes,
        items: [
          {
            producto_id: producto.id,
            presentacion_id: presentacion?.id ?? null,
            cantidad: intent.quantity,
          },
        ],
      }
      : {
        producto_id: producto.id,
        presentacion_id: presentacion?.id ?? null,
        cantidad: intent.quantity,
        deposito_origen_id: depositoOrigen?.id ?? null,
        deposito_destino_id: depositoDestino?.id ?? null,
        costo_unitario: producto.costo_base,
        tasa_cambio_usada: params.tasaVigente,
        observaciones: intent.notes,
      };

  const resumen = construirResumenConfirmacion({
    empresaNombre: params.empresaNombre,
    intent: intent.intent,
    producto,
    presentacion,
    cantidad: intent.quantity,
    depositoOrigen,
    depositoDestino,
    paymentMethod: intent.payment_method,
    moneda: params.moneda,
  });

  return {
    ok: true,
    intent: intent.intent,
    payload,
    resumen,
    entidades: {
      producto_id: producto.id,
      presentacion_id: presentacion?.id ?? null,
      deposito_origen_id: depositoOrigen?.id ?? null,
      deposito_destino_id: depositoDestino?.id ?? null,
    },
  };
}
