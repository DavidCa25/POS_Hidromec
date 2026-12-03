import { Injectable, computed, inject, signal } from '@angular/core';
import { ElectronBridge } from './electron-bridge.service';
import { CatalogProduct, LineSource, PackVenta } from './models';
import { HospitalityService } from './hospitality.service';

/**
 * Catalogo de venta: productos, categorias, busqueda y cache.
 *
 * Una sola lectura de sp_get_active_products alimenta a Retail y a Touch. La
 * validacion de stock REAL siempre la hace SQL al vender.
 *
 * CATALOGOS GRANDES (5,000 productos o mas)
 * ----------------------------------------
 * Leer SQL tarda poco (~70 ms con 6,000); lo caro era la pantalla: el
 * buscador pintaba todas las tarjetas y releia el catalogo ANTES de abrirse,
 * cada vez. Ahora:
 *   - lo que ya se leyo se muestra al instante y se refresca en segundo plano
 *     (`refrescarEnFondo`), solo si tiene mas de `VIGENCIA_MS` o una venta lo
 *     marco viejo (`marcarViejo`): el stock no se queda atras, pero nadie
 *     espera por el;
 *   - buscar usa un indice con el texto ya en minusculas (`buscar`), y
 *     devuelve los primeros `limite` y cuantos hay en total: la pantalla pinta
 *     decenas, no miles.
 */
/** 0073/0091 · Una pieza suelta y el paquete del que sale. */
export interface SueltoLigue { piezaId: number; piezaNombre: string; paqueteId: number; paqueteNombre: string; piezas: number }

@Injectable({ providedIn: 'root' })
export class CatalogService {
  private readonly bridge = inject(ElectronBridge);
  private readonly hosp = inject(HospitalityService);

  readonly products = signal<CatalogProduct[]>([]);
  /**
   * 0089 · Presentaciones que se venden (el cartón de 24 con su código), por
   * código de barras. Se leen junto con el catálogo; el precio que se cobra
   * lo vuelve a leer la cotización desde la base.
   */
  private readonly packs = signal<Map<string, PackVenta & { productId: number }>>(new Map());
  /**
   * 0091 · TODAS las presentaciones que se venden, con o sin código: el cartón
   * se ofrece también en el buscador y en Touch, no solo al escanear.
   */
  private readonly packsLista = signal<(PackVenta & { productId: number })[]>([]);
  private readonly packsPorProducto = computed(() => {
    const m = new Map<number, PackVenta[]>();
    for (const { productId, ...pk } of this.packsLista()) {
      if (!m.has(productId)) m.set(productId, []);
      m.get(productId)!.push(pk);
    }
    /* De menor a mayor: paquete de 4, de 6, de 12, de 18. */
    for (const l of m.values()) l.sort((a, b) => a.factor - b.factor);
    return m;
  });
  /**
   * 0091 · Venta suelta (0073): qué pieza sale de qué paquete. Para decirlo en
   * el buscador («Suelto · de Cajetilla 20», «Paquete · trae 20 piezas»).
   */
  private readonly ligues = signal<SueltoLigue[]>([]);
  private readonly sueltoPorPieza = computed(() => new Map(this.ligues().map(l => [l.piezaId, l] as const)));
  private readonly sueltosPorPaquete = computed(() => {
    const m = new Map<number, SueltoLigue[]>();
    for (const l of this.ligues()) {
      if (!m.has(l.paqueteId)) m.set(l.paqueteId, []);
      m.get(l.paqueteId)!.push(l);
    }
    return m;
  });
  readonly loadedAt = signal<number>(0);
  readonly loading = signal(false);

  /**
   * Lo que se puede cobrar.
   *
   * `sp_get_active_products` devuelve TODOS los activos, ingredientes
   * incluidos, porque Inventario y Compras los necesitan: la leche se compra
   * aunque no se venda. Filtrar es cosa de quien vende, y hasta ahora solo lo
   * hacia Touch -en SQL, dentro de `sp_get_menu_catalog`-; el buscador de
   * Retail listaba los insumos y dejaba agregarlos a la venta.
   *
   * `undefined` significa que la fila viene de un origen que no trae la
   * columna. Ahi lo seguro es tratarla como vendible: nunca esconder algo que
   * si se cobra.
   */
  readonly vendibles = computed(() => this.products().filter(p => p.sellable !== false));

  readonly categories = computed(() => {
    const vistos = new Map<string, number>();
    for (const p of this.vendibles()) {
      const n = p.category_name || '';
      if (n) vistos.set(n, (vistos.get(n) ?? 0) + 1);
    }
    return [...vistos.entries()].map(([name, count]) => ({ name, count }));
  });

  private inflight: Promise<CatalogProduct[]> | null = null;

  /** Cuanto vale lo leido antes de refrescarlo en segundo plano. */
  static readonly VIGENCIA_MS = 60_000;

  /**
   * El texto en que se busca, ya en minusculas: nombre, parte, codigo, marca y
   * categoria. Se arma UNA vez por lectura del catalogo, no por tecla.
   */
  private readonly indice = computed(() => this.vendibles().map(p => ({
    p,
    texto: CatalogService.sinAcentos(`${p.product_name || ''}${p.part_number || ''}${p.bar_code || ''}${p.brand_name || ''}${p.category_name || ''}`),
  })));
  /** Por codigo de barras y por numero de parte: el escaner no recorre 6,000. */
  private readonly porCodigo = computed(() => {
    const m = new Map<string, CatalogProduct>();
    for (const p of this.vendibles()) {
      const b = (p.bar_code || '').trim().toLowerCase();
      if (b && !m.has(b)) m.set(b, p);
    }
    return m;
  });
  private readonly porParte = computed(() => {
    const m = new Map<string, CatalogProduct>();
    for (const p of this.vendibles()) {
      const k = (p.part_number || '').toLowerCase();
      if (k && !m.has(k)) m.set(k, p);
    }
    return m;
  });
  private readonly porId = computed(() => new Map(this.products().map(p => [p.id, p])));

  constructor() {
    /* Un producto cambió en esta computadora (Inventario, una compra, el
       asistente, el catálogo de la matriz): se relee en segundo plano y la
       caja sigue mostrando lo que tenía mientras tanto. Antes nadie avisaba
       y la Venta cobraba el precio viejo hasta releer por su cuenta. */
    let espera: ReturnType<typeof setTimeout> | null = null;
    this.bridge.api?.onCatalogoCambio?.(() => {
      if (!this.products().length) return;
      if (espera) clearTimeout(espera);
      espera = setTimeout(() => { espera = null; void this.load(true); }, 150);
    });
  }

  /** Carga (o reutiliza) el catalogo. `force` vuelve a leer de SQL. */
  async load(force = false): Promise<CatalogProduct[]> {
    if (!force && this.products().length) return this.products();
    if (this.inflight) return this.inflight;
    this.loading.set(true);
    this.inflight = (async () => {
      try {
        const [rs, pres, ligues] = await Promise.all([
          this.bridge.api?.getActiveProducts?.(),
          this.leerPacks(),
          this.leerLigues(),
        ]);
        const rows = this.bridge.filas(rs);
        const list = rows.map(r => CatalogService.normalizar(r));
        this.products.set(list);
        this.packs.set(pres.porCodigo);
        this.packsLista.set(pres.lista);
        this.ligues.set(ligues);
        this.loadedAt.set(Date.now());
        return list;
      } catch {
        this.products.set([]);
        return [];
      } finally {
        this.loading.set(false);
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  invalidate(): void {
    this.loadedAt.set(0);
    this.products.set([]);
  }

  /**
   * Lo leido ya no esta al dia (se vendio algo), pero se sigue mostrando: la
   * siguiente pantalla que lo pida lo refresca en segundo plano en vez de
   * esperar con la lista vacia.
   */
  marcarViejo(): void { this.loadedAt.set(0); }

  /**
   * Para pantallas que muestran el catalogo al abrirse: si no hay nada, espera
   * la lectura; si ya hay, NO espera y solo relee en segundo plano cuando lo
   * leido es viejo. Devuelve lo que hay para pintar ya.
   */
  async refrescarEnFondo(): Promise<CatalogProduct[]> {
    if (!this.products().length) return this.load(true);
    if (Date.now() - this.loadedAt() > CatalogService.VIGENCIA_MS) void this.load(true);
    return this.products();
  }

  /** Solo entre lo vendible: el escaner tampoco debe colar un ingrediente. */
  findByBarcode(code: string): CatalogProduct | undefined {
    const key = (code || '').trim().toLowerCase();
    return key ? this.porCodigo().get(key) : undefined;
  }

  /**
   * 0089 · El código de un cartón: el producto y la presentación. Solo si el
   * producto se vende (un insumo no se cobra ni por cartón).
   */
  findPack(code: string): { product: CatalogProduct; pack: PackVenta } | undefined {
    const key = (code || '').trim().toLowerCase();
    const x = key ? this.packs().get(key) : undefined;
    const product = x ? this.porId().get(x.productId) : undefined;
    if (!x || !product || product.sellable === false) return undefined;
    const { productId: _, ...pack } = x;
    return { product, pack };
  }

  /**
   * Las presentaciones con precio de venta: por código (el escáner) y todas
   * en lista (el buscador y Touch, aunque el cartón no traiga código).
   */
  private async leerPacks(): Promise<{ porCodigo: Map<string, PackVenta & { productId: number }>; lista: (PackVenta & { productId: number })[] }> {
    const porCodigo = new Map<string, PackVenta & { productId: number }>();
    const lista: (PackVenta & { productId: number })[] = [];
    try {
      for (const x of await this.hosp.presentations(null)) {
        if (x.sale_price == null || (x as any).active === false || (x as any).active === 0) continue;
        const pk = { id: Number(x.id), productId: Number(x.product_id), name: String(x.name), factor: Number(x.factor_to_base), price: Number(x.sale_price) };
        lista.push(pk);
        const code = String(x.bar_code ?? '').trim().toLowerCase();
        if (code) porCodigo.set(code, pk);
      }
    } catch { /* sin presentaciones: se vende suelto */ }
    return { porCodigo, lista };
  }

  /** Los ligues de venta suelta. Sin la aplicación (o sin el canal), ninguno. */
  private async leerLigues(): Promise<SueltoLigue[]> {
    try {
      const r = await this.bridge.api?.ventaSueltaLista?.();
      if (!r?.success) return [];
      return (r.data ?? []).map((x: any) => ({
        piezaId: Number(x.product_id), piezaNombre: String(x.product_name ?? ''),
        paqueteId: Number(x.parent_product_id), paqueteNombre: String(x.parent_name ?? ''), piezas: Number(x.piezas),
      }));
    } catch { return []; }
  }

  /** Los paquetes que se venden de un producto (el cartón de 24 de la cerveza). */
  packsDe(productId: number): PackVenta[] { return this.packsPorProducto().get(productId) ?? []; }
  /** Si el producto es la pieza suelta de un paquete: de cuál y cuántas trae. */
  sueltoDe(productId: number): SueltoLigue | null { return this.sueltoPorPieza().get(productId) ?? null; }
  /** Si el producto es un paquete con piezas sueltas: cuáles. */
  piezasDe(productId: number): SueltoLigue[] { return this.sueltosPorPaquete().get(productId) ?? []; }

  /**
   * Paquetes cuyo «producto + presentación» contiene todas las palabras
   * buscadas: «cartón cerveza» encuentra el cartón aunque el producto se
   * llame solo «Cerveza clara mediana».
   */
  buscarPacks(texto: string, limite = 40): { product: CatalogProduct; pack: PackVenta }[] {
    const palabras = CatalogService.palabras(texto);
    if (!palabras.length) return [];
    const out: { product: CatalogProduct; pack: PackVenta }[] = [];
    for (const { productId, ...pack } of this.packsLista()) {
      const product = this.porId().get(productId);
      if (!product || product.sellable === false) continue;
      const t = CatalogService.sinAcentos(`${product.product_name} ${pack.name}`);
      if (palabras.every(w => t.includes(w))) { out.push({ product, pack }); if (out.length >= limite) break; }
    }
    /* Por producto y, dentro de cada uno, de menor a mayor: 4, 6, 12, 18. */
    return out.sort((a, b) => a.product.product_name.localeCompare(b.product.product_name) || a.pack.factor - b.pack.factor);
  }
  static sinAcentos(s: string) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
  private static palabras(s: string) { return CatalogService.sinAcentos(s).split(/\s+/).filter(w => w.length > 0); }

  findByPartNumber(code: string): CatalogProduct | undefined {
    const key = (code || '').trim().toLowerCase();
    return key ? this.porParte().get(key) : undefined;
  }

  /**
   * Por id, sobre el catalogo COMPLETO: una venta guardada puede referirse a
   * un producto que hoy ya no se vende, y esa linea tiene que poder leerse.
   */
  findById(id: number): CatalogProduct | undefined {
    return this.porId().get(id);
  }

  /** Filtro de texto sobre nombre, parte, codigo, marca y categoria. */
  search(term: string, list: CatalogProduct[] = this.vendibles()): CatalogProduct[] {
    const t = CatalogService.sinAcentos((term || '').trim());
    if (!t) return list;
    if (list === this.vendibles()) return this.indice().filter(x => x.texto.includes(t)).map(x => x.p);
    return list.filter(p =>
      CatalogService.sinAcentos(p.product_name || '').includes(t) ||
      CatalogService.sinAcentos(p.part_number || '').includes(t) ||
      CatalogService.sinAcentos(p.bar_code || '').includes(t) ||
      CatalogService.sinAcentos(p.brand_name || '').includes(t) ||
      CatalogService.sinAcentos(p.category_name || '').includes(t));
  }

  /**
   * Lo que pinta un buscador: los primeros `limite` que coinciden y cuantos
   * hay en total. Sin texto y con un catalogo grande, primero lo ultimo que se
   * dio de alta (lo que mas probablemente se busca recien capturado); con
   * texto, en el orden del catalogo.
   */
  buscar(term: string, limite = 120): { items: CatalogProduct[]; total: number } {
    const t = CatalogService.sinAcentos((term || '').trim());
    const idx = this.indice();
    if (!t) {
      if (idx.length <= limite) return { items: idx.map(x => x.p), total: idx.length };
      const items: CatalogProduct[] = [];
      for (let i = idx.length - 1; i >= 0 && items.length < limite; i--) items.push(idx[i].p);
      return { items, total: idx.length };
    }
    const items: CatalogProduct[] = [];
    let total = 0;
    for (const x of idx) {
      if (!x.texto.includes(t)) continue;
      total++;
      if (items.length < limite) items.push(x.p);
    }
    return { items, total };
  }

  /** Traduce un producto de catalogo a la fuente de una linea de carrito. */
  static toLineSource(p: CatalogProduct): LineSource {
    return {
      productId: p.id,
      productName: p.product_name,
      unitPrice: Number(p.price ?? 0),
      catalogPrice: Number(p.price ?? 0),
      claveProdServ: p.clave_prod_serv ?? null,
      claveUnidad: p.clave_unidad ?? null,
      objetoImpuesto: p.objeto_impuesto ?? null,
      tasaIva: p.tasa_iva ?? null,
      inventoryMode: p.inventory_mode,
      /* Mismo criterio que Inventario al elegir la unidad: lo que no es pieza
         se vende con decimales. Solo mercancía de existencia directa: una
         receta o un producto de menú se venden por unidad aunque se midan en ml. */
      decimal: CatalogService.esGranel(p),
    };
  }

  /**
   * 0089 · La línea de un cartón: el producto, en piezas, con el nombre de la
   * presentación. El precio por pieza es solo de referencia en pantalla; lo
   * que se cobra es el precio del cartón (cotización comercial).
   */
  static toPackLineSource(p: CatalogProduct, pack: PackVenta): LineSource {
    return {
      ...CatalogService.toLineSource(p),
      productName: `${p.product_name} · ${pack.name}`,
      unitPrice: pack.price / pack.factor,
      catalogPrice: null,
      decimal: false,
      pack,
    };
  }

  /** ¿Se vende por peso o medida? Ver `LineSource.decimal`. */
  static esGranel(p: { allow_decimal_qty?: boolean | number | null; base_uom?: string | null; inventory_mode?: string | null }): boolean {
    if (p.inventory_mode && p.inventory_mode !== 'DIRECT') return false;
    return !!p.allow_decimal_qty || (!!p.base_uom && p.base_uom !== 'pza');
  }

  static normalizar(r: any): CatalogProduct {
    return {
      id: Number(r.id),
      part_number: r.part_number ?? '',
      bar_code: r.bar_code ?? r.barcode ?? r.barCode ?? '',
      product_name: r.product_name ?? r.nombre ?? r.name ?? '',
      price: Number(r.price ?? 0),
      stock: Number(r.stock ?? 0),
      category_id: r.category_id != null ? Number(r.category_id) : null,
      category_name: r.category_name ?? '',
      brand_name: r.brand_name ?? '',
      clave_prod_serv: r.clave_prod_serv ?? null,
      clave_unidad: r.clave_unidad ?? null,
      objeto_impuesto: r.objeto_impuesto ?? null,
      tasa_iva: r.tasa_iva != null ? Number(r.tasa_iva) : null,
      inventory_mode: r.inventory_mode ?? undefined,
      sellable: r.sellable != null ? !!r.sellable : undefined,
      base_uom: r.base_uom ?? undefined,
      // Sin la columna se cae al stock: una base anterior a este cambio sigue
      // mostrando lo mismo que mostraba antes, no un cero nuevo.
      available_units: r.available_units != null ? Number(r.available_units) : Number(r.stock ?? 0),
      limita_nombre: r.limita_nombre ?? null,
      /* 0099 · Vender sin existencias: la casilla del producto y lo que resulta con la del negocio. */
      vende_sin_existencias: !!r.vende_sin_existencias,
      sell_without_stock: r.sell_without_stock == null ? null : !!r.sell_without_stock,
      limita_stock: r.limita_stock != null ? Number(r.limita_stock) : null,
      limita_uom: r.limita_uom ?? null,
      limita_necesita: r.limita_necesita != null ? Number(r.limita_necesita) : null,
      allow_decimal_qty: r.allow_decimal_qty != null ? !!r.allow_decimal_qty : undefined,
      has_modifiers: r.has_modifiers != null ? !!r.has_modifiers : undefined,
      thumb: r.thumb ?? null,
    };
  }
}
