import type { PagoAplicado } from '../../shared/pagos';
/*
 * Wybix Core — modelo compartido por Retail POS, Touch POS y Backoffice.
 *
 * Todo lo que aqui se define es independiente de la pantalla que lo use. Las
 * pantallas son capas de presentacion: no calculan totales, no arman la venta
 * y no hablan con el inventario.
 */

/** Como se descuenta inventario al vender. Ver ADR de dominio (Gate 3). */
export type InventoryMode = 'DIRECT' | 'RECIPE' | 'NONE';

/** Metodos de pago que entiende sp_register_sale hoy. */
export type PaymentMethod = 'EFECTIVO' | 'TARJETA' | 'TRANSFERENCIA' | 'CREDITO' | 'TERMINAL_MP' | 'PLATAFORMA' | 'MIXTO';

/** Atributo de la VENTA, no del producto. V1 no altera impuestos. */
export type ServiceMode = 'DINE_IN' | 'TAKEAWAY';

/** Producto tal como lo entrega el catalogo (sp_get_active_products). */
export interface CatalogProduct {
  id: number;
  part_number: string;
  bar_code: string;
  product_name: string;
  price: number;
  stock: number;
  category_id?: number | null;
  category_name: string;
  brand_name: string;
  clave_prod_serv?: string | null;
  clave_unidad?: string | null;
  objeto_impuesto?: string | null;
  tasa_iva?: number | null;
  inventory_mode?: InventoryMode;
  sellable?: boolean;
  /**
   * Unidades que hay DE VERDAD. Para DIRECT es su stock; para RECIPE, las que
   * alcanzan sus ingredientes. `products.stock` de una receta es 0 por diseno
   * y pintarlo como disponibilidad era enganoso.
   */
  available_units?: number;
  /** 0099 · Se cobra aunque no alcance (casilla del producto o del negocio). */
  vende_sin_existencias?: boolean;
  /** La casilla del producto: null = lo que diga el negocio. */
  sell_without_stock?: boolean | null;
  base_uom?: string;
  /** Que ingrediente limita una receta, y cuanto pide por unidad. */
  limita_nombre?: string | null;
  limita_stock?: number | null;
  limita_uom?: string | null;
  limita_necesita?: number | null;
  allow_decimal_qty?: boolean;
  has_modifiers?: boolean;
  thumb?: string | null;
}

/**
 * Opcion elegida sobre una linea (tamano, extra, sustitucion, nota).
 * En Retail siempre va vacio. La APP solo declara QUE se eligio; SQL decide
 * que inventario se descuenta.
 */
export interface SelectedOption {
  groupId: number;
  optionId: number;
  groupName: string;
  optionName: string;
  priceDelta: number;
  quantity: number;
}

/** Cliente asignado al carrito (contado). Es el objeto que ya usaba Retail. */
export interface CartCustomer {
  id: number;
  name: string;
  tax_id?: string | null;
  razon_social?: string | null;
  regimen_fiscal?: string | null;
  uso_cfdi?: string | null;
  phone?: string | null;
  email?: string | null;
  /** 0089 · Lista de precios del cliente (canal comercial, p. ej. «MAYOREO»). */
  price_channel?: string | null;
}

/**
 * 0089 · Presentación de venta: el cartón de 24 con su propio código y su
 * precio. La línea sigue contando piezas (24 por cartón); el precio del
 * cartón lo aplica la cotización comercial desde la base.
 */
export interface PackVenta {
  id: number;
  name: string;
  /** Piezas por paquete. */
  factor: number;
  /** Precio del paquete completo. */
  price: number;
}

/**
 * Datos que el carrito necesita para armar una linea. Es un subconjunto de
 * CatalogProduct para que una venta cargada por folio (sin catalogo) tambien
 * pueda construir lineas.
 */
export interface LineSource {
  productId: number;
  productName: string;
  unitPrice: number;
  claveProdServ?: string | null;
  claveUnidad?: string | null;
  objetoImpuesto?: string | null;
  tasaIva?: number | null;
  inventoryMode?: InventoryMode;
  /**
   * Se vende por peso o medida (jamón, queso, frijol a granel): admite
   * cantidades con decimales y MENORES a 1, como 0.25 kg.
   */
  decimal?: boolean;
  /**
   * El precio del catálogo con que se armó la línea (products.price). Al
   * cobrar viaja a la base: si el precio cambió desde que la caja leyó su
   * catálogo, el cobro se detiene en vez de cobrar el precio viejo. Solo lo
   * llevan las líneas que salen del catálogo; una línea de cuenta u orden ya
   * guardada no.
   */
  catalogPrice?: number | null;
  /** 0089 · Se vende por paquete (cartón). Ver `PackVenta`. */
  pack?: PackVenta | null;
}

/** Cabecera de una venta cargada por folio. */
export interface SaleHeader {
  payments_json?:string;
  sale_id: number;
  datee: string | Date;
  user_id: number;
  total: number;
  payment_method: string;
  customer_id: number | null;
  paid_amount: number;
  balance: number;
  due_date: string | null;
  refund_total: number;
}

export interface SaleDetailRow {
  sale_id: number;
  product_id: number;
  product_name?: string;
  productName?: string;
  name?: string;
  nombre?: string;
  quantity: number;
  unitary_price: number;
  refunded_qty?: number;
  remaining_qty?: number;
  clave_prod_serv?: string | null;
  clave_unidad?: string | null;
  objeto_impuesto?: string | null;
  tasa_iva?: number | null;
}

/** Lo que la APP declara al cobrar. */
export interface Payment {
  payments?: PagoAplicado[];
  method: PaymentMethod;
  /** Dinero recibido (contado). null en credito/terminal. */
  received?: number | null;
  /** Cliente de credito (obligatorio en CREDITO). */
  creditCustomerId?: number | null;
  dueDate?: string | null;
  /**
   * 0079 · La propina, si la aplicacion Propinas esta activada. NO suma al
   * total de la venta: se registra aparte despues del COMMIT. En efectivo,
   * el dinero recibido tiene que cubrir cuenta + propina.
   */
  tip?: { monto: number; metodo: 'EFECTIVO' | 'TARJETA' } | null;
}

/**
 * CONTRATO DE VENTA (frontend -> IPC). Version 1: identico a lo que
 * sp_register_sale recibe hoy. `options` viaja ya en el contrato para que
 * Touch no necesite un segundo camino cuando exista SaleDetailType2.
 */
export interface SaleIntentLine {
  productId: number;
  qty: number;
  unitPrice: number;
  options: SelectedOption[];
  note?: string | null;
  /** Ver `LineSource.catalogPrice`. null si el cajero cambió el precio a mano. */
  catalogPrice?: number | null;
}

export interface SaleIntent {
  payments?: PagoAplicado[];
  clientSaleKey?: string;
  commercialQuote?:string;
  mpOrderId?:string;
  userId: number;
  paymentMethod: PaymentMethod;
  lines: SaleIntentLine[];
  customerId: number | null;
  dueDate: string | null;
  registerId: number | null;
  serviceMode: ServiceMode | null;
  /** 0087: la receta que respalda una venta de farmacia (ver receta-dialogo.ts). */
  receta?: import('./receta-dialogo').RecetaVenta | null;
}

export interface CheckoutResult {
  ok: boolean;
  error?: string;
  /** Por que no se cobro, cuando la pantalla tiene algo que hacer (0071: ASISTENCIA_SIN_ENTRADA). */
  motivo?: string;
  /** 0079: la propina no se pudo guardar (la venta si). */
  propinaError?: string | null;
  /** 0087: la venta quedó, pero la receta o la salida por lote no (farmacia). */
  saludError?: string | null;
  saleId?: number | null;
  total?: number;
  paid?: number;
  change?: number;
  isCredit?: boolean;
  /** Copia de las lineas vendidas (para facturar despues de limpiar). */
  lines?: SoldLine[];
  customer?: CartCustomer | null;
  /**
   * Lo que esta venta gano, si Fidelizacion esta encendida.
   *
   * Siempre definido cuando la venta salio bien, aunque sea vacio: quien lo
   * lea no tiene que distinguir "no gano nada" de "no se pudo preguntar",
   * porque en las dos situaciones no hay nada que ensenar.
   */
  premios?: LoyaltyAward[];
  /**
   * Como acabo el canje del cupon, si la venta llevaba uno.
   *
   * A diferencia de los premios, esto NO se puede callar: si el canje fallo
   * -otra caja gasto el cupon primero- el cliente se llevo el beneficio y hay
   * que decirselo a quien cobra.
   */
  cupon?: { ok: boolean; motivo: string; mensaje: string } | null;
}

/**
 * El cupon que el cajero aplico a ESTA venta, antes de cobrar.
 *
 * Vive en el carrito y no en un servicio suelto porque hay varios carritos a
 * la vez: el cupon pertenece a la cuenta concreta a la que se aplico, no a la
 * caja. Aparcar una cuenta y atender otra no puede trasladar el descuento.
 *
 * `precioOriginal` guarda lo que valia la linea antes de ponerla a cero: es
 * lo que permite quitar el cupon y dejar el carrito como estaba.
 */
export interface AppliedCoupon {
  code: string;
  instanceId: number;
  nombre: string;
  kind: 'FREE_PRODUCT' | 'AMOUNT' | 'PERCENT';
  productId: number | null;
  productName: string | null;
  /** Lo que rebajo de verdad. Se registra en la redencion. */
  amountApplied: number;
  precioOriginal: number | null;
}

/** Un premio concreto de una venta, tal y como lo devolvio SQL. */
export interface LoyaltyAward {
  tipo: 'REWARD' | 'COUPON' | 'DYNAMIC' | 'RAFFLE_ENTRY' | 'POINTS' | 'STAMPS';
  codigo: string | null;
  nombre: string | null;
  numero: number | null;
  /** Solo en DYNAMIC: identifica el intento que queda por jugar. */
  token: string | null;
  detalle: string | null;
}

export interface SoldLine {
  productId: number;
  productName: string;
  qty: number;
  unitPrice: number;
  claveProdServ: string | null;
  claveUnidad: string | null;
  objetoImpuesto: string | null;
  tasaIva: number | null;
  options: SelectedOption[];
}

/** Estado del turno de la caja actual. */
export interface ShiftState {
  open: boolean;
  id: number | null;
  openedAt: Date | null;
  openingCash: number;
}

/** Perfil del NEGOCIO: vive en SQL (business_config). */
export type BusinessProfile = 'RETAIL' | 'HOSPITALITY';

/** Perfil del DISPOSITIVO: vive en device-config.json de cada caja. */
export type DeviceProfile = 'BACKOFFICE' | 'RETAIL_POS' | 'TOUCH_POS';

export interface Capabilities {
  businessProfile: BusinessProfile;
  deviceProfile: DeviceProfile;
  /** Recetas, modificadores, ingredientes, presentaciones. */
  hospitality: boolean;
  /** Esta caja abre la experiencia Touch. */
  touchPos: boolean;
  /** Esta caja abre la experiencia Retail. */
  retailPos: boolean;
  /** Pantalla de cliente habilitada en ESTE dispositivo. */
  customerDisplay: boolean;
  /** Campanas, recompensas, cupones, dinamicas y rifas. */
  loyalty: boolean;
  /**
   * Ordenes de servicio, profesionales y agenda.
   *
   * Convive con Retail y con Hospitality: un taller vende refacciones y cobra
   * mano de obra, y una cafeteria con salon de belleza hace las dos cosas. Por
   * eso es un modulo y no un perfil: los perfiles se excluyen entre si, los
   * modulos se suman.
   */
  servicios: boolean;
  /**
   * 0087 · Giro Salud: farmacia (lotes, receta, libro de control), expediente
   * clínico y dental. Qué partes usa lo dice el giro (GiroSaludService).
   */
  salud: boolean;
  /**
   * TABLE_SERVICE: salon con areas y mesas, y cuentas que se quedan abiertas
   * mientras el cliente consume. Solo con Hospitality: una mesa de un taller
   * no tiene sentido.
   */
  mesas: boolean;
  /**
   * KITCHEN_ORDERS: comandas por estacion de preparacion y la pantalla de
   * cocina (KDS). Solo con Hospitality. No exige mesas: una cafeteria de
   * mostrador tambien manda a la barra.
   */
  comandas: boolean;
  /**
   * 0071 · Asistencia: entradas, descansos y salidas en la caja; horas
   * trabajadas y extra. No es nomina. Solo para el negocio que la activa.
   */
  asistencia: boolean;
  /**
   * 0073 · Venta suelta: vender por pieza lo que se compra en paquete (el
   * cigarro de la cajetilla). Al faltar piezas, la venta abre un paquete.
   */
  ventaSuelta: boolean;
  /**
   * 0079 · Socios: de quien es cada producto e insumo, cuanto le toca a cada
   * socio de cada venta, gastos, anticipos y liquidacion. docs/socios.md.
   */
  socios: boolean;
  /** 0079 · Propinas: se cobran al pagar y se reparten al personal. */
  propinas: boolean;
}

/** Estado que se empuja a la pantalla de cliente (push unidireccional). */
export type CustomerDisplayState =
  | { mode: 'idle' }
  | {
      mode: 'sale';
      items: { name: string; qty: number; unitPrice: number; importe: number; options?: string; promo?: string }[];
      subtotal: number;
      tax: number;
      discount: number;
      total: number;
      serviceMode?: ServiceMode | null;
      /** customerDisplayName: el nombre de quien paga, si la venta tiene cliente. Solo el nombre. */
      cliente?: string | null;
    }
  | {
      mode: 'checkout';
      total: number;
      paid: number | null;
      change: number | null;
      method: PaymentMethod;
      credito: boolean;
      /**
       * Pedido de mostrador: su numero, el nombre de quien paga (customerDisplayName,
       * completo: lo tiene delante) y, lo que agrega el proceso principal, el QR
       * del tablero general de pedidos.
       */
      pedido?: { numero: number; cuentaId: number; cliente?: string | null } | null;
    }
  | { mode: 'message'; text: string }
  /** 0066 · La tarjeta del Club en Wallet: el QR ya hecho imagen y el nombre del socio. */
  | { mode: 'wallet'; qr: string; nombre: string }
  | { mode: 'wallet-fin' }
  /*
   * Fidelizacion en la pantalla del cliente.
   *
   * Se anaden modos nuevos en vez de reescribir los que ya hay: 'sale' y
   * 'checkout' llevan meses funcionando en cajas reales y renombrarlos para
   * que la lista quede simetrica habria roto lo que ya sirve a cambio de
   * nada.
   */
  | {
      /** Lo que acaba de ganar esta venta. */
      mode: 'premios';
      items: { tipo: string; nombre: string | null; codigo: string | null; numero: number | null }[];
      negocio?: string | null;
    }
  | {
      /**
       * La dinamica, en la pantalla del CLIENTE.
       *
       * Un solo estado con fases, no cuatro mensajes sueltos: el cliente esta
       * viviendo UNA cosa -un juego-, y partirla obligaba a la pantalla a
       * recomponerla.
       *
       * QUIEN HACE QUE
       *   POS / ADMIN     configura, lanza y recibe el veredicto de SQL.
       *   ESTA PANTALLA   presenta, anima y recoge la intencion del cliente.
       *
       * El cronometro lo corre esta pantalla: es donde esta el boton y donde
       * se mira el numero. Manda de vuelta CUANDO paro -en centesimas
       * enteras-, nunca si gano.
       */
      mode: 'dinamica';
      tipo: 'TIMING' | 'WHEEL';
      fase: 'LISTA' | 'JUGANDO' | 'GIRANDO' | 'RESULTADO';
      nombre: string;
      /** El reto, en una linea. Lo que se lee antes de jugar. */
      reto: string;
      /** Que se puede ganar. Va ANTES del juego: es la razon para jugar. */
      premios: string[];
      /** Solo TIMING: la centesima exacta que hay que clavar. */
      objetivo?: number | null;
      /** Solo WHEEL: las etiquetas de los sectores, en orden de dibujo. */
      sectores?: string[];
      /** Solo en GIRANDO: hacia que sector tiene que parar la rueda. */
      ganadorIndice?: number | null;
      /** Solo en RESULTADO. */
      gano?: boolean;
      mensaje?: string;
      premioGanado?: string | null;
      codigo?: string | null;
      /**
       * Solo TIMING, en RESULTADO: la centesima en la que el cliente paro.
       *
       * Viaja en el estado y no se deja en la ventana que jugo porque el
       * resultado lo miran las DOS -la del cliente y la vista previa-, y
       * porque sin este numero el cliente no sabe que le ha pasado: ve
       * "esta vez no" sin enterarse de por cuanto fallo.
       */
      centesimas?: number | null;
    }
  | {
      /** Como acabo la dinamica. Lo decidio SQL, aqui solo se ensena. */
      mode: 'dinamica-resultado';
      /**
       * De donde viene el resultado.
       *
       * Hoy solo una dinamica llega aqui, pero el campo es explicito a
       * proposito: la pantalla reutiliza el mismo diseno para varios origenes
       * y reutilizar el aspecto no puede costar la semantica. Sin esto,
       * distinguir un premio de dinamica de uno de rifa obligaria a leer el
       * texto del mensaje, que es exactamente como se pierde un dato.
       */
      origen: 'DYNAMIC' | 'REWARD' | 'RAFFLE';
      gano: boolean;
      mensaje: string;
      premio: string | null;
      codigo: string | null;
    };
