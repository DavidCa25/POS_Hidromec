import { ClubWalletLectura } from '../core/club-wallet-lectura';
import {FacturaNueva,ConceptoFactura} from '../app/factura-nueva/factura-nueva.component';
import {ReceiptViewer} from '../app/receipt-viewer/receipt-viewer.component';
import {ReceiptEmail} from '../app/receipt-email/receipt-email.component';
import { distribuirPagoDividido, type PagoAplicado } from '../../shared/pagos';
import {CommercialService} from '../core/commercial.service';
import {CommercialSaleComponent} from '../app/commercial-sale/commercial-sale.component';
import { WxMascotaComponent, type EstadoMascota } from '../app/wx-mascota/wx-mascota.component';
import { WxIlustracionComponent } from '../app/wx-ilustracion/wx-ilustracion.component';
import { ADDON } from '../app/marca/addon';
import type { PackVenta } from '../core/models';
import { Component, HostListener, OnDestroy, OnInit, computed, effect, inject, signal, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { AuthService } from '../services/auth.service';
import { RegisterService } from '../services/register.service';
import { AsistenciaChecarComponent } from '../app/asistencia/checar/asistencia-checar.component';
import { PropinaCobroComponent, PropinaElegida } from '../app/socios/propina-cobro.component';
import {
  CapabilityService, CatalogService, CartCustomer, CartLine, CartService, ClientesVentaService, CustomerDisplayService, LoyaltyAward, MenuCatalogService,
  MenuProduct, ModifierGroup, ModifierOption, PaymentMethod, SaleService,
  SelectedOption, ServiceMode, ShiftService,
  MesaService, MesaSalon,
  CajonService, CreditoCliente,
} from '../core';
import { ClubService } from '../core/club.service';
import { SalidaEfectivo } from '../venta/salida-efectivo/salida-efectivo.component';
import { EntradaEfectivo } from '../venta/entrada-efectivo/entrada-efectivo.component';
import { GranelCantidadComponent } from '../venta/granel-cantidad/granel-cantidad.component';
import { preguntarCajonVoucher } from '../venta/cajon-voucher';
import { SelectorMesasComponent } from '../hospitality/selector-mesas/selector-mesas.component';
import { LicenseService } from '../services/license.service';
import { nombreDeMesa } from '../hospitality/hx';
import { PremiosVenta } from '../loyalty/premios-venta';
import { CuponVenta } from '../loyalty/cupon-venta';
import { ClubClienteComponent } from '../app/club-cliente/club-cliente.component';
import { DevolucionTouch } from './devolucion-touch/devolucion-touch.component';
import {
  Elegida, admiteCantidad, cabeOtra, faltanPorElegir, gruposPendientes,
  maximoCantidad, opcionesElegibles, resumenDeOpciones, topeDeGrupo,
  unidadesElegidas,
} from '../core/opciones';

/*
 * WYBIX TOUCH POS
 *
 * Presentacion nueva sobre el MISMO Core: el carrito es CartService, la venta
 * es SaleService.checkout() (el unico camino), el turno es ShiftService y la
 * pantalla de cliente se alimenta sola. Aqui no hay logica de venta.
 *
 * Ergonomia tactil: objetivos de 44 px minimo y 56 px en las acciones
 * principales, sin hover, sin clic derecho, sin teclado fisico obligatorio.
 * Los mensajes se muestran en la propia pantalla (no hay dialogos del
 * sistema que obliguen a apuntar con un raton).
 */

type Vista = 'menu' | 'cobro';

interface Aviso {
  texto: string;
  /** 'aviso': se hizo, pero hay algo que saber (0099: quedó en negativo). */
  tipo: 'error' | 'ok' | 'aviso';
}

/** 0091 · Una tarjeta de la cuadrícula: el producto o uno de sus paquetes. */
interface TarjetaTouch { clave: string; p: MenuProduct; pack: PackVenta | null }

@Component({
  selector: 'app-touch-pos',
  standalone: true,
  imports: [AsistenciaChecarComponent, PropinaCobroComponent, WxMascotaComponent, WxIlustracionComponent,ReceiptEmail,ReceiptViewer,FacturaNueva,CommercialSaleComponent,CommonModule, FormsModule, PremiosVenta, CuponVenta, SelectorMesasComponent, SalidaEfectivo, EntradaEfectivo, ClubClienteComponent, DevolucionTouch, GranelCantidadComponent],
  templateUrl: './touch-pos.html',
  styleUrls: ['./touch-pos.css'],
})
export class TouchPos implements OnInit, OnDestroy {
  readonly commercial=inject(CommercialService);
  /** 0063 · Club: el descuento en el cobro. */
  readonly club = inject(ClubService);
  /** 0065 · La hoja de devolución. */
  readonly devolviendo = signal(false);
  /** Huecos de marca de un addon de cliente (fondo y mascota); null en Wybix. */
  readonly marca = ADDON;
  readonly fondoClaro = ADDON?.fondoTouch ? `url(${ADDON.fondoTouch.claro})` : null;
  readonly fondoOscuro = ADDON?.fondoTouch ? `url(${ADDON.fondoTouch.oscuro})` : null;
  /** La mascota de marca acompaña el cobro: celebra o se preocupa, y vuelve sola. */
  readonly estadoMascota = signal<EstadoMascota>('idle');
  private relojMascota: ReturnType<typeof setTimeout> | null = null;
  private reaccionar(e: EstadoMascota, ms: number) {
    if (!this.marca?.mascotaEnTouch) return;
    this.estadoMascota.set(e);
    if (this.relojMascota) clearTimeout(this.relojMascota);
    this.relojMascota = setTimeout(() => this.estadoMascota.set('idle'), ms);
  }
  readonly ofertasAbiertas = signal(false);
  /** Promoción tocada en «Ofertas de hoy»: la cuadrícula muestra solo sus productos. */
  readonly ofertaSel = signal<{ nombre: string; ids: number[] } | null>(null);
  verOferta(o: { nombre: string; ids: number[] }) {
    this.ofertaSel.set(o);
    this.termino.set('');
    this.buscando.set(false);
    this.ofertasAbiertas.set(false);
  }
  priced(line:CartLine){return CartService.displayOf(this.cart.activeCart(),line);}
  /** Roles v2: lo que ahorra el cliente con las promociones de esta cuenta (0 mientras se calcula). */
  ahorro(): number { const c = this.cart.activeCart().commercial; return c?.pending ? 0 : Number(c?.quote?.discount ?? 0); }
  /** Por que una promocion no se aplico, visible en el carrito. */
  avisoPromo(): string { return this.cart.activeCart().commercial?.error || ''; }

  /** Si este negocio tiene Servicios encendido. Decide si la agenda existe. */
  readonly caps = inject(CapabilityService);

  private readonly menu = inject(MenuCatalogService);
  /** 0091 · Paquetes con precio de venta y ligues de venta suelta (mismos datos que Retail). */
  private readonly catalogo = inject(CatalogService);
  /** ¿Se vende por peso o medida? El precio se lee «$28 / kg». */
  readonly esGranel = CatalogService.esGranel;
  private readonly cart = inject(CartService);
  private readonly sale = inject(SaleService);
  private readonly shift = inject(ShiftService);
  private readonly cajon = inject(CajonService);
  private readonly licencia = inject(LicenseService);
  protected readonly display = inject(CustomerDisplayService);
  private readonly auth = inject(AuthService);
  readonly registro = inject(RegisterService);
  /* 0071: Checar (Asistencia). */
  checarAbierto = false;
  motivoChecar: string | null = null;
  abrirChecar(motivo: string | null = null): void {
    if (!this.caps.asistencia) return;
    this.motivoChecar = motivo;
    this.checarAbierto = true;
  }
  private readonly router = inject(Router);

  /** A la agenda del día, que en Touch es la pantalla de Servicios. */
  aServicios() { void this.router.navigate(['/touch/servicios']); }

  // ================================================================ MESAS
  /*
   * Una mesa se atiende aqui, en la cuenta normal del carrito marcada con su
   * cuenta de la base (ver `MesaService`). Lo enviado ya esta en cocina y no
   * se toca desde el carrito; lo nuevo se envia con «Enviar a cocina». El
   * cobro es el de siempre, y despues la mesa se libera.
   */
  private readonly mesaSvc = inject(MesaService);
  readonly cuentaMesa = this.mesaSvc.cuentaActiva;
  readonly enviando = signal(false);

  /**
   * Lo que aun no se ha enviado a preparacion. En una cuenta de la base son
   * las lineas sin `enviada`; en un «para llevar» sin cuenta todavia, todas.
   */
  readonly pendientesMesa = computed<CartLine[]>(() => {
    this.cart.version();
    if (this.cuentaMesa()) return this.mesaSvc.pendientes();
    return this.enviaSinMesa() ? this.cart.activeCart().lines.filter(l => l.enviada == null) : [];
  });

  /** «Para llevar» con cocina: se puede enviar a preparacion sin mesa. */
  readonly enviaSinMesa = computed(() => {
    this.cart.version();
    return !this.cuentaMesa() && this.caps.comandas && this.cart.activeCart().serviceMode === 'TAKEAWAY';
  });

  /** «Aqui» sin mesa todavia: el boton de enviar ofrece elegirla. */
  readonly faltaMesa = computed(() => {
    this.cart.version();
    return !this.cuentaMesa() && this.caps.mesas && this.cart.activeCart().serviceMode === 'DINE_IN';
  });

  // ------------------------------------------------- selector de mesas
  readonly eligiendoMesa = signal(false);
  readonly abriendoMesa = signal<number | null>(null);

  /** El boton Mesas: el selector rapido, sin salir de Venta. */
  aMesas() { this.eligiendoMesa.set(true); }
  verSalon() { this.eligiendoMesa.set(false); void this.router.navigate(['/touch/mesas']); }

  async elegirMesa(m: MesaSalon) {
    if (this.abriendoMesa()) return;
    this.abriendoMesa.set(m.id);
    try {
      /* Lo que ya se estaba tomando en esta cuenta pasa a la mesa, salvo que
         esta cuenta ya sea de OTRA mesa: entonces se va a la elegida. */
      const r = await this.mesaSvc.abrirMesa(m.id, this.cuentaMesa() ? undefined : this.cart.activeCart());
      if (!r.ok) { this.mostrar(r.error); return; }
      this.eligiendoMesa.set(false);
      this.mostrar(`${nombreDeMesa(r.datos.titulo)} · ${m.estado === 'LIBRE' ? 'abierta' : 'cuenta cargada'}`, 'ok');
    } finally {
      this.abriendoMesa.set(null);
    }
  }

  async enviarCocina() {
    if (this.enviando()) return;
    this.enviando.set(true);
    try {
      /* Sin cuenta, solo «para llevar» puede enviar: la cuenta se abre AHORA
         y la base le da su numero del dia («Pedido 23 · Para llevar»). */
      const r = await this.mesaSvc.enviar(this.cuentaMesa() ? {} : { sinMesa: this.etiquetaParaLlevar() });
      if (!r.ok) { this.mostrar(r.error); return; }
      const { comandas, sinImprimir } = r.datos;
      const numero = this.cuentaMesa()?.numero;
      if (sinImprimir.length) this.mostrar(`Enviado, pero sin imprimir: ${sinImprimir.join(' · ')}`, 'error');
      else if (numero && comandas) this.mostrar(`Pedido ${numero} enviado a preparación · díselo al cliente`, 'ok');
      else this.mostrar(comandas ? `Enviado a preparación · ${comandas} comanda${comandas > 1 ? 's' : ''}` : 'Guardado en la cuenta', 'ok');
    } finally {
      this.enviando.set(false);
    }
  }

  /* El numero lo pone la base; la etiqueta solo dice que es para llevar. */
  private etiquetaParaLlevar(): string {
    return 'Para llevar';
  }

  /**
   * Donde esta cada linea, dicho en corto: Pendiente, Enviado a Barra, Listo.
   * Solo en cuentas que van a preparacion; una venta de mostrador no lo lleva.
   */
  estadoLinea(l: CartLine): { texto: string; clase: string } | null {
    if (l.enviada == null) {
      return this.cuentaMesa() || this.enviaSinMesa() ? { texto: 'Pendiente', clase: 'es-pendiente' } : null;
    }
    const e = l.prep?.estado;
    if (e === 'LISTA') return { texto: 'Listo', clase: 'es-listo' };
    if (e === 'ENTREGADA') return { texto: 'Entregado', clase: 'es-entregado' };
    if (l.prep?.estacion) return { texto: `Enviado a ${l.prep.estacion}`, clase: 'es-enviado' };
    return { texto: 'Enviado', clase: 'es-enviado' };
  }

  /* Mientras se atiende una cuenta, su estado en cocina se relee solo. */
  private relojCuenta: any = null;
  private refrescarCuenta() {
    if (!this.cuentaMesa() || this.enviando() || this.vista() !== 'menu' || this.eligiendoMesa()) return;
    void this.mesaSvc.refrescar();
  }

  async pedirCuenta() {
    const r = await this.mesaSvc.pedirCuenta();
    this.mostrar(r.ok ? 'Mesa marcada por cobrar' : r.error, r.ok ? 'ok' : 'error');
  }

  // =============================================================== CLIENTE
  /*
   * El cliente de la venta, como en Venta: vive en el carrito
   * (`cart.customer`) y termina en `sales.customer_id`. Con una cuenta de
   * Hospitality se guarda tambien en la cuenta (MesaService.fijarCliente),
   * que es lo que ven la otra caja y el tablero de pedidos. Aqui solo cambia
   * la presentacion: una fila compacta y una hoja con botones grandes.
   */
  private readonly clientesSvc = inject(ClientesVentaService);
  readonly cliente = computed<CartCustomer | null>(() => {
    this.cart.version();
    return this.cart.activeCart().customer ?? null;
  });
  readonly eligiendoCliente = signal(false);
  readonly clientes = signal<CartCustomer[]>([]);
  readonly filtroCliente = signal('');
  readonly cargandoClientes = signal(false);
  readonly clientesFiltrados = computed(() =>
    this.clientesSvc.filtrar(this.clientes(), this.filtroCliente()).slice(0, 30));
  /** Alta minima: nombre y, si se quiere, telefono. */
  readonly nuevoCliente = signal<{ nombre: string; telefono: string; error: string | null } | null>(null);
  readonly guardandoCliente = signal(false);

  async abrirClientes() {
    this.filtroCliente.set('');
    this.nuevoCliente.set(null);
    this.eligiendoCliente.set(true);
    this.cargandoClientes.set(true);
    const r = await this.clientesSvc.listar();
    this.cargandoClientes.set(false);
    if (!r.ok) { this.mostrar(r.error); return; }
    this.clientes.set(r.datos);
  }

  /** Cerrar la hoja NO cambia el cliente elegido. */
  cerrarClientes() {
    this.eligiendoCliente.set(false);
    this.nuevoCliente.set(null);
  }

  async elegirCliente(c: CartCustomer) {
    const r = await this.mesaSvc.fijarCliente(c);
    if (!r.ok) { this.mostrar(r.error); return; }
    this.cerrarClientes();
  }

  async quitarCliente() {
    const r = await this.mesaSvc.fijarCliente(null);
    if (!r.ok) { this.mostrar(r.error); return; }
    this.cerrarClientes();
  }

  empezarAlta() {
    /* Lo que ya se escribio en la busqueda suele ser el nombre. */
    const q = this.filtroCliente().trim();
    const esTelefono = /^[0-9 +()-]{7,}$/.test(q);
    this.nuevoCliente.set({ nombre: !esTelefono && /\p{L}/u.test(q) ? q : '', telefono: esTelefono ? q : '', error: null });
  }

  campoAlta(campo: 'nombre' | 'telefono', v: string) {
    const n = this.nuevoCliente();
    if (n) this.nuevoCliente.set({ ...n, [campo]: v, error: null });
  }

  async guardarCliente() {
    const n = this.nuevoCliente();
    if (!n || this.guardandoCliente()) return;
    this.guardandoCliente.set(true);
    try {
      const r = await this.clientesSvc.crearRapido(n.nombre, n.telefono);
      if (!r.ok) { this.nuevoCliente.set({ ...n, error: r.error }); return; }
      await this.elegirCliente(r.datos);
      this.mostrar(`${r.datos.name} dado de alta`, 'ok');
    } finally {
      this.guardandoCliente.set(false);
    }
  }

  vista = signal<Vista>('menu');
  categoriaSel = signal<number | null>(null);
  buscando = signal(false);
  termino = signal('');
  aviso = signal<Aviso | null>(null);
  private avisoTimer: any;

  // -------------------------------------------------------------- catalogo
  readonly cargando = this.menu.loading;
  readonly errorCatalogo = this.menu.error;
  readonly categorias = this.menu.categories;

  /* Con miles de productos la cuadrícula pinta los primeros y dice cuántos
     hay: pintar 6,000 tarjetas congelaba la pantalla al entrar. */
  static readonly LIMITE_CUADRICULA = 120;
  private readonly coincidencias = computed(() => {
    const t = this.termino().trim();
    if (t) return this.menu.search(t);
    const o = this.ofertaSel();
    if (o) return this.menu.products().filter(p => o.ids.includes(p.id));
    return this.menu.productsOf(this.categoriaSel());
  });
  readonly productos = computed(() => this.coincidencias().slice(0, TouchPos.LIMITE_CUADRICULA));

  /**
   * 0091 · Lo que se pinta en la cuadrícula: cada producto y, junto a él, sus
   * paquetes que se venden enteros (el cartón de 24). Al buscar, «cartón»
   * también encuentra el cartón aunque el producto no lo diga en su nombre.
   */
  readonly tarjetas = computed<TarjetaTouch[]>(() => {
    this.catalogo.loadedAt();
    const out: TarjetaTouch[] = [];
    const vistos = new Set<number>();
    for (const p of this.productos()) {
      out.push({ clave: `p${p.id}`, p, pack: null });
      for (const pack of this.catalogo.packsDe(p.id)) { out.push({ clave: `k${pack.id}`, p, pack }); vistos.add(pack.id); }
    }
    const t = this.termino().trim();
    if (t) {
      const porId = new Map(this.menu.products().map(p => [p.id, p] as const));
      for (const x of this.catalogo.buscarPacks(t)) {
        const p = porId.get(x.product.id);
        if (p && !vistos.has(x.pack.id)) out.push({ clave: `k${x.pack.id}`, p, pack: x.pack });
      }
    }
    return out;
  });
  trackTarjeta = (_: number, t: TarjetaTouch) => t.clave;

  /** Pieza suelta o paquete (venta suelta, 0073), para decirlo en la tarjeta. */
  sueltoDe(p: MenuProduct) { return this.catalogo.sueltoDe(p.id); }
  esPaqueteConPiezas(p: MenuProduct) { return this.catalogo.piezasDe(p.id).length > 0; }

  /** El cartón completo a su precio: lo mismo que escanearlo en Retail. */
  tocarPack(p: MenuProduct, pack: PackVenta) {
    if (this.disponibles(p) < pack.factor && this.hayCuenta(p) && !p.vende_sin_existencias) {
      this.mostrar(`No alcanzan ${pack.factor} ${p.base_uom || 'piezas'} para un ${pack.name}.`);
      return;
    }
    this.cart.addProduct(CatalogService.toPackLineSource(p, pack), pack.factor);
    this.menu.consumeEstimate(p.id, pack.factor);
    this.mostrar(`${p.product_name} · ${pack.name} agregado`, 'ok');
  }
  readonly productosTotal = computed(() => this.coincidencias().length);
  readonly hayProductos = this.menu.hayProductos;
  readonly esqueleto = Array.from({ length: 12 });
  trackProducto = (_: number, p: { id: number }) => p.id;

  // ---------------------------------------------------------------- carrito
  readonly lineas = this.cart.lines;
  readonly totales = this.cart.totals;
  readonly cuentas = this.cart.carts;
  readonly cuentaActiva = this.cart.activeCartId;
  readonly serviceMode = computed(() => { this.cart.version(); return this.cart.activeCart().serviceMode; });

  readonly hayTurno = computed(() => this.shift.shift().open);

  // ----------------------------------------------------------- modificadores
  /** El teclado en pantalla se abre bajo demanda, no ocupa sitio siempre. */

  hoja = signal<MenuProduct | null>(null);
  grupos = signal<ModifierGroup[]>([]);
  /** grupo -> opciones elegidas. */
  seleccion = signal<Map<number, ModifierOption[]>>(new Map());
  cantidadHoja = signal(1);
  notaHoja = signal('');

  /**
   * El precio de la hoja, con la CANTIDAD de cada extra.
   *
   * Multiplicar por la cantidad no es un detalle estetico: `sp_register_sale`
   * recalcula este mismo numero con los `price_delta` de la configuracion y
   * rechaza la venta si no coincide. Sumar dos shots y cobrar uno terminaria
   * en "el precio no coincide con sus opciones" al cobrar.
   */
  readonly precioHoja = computed(() => {
    const p = this.hoja();
    if (!p) return 0;
    const sizeGroup = this.grupos().find(g => g.role === 'SIZE');
    const size = sizeGroup ? this.seleccion().get(sizeGroup.id)?.[0] : undefined;
    const variant = this.commercial.data()?.optionIds.find((o:any) => o.id === size?.id)?.uuid;
    let precio = this.commercial.catalogPrice(p.id, Number(p.price), variant);
    if (precio === null) return null;
    for (const [gid, opts] of this.seleccion()) {
      const g = this.grupos().find(x => x.id === gid);
      const conCantidad = !!g && admiteCantidad(g);
      for (const o of opts) {
        precio += Number(o.price_delta || 0) * (conCantidad ? (this.cantidades().get(o.id) || 1) : 1);
      }
    }
    return precio * this.cantidadHoja();
  });

  /** Grupos obligatorios que aun no tienen eleccion. */
  /* La regla vive en `core/opciones.ts`, compartida con Retail. Estaba escrita
     solo aqui, y por eso Retail no la tenia: anadia sus lineas sin variante y
     las ventas de productos con receta por tamano se rechazaban diciendo que
     no habia receta. Una sola regla, dos pantallas. */
  readonly faltantes = computed(() => faltanPorElegir(this.grupos(), this.seleccion()));

  readonly puedeAgregar = computed(() => this.faltantes().length === 0 && this.precioHoja() !== null);

  // ------------------------------------------------------------------ cobro
  metodo = signal<PaymentMethod>('EFECTIVO');
  recibido = signal<string>('');
  /** 0069: el numero de pedido de Uber Eats / Didi / Rappi (opcional). Con el,
      Liquidaciones de plataforma empareja la venta con el pedido sin dudar. */
  pedidoPlataforma = signal<string>('');
  cobrando = signal(false);

  readonly recibidoNum = computed(() => Number(this.recibido() || 0));
  /* ---------------------------------------------------------------------
     Pago dividido. La persona solo escribe lo que recibió por método:
     el efectivo que le dieron y lo que pasó por tarjeta (o transferencia,
     plataforma). Un método que no ha tecleado se llena solo con lo que
     falta; del efectivo sale lo aplicado y el cambio. Nada de «importe de
     este pago» y «recibido» por separado.
     --------------------------------------------------------------------- */
  readonly pagoMixto = signal(false);
  /**
   * 0081 · El crédito del cliente de la cuenta, si una parte queda «A
   * crédito» («trae $100 de $150»). Se consulta al elegir el método; la base
   * lo vuelve a validar al cobrar.
   */
  readonly creditoCliente = signal<CreditoCliente | null>(null);
  readonly metodosMixtos = signal<PagoAplicado['method'][]>([]);
  readonly capturados = signal<Partial<Record<PagoAplicado['method'], number>>>({});
  /** La distribución completa (regla compartida con Retail en shared/pagos). */
  private readonly dividido = computed(() => distribuirPagoDividido(this.totales().total, this.metodosMixtos(), this.capturados()));
  /** Lo que muestra cada campo: tecleado o calculado. */
  readonly montosMixtos = computed(() => { const d = this.dividido(); return { valores: d.valores, auto: d.auto }; });
  /** Distribución que se registra: el efectivo aplica solo lo que falta. */
  readonly pagos = computed<PagoAplicado[]>(() => this.dividido().pagos);
  readonly saldoPagos = computed(() => this.dividido().saldo);
  /** 0079 · La propina elegida (no suma al total de la venta). */
  readonly propina = signal<PropinaElegida | null>(null);
  private readonly propinaEfectivo = computed(() => this.propina()?.metodo === 'EFECTIVO' ? this.propina()!.monto : 0);
  readonly cambio = computed(() => this.pagoMixto() ? this.dividido().cambio : Math.max(0,this.recibidoNum()-this.totales().total-this.propinaEfectivo()));
  alternarMixto(enabled:boolean) {
    if(this.cobrando())return;
    this.pagoMixto.set(enabled); this.capturados.set({}); this.recibido.set(''); this.creditoCliente.set(null);
    this.metodosMixtos.set(enabled ? ['EFECTIVO','TARJETA'] : []);
    this.metodo.set('EFECTIVO');
  }
  /** Cómo se llama cada método en el cobro (`recibido`: el campo de efectivo dice lo que dio). */
  etiquetaPago(m: PagoAplicado['method'], recibido = false): string {
    const e: Record<PagoAplicado['method'], string> = {
      EFECTIVO: recibido ? 'Efectivo recibido' : 'Efectivo', TARJETA: 'Tarjeta', TRANSFERENCIA: 'Transferencia',
      PLATAFORMA: 'Plataforma', CREDITO: 'A crédito',
    };
    return e[m];
  }
  /** Enfocar un método: el teclado escribe sobre él desde cero. */
  enfocarPago(m:PagoAplicado['method']) { if(this.cobrando())return; this.metodo.set(m); this.recibido.set(''); }
  metodoIncluido(m:PaymentMethod) { return this.pagoMixto() ? this.metodosMixtos().includes(m as PagoAplicado['method']) : this.metodo()===m; }
  aplicarEntrada(value:string) {
    this.recibido.set(value);
    if(!this.pagoMixto())return;
    const m=this.metodo() as PagoAplicado['method'], n=Number(value);
    this.capturados.update(c=>{ const x={...c}; if(value===''||!Number.isFinite(n)) delete x[m]; else x[m]=n; return x; });
  }
  readonly errorPagos = computed(() => {
    if(!this.pagoMixto()) return '';
    const aCredito = this.dividido().valores.CREDITO ?? 0;
    const cr = this.creditoCliente();
    if (this.metodosMixtos().includes('CREDITO') && cr && aCredito > cr.disponible + 0.001)
      return `Lo que queda a crédito supera su disponible (${cr.disponible.toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })}).`;
    return this.dividido().error;
  });
  readonly alcanza = computed(() => this.pagoMixto() ? !this.errorPagos() : this.metodo() !== 'EFECTIVO' || this.recibidoNum() >= this.totales().total + this.propinaEfectivo());

  /** Sugerencias de billete: el importe exacto y los redondeos utiles. */
  readonly sugerencias = computed(() => {
    const t = this.pagoMixto() ? this.faltaPara(this.metodo() as PagoAplicado['method']) : this.totales().total;
    if (this.pagoMixto() && this.metodo() !== 'EFECTIVO') return t > 0 ? [t] : [];
    if (t <= 0) return [];
    const base = [Math.ceil(t), 50, 100, 200, 500, 1000];
    return [...new Set(base.filter(v => v >= t))].sort((a, b) => a - b).slice(0, 4);
  });

  /** Lo que le falta cubrir a un método con lo que ya llevan los demás. */
  faltaPara(m:PagoAplicado['method']) {
    const cap=this.capturados();
    const otros=this.metodosMixtos().filter(x=>x!==m).reduce((a,x)=>a+(cap[x]??0),0);
    return Math.max(0,Math.round((this.totales().total-otros)*100)/100);
  }

  private offBarcode: (() => void) | null = null;

  async ngOnInit() {
    void this.display.cargarSonido();
    /* 0091 · Paquetes y venta suelta: se leen aparte, sin detener la pantalla. */
    void this.catalogo.load();
    // Identidad de caja de esta maquina. Sin esto la venta viajaria sin
    // register_id y SQL la asignaria a la primera caja: en una sucursal con
    // varias cajas, el turno y el corte quedarian en la caja equivocada.
    // Retail lo carga desde el Dashboard; Touch no pasa por el.
    await this.registro.load();
    // FORZADO: el catalogo trae el stock, y el stock cambia fuera de esta
    // pantalla -se edita en Inventario, entra por una compra, lo consume otra
    // caja-. `load()` sin forzar corta en cuanto hay productos en memoria, asi
    // que se leia UNA vez por sesion: se corregia el inventario, se volvia a
    // Touch y el producto seguia diciendo "Agotado" hasta reiniciar la app.
    await this.menu.load(true);

    // Si esta caja no tiene turno, se pide abrirlo AL ENTRAR, con la misma
    // hoja que abre el boton de la barra. Antes solo se avisaba al llegar al
    // cobro: el cajero montaba la cuenta entera para descubrir ahi que no
    // podia cobrarla. Retail ya lo pedia al entrar; esto lo iguala.
    // La hoja se puede cerrar para mirar el menu: lo que no se puede es
    // cobrar, y de eso se encarga `irACobro`.
    if (!(await this.shift.refresh())) this.abrirTurno.set(true);

    this.relojCuenta = setInterval(() => this.refrescarCuenta(), 10000);

    const api = (window as any).electronAPI;
    if (api?.onBarcodeScan) {
      const off = api.onBarcodeScan((payload: any) => {
        const code = String(payload?.code || '').trim();
        if (!code) return;
        this.porCodigo(code);
      });
      this.offBarcode = typeof off === 'function' ? off : null;
    }
  }

  ngOnDestroy() {
    if (this.relojMascota) clearTimeout(this.relojMascota);
    clearInterval(this.relojCuenta);
    try { this.offBarcode?.(); } catch { /* noop */ }
    this.offBarcode = null;
    clearTimeout(this.avisoTimer);
  }

  /** Scanner fisico: sigue funcionando aunque no haya teclado a la vista. */
  private porCodigo(code: string) {
    /* 0066 · La tarjeta del Club (Wallet) identifica al cliente de la cuenta. */
    if (ClubWalletLectura.esCodigo(code)) { void this.clientePorTarjeta(code); return; }
    const p = this.menu.findByBarcode(code);
    if (!p) { this.mostrar(`Sin coincidencia para ${code}`, 'error'); return; }
    this.tocar(p);
  }

  private async clientePorTarjeta(code: string) {
    const r = await ClubWalletLectura.cliente(code, this.clientesSvc);
    if (!r.ok) { this.mostrar(r.error, 'error'); return; }
    const f = await this.mesaSvc.fijarCliente(r.cliente);
    if (!f.ok) { this.mostrar(f.error, 'error'); return; }
    this.mostrar(`Tarjeta del Club: ${r.cliente.name}`, 'ok');
  }

  private mostrar(texto: string, tipo: Aviso['tipo'] = 'error') {
    this.aviso.set({ texto, tipo });
    clearTimeout(this.avisoTimer);
    this.avisoTimer = setTimeout(() => this.aviso.set(null), tipo === 'ok' ? 1800 : 3200);
  }

  // ============================================================ CATALOGO

  elegirCategoria(id: number | null) {
    this.ofertaSel.set(null);
    this.categoriaSel.set(id);
    this.termino.set('');
    this.buscando.set(false);
  }

  alternarBusqueda() {
    const b = !this.buscando();
    this.buscando.set(b);
    if (!b) this.termino.set('');
    /* Al abrir, el foco va al campo: el teclado en pantalla sube solo y el
       fisico escribe directamente. */
    if (b) setTimeout(() => document.getElementById('tp-buscar')?.focus(), 0);
  }

  cerrarBusqueda() {
    this.buscando.set(false);
    this.termino.set('');
  }

  agotado(p: MenuProduct): boolean {
    /* Venta Esencial: se vende lo vendible aunque no haya existencia (el
       inventario no se administra en ese modo). No cambia ningun producto. */
    if (this.licencia.ventaEsencial) return false;
    /* 0099 · Vender sin existencias: se ofrece y se cobra; la caja avisa. */
    if (p.vende_sin_existencias) return false;
    return p.available_units <= 0;
  }

  /** 0099 · Se va a vender más de lo que hay: se dice, sin detener la venta. */
  private sinExistencias(p: MenuProduct, cuantas = 1): boolean {
    return !!p.vende_sin_existencias && this.hayCuenta(p) && Number(p.available_units) < cuantas;
  }
  private avisoNegativo(p: MenuProduct): string {
    return p.inventory_mode === 'RECIPE' && p.limita_nombre
      ? `${p.product_name} agregado · falta ${p.limita_nombre}: quedará en negativo`
      : `${p.product_name} agregado · sin existencias: quedará en negativo`;
  }

  /**
   * Por que no se puede vender. En una receta, "agotado" no dice nada util:
   * el producto no tiene existencias propias y quien esta en la barra no puede
   * adivinar cual de los ingredientes falta ni cuanto. Se nombra el que se
   * acaba primero y se dan las dos cifras.
   */
  porQueAgotado(p: MenuProduct): string {
    if (p.inventory_mode === 'RECIPE' && p.limita_nombre) {
      const hay = `${p.limita_stock ?? 0} ${p.limita_uom ?? ''}`.trim();
      const pide = `${p.limita_necesita ?? 0} ${p.limita_uom ?? ''}`.trim();
      return `Falta ${p.limita_nombre}: hay ${hay} y cada uno lleva ${pide}`;
    }
    return `${p.product_name} está agotado`;
  }

  pocas(p: MenuProduct): boolean {
    return p.available_units > 0 && p.available_units <= 5;
  }

  /**
   * Si tiene sentido poner un numero en la tarjeta.
   *
   * Un producto sin inventario (NONE) llega con 999999 de centinela: no se
   * cuenta y escribirlo seria ruido.
   */
  hayCuenta(p: MenuProduct): boolean {
    return p.inventory_mode !== 'NONE' && Number(p.available_units) < 999999;
  }

  /**
   * Cuantas se pueden despachar. En una receta son las que alcanzan los
   * ingredientes -con conversion y merma-, no su stock propio, que es 0.
   */
  disponibles(p: MenuProduct): number {
    return Math.max(0, Math.floor(Number(p.available_units) || 0));
  }

  /**
   * Icono de un renglón del buscador (lista compacta).
   *
   * Sale del modo de inventario: una receta se ve como receta y un servicio
   * como servicio. El mosaico y la hoja de opciones ya no lo usan: sin foto
   * muestran su ilustración (`wx-ilustracion`, shared/ilustraciones.ts).
   */
  icono(p: MenuProduct): string {
    if (p.inventory_mode === 'RECIPE') return 'ph-cooking-pot';
    if (p.inventory_mode === 'NONE') return 'ph-hand-heart';
    return 'ph-package';
  }

  /** Etiqueta corta del grupo para la hoja de opciones. */
  reglaGrupo(g: ModifierGroup): string {
    if (g.required || g.min_select > 0) return 'Obligatorio';
    if (g.max_select > 1) return `Hasta ${g.max_select}`;
    return 'Opcional';
  }

  /**
   * Un toque en el producto.
   *
   * Sin opciones obligatorias entra directo al carrito: es el caso comun del
   * mostrador y no debe costar dos toques.
   */
  tocar(p: MenuProduct) {
    if (this.agotado(p)) { this.mostrar(this.porQueAgotado(p)); return; }
    if (this.menu.needsChoice(p)) { this.abrirHoja(p); return; }
    if (this.commercial.catalogPrice(p.id, p.price) === null) {
      this.mostrar('Este producto no tiene precio en el canal seleccionado.');
      return;
    }
    /* A granel se pregunta cuánto, igual que en Retail. */
    if (CatalogService.esGranel(p)) {
      this.granel.set({ p, precio: Number(this.commercial.catalogPrice(p.id, p.price) ?? p.price) });
      return;
    }
    const negativo = this.sinExistencias(p);
    this.agregar(p, 1, [], null);
    this.mostrar(negativo ? this.avisoNegativo(p) : `${p.product_name} agregado`, negativo ? 'aviso' : 'ok');
  }

  /** «¿Cuánto?» abierta para un producto a granel. */
  readonly granel = signal<{ p: MenuProduct; precio: number } | null>(null);

  cerrarGranel(q: number | null) {
    const g = this.granel();
    this.granel.set(null);
    if (!g || q == null) return;
    const negativo = this.sinExistencias(g.p, q);
    this.agregar(g.p, q, [], null);
    this.mostrar(negativo ? this.avisoNegativo(g.p) : `${g.p.product_name} agregado`, negativo ? 'aviso' : 'ok');
  }

  /** Toque largo o boton de opciones: abre la hoja aunque no sea obligatoria. */
  abrirHoja(p: MenuProduct) {
    this.hoja.set(p);
    this.grupos.set(this.menu.groupsOf(p.id));
    this.cantidadHoja.set(1);
    this.notaHoja.set('');
    // Preselecciona lo obligatorio de un solo valor: menos toques.
    const sel = new Map<number, ModifierOption[]>();
    // Los grupos que se resuelven solos (obligatorio, unico, una sola opcion).
    for (const p of gruposPendientes(this.grupos())) {
      if (p.automatico) sel.set(p.grupo.id, [opcionesElegibles(p.grupo)[0]]);
    }
    this.seleccion.set(sel);
  }

  cerrarHoja() {
    this.cantidades.set(new Map());
    this.hoja.set(null);
    this.grupos.set([]);
    this.seleccion.set(new Map());
  }

  elegido(g: ModifierGroup, o: ModifierOption): boolean {
    return (this.seleccion().get(g.id) || []).some(x => x.id === o.id);
  }

  /**
   * Lo elegido de un grupo, con su cantidad.
   *
   * La seleccion y las cantidades viven en dos mapas distintos -uno por grupo,
   * otro por opcion- y la regla del tope necesita verlos juntos.
   */
  private elegidasDe(g: ModifierGroup): Elegida[] {
    const conCantidad = admiteCantidad(g);
    return (this.seleccion().get(g.id) || []).map(o => ({
      optionId: o.id,
      quantity: conCantidad ? (this.cantidades().get(o.id) || 1) : 1,
    }));
  }

  /**
   * Alterna una opcion respetando el tope del grupo, contado en UNIDADES.
   *
   * Antes se comparaba `actuales.length` contra `max_select`, es decir nombres
   * distintos contra un tope de unidades. Con `max_select = 3` eso dejaba
   * entrar Espresso x3 + Azucar x3, nueve shots en un vaso.
   *
   * Y el tope se leia crudo: si `max_select` llegaba sin valor, `undefined`
   * no era 1 ni era mayor que la cuenta, asi que la segunda opcion del grupo
   * ni sustituia ni se anadia. Se quedaba bloqueado sin decir por que.
   */
  /** Una opción sin existencia se ofrece igual si el producto de la hoja se vende sin existencias (0099). */
  opcionAgotada(o: ModifierOption): boolean {
    if (this.licencia.ventaEsencial || this.hoja()?.vende_sin_existencias) return false;
    return o.available_units <= 0;
  }

  alternarOpcion(g: ModifierGroup, o: ModifierOption) {
    if (this.opcionAgotada(o)) { this.mostrar(`${o.name} no está disponible`); return; }
    const tope = topeDeGrupo(g);
    this.seleccion.update(mapa => {
      const n = new Map(mapa);
      const actuales = [...(n.get(g.id) || [])];
      const idx = actuales.findIndex(x => x.id === o.id);

      if (idx >= 0) {
        // Quitarla siempre se puede, y con ella su cantidad.
        actuales.splice(idx, 1);
        this.cantidades.update(c => { const m = new Map(c); m.delete(o.id); return m; });
      } else if (tope <= 1) {
        // Eleccion unica: elegir sustituye.
        for (const x of actuales) {
          this.cantidades.update(c => { const m = new Map(c); m.delete(x.id); return m; });
        }
        actuales.length = 0;
        actuales.push(o);
      } else if (cabeOtra(g, this.elegidasDe(g), o.id)) {
        actuales.push(o);
      } else {
        this.mostrar(`Máximo ${tope} en ${g.name}`);
        return mapa;
      }
      n.set(g.id, actuales);
      return n;
    });
  }

  masHoja(delta: number) {
    this.cantidadHoja.update(q => Math.max(1, q + delta));
  }

  /* ------------------------------------------------------ cantidad por extra
     Dos shots son dos shots: suman 2 x 30 g de cafe y 2 x $10. Sin esto, un
     extra solo se podia pedir una vez y "doble shot" habia que configurarlo
     como una opcion aparte, con su propia cantidad duplicada a mano.

     Solo tiene sentido donde el efecto SUMA consumo: no existe "dos veces sin
     azucar" ni "dos tamanos". */
  cantidades = signal<Map<number, number>>(new Map());

  admiteCantidad(g: ModifierGroup): boolean { return admiteCantidad(g); }
  maximoDe(g: ModifierGroup): number { return maximoCantidad(g); }

  cantidadDe(o: ModifierOption): number { return this.cantidades().get(o.id) || 1; }

  /**
   * Sube o baja la cantidad de una opcion ya elegida.
   *
   * El tope es del GRUPO y se cuenta en unidades: con maximo 3 y Azucar x1 ya
   * puesto, Espresso llega hasta 2. Antes cada opcion se topaba por separado
   * contra el mismo maximo, asi que tres opciones podian llegar a nueve.
   */
  cambiarCantidad(g: ModifierGroup, o: ModifierOption, delta: number) {
    if (!this.elegido(g, o)) return;
    const actual = this.cantidadDe(o);

    if (delta > 0) {
      // Lo que cabe ademas de lo que ya hay puesto, esta opcion incluida.
      const otras = this.elegidasDe(g).filter(e => e.optionId !== o.id);
      const libre = topeDeGrupo(g) - unidadesElegidas(otras) - actual;
      if (libre <= 0) { this.mostrar(`Máximo ${topeDeGrupo(g)} en ${g.name}`); return; }
    }

    const nueva = Math.max(1, actual + delta);
    this.cantidades.update(m => { const n = new Map(m); n.set(o.id, nueva); return n; });
  }

  /** Lo que suman las opciones elegidas, para verlo antes de agregar. */
  readonly extraHoja = computed(() => {
    let total = 0;
    for (const g of this.grupos()) {
      for (const o of (this.seleccion().get(g.id) || [])) {
        total += Number(o.price_delta || 0) * (this.cantidades().get(o.id) || 1);
      }
    }
    return total;
  });

  /** Resumen de la linea del carrito, con su precio por extra. */
  resumenOpciones(l: CartLine) { return resumenDeOpciones(l.options); }

  /**
   * Avisa si la combinacion elegida no alcanza, nombrando el ingrediente.
   *
   * El catalogo dice si el producto se puede ofrecer -receta base-; esto dice
   * si ESTA combinacion se puede preparar. Un latte puede estar disponible y
   * la leche de almendra que eligio el cliente estar agotada.
   */
  /** 0099 · Lo que falta en la combinación de la hoja, si se vende sin existencias. */
  private negativoDeLaHoja: string | null = null;

  private async alcanzaLaSeleccion(productId: number, opciones: SelectedOption[]): Promise<boolean> {
    const hosp = (window as any).wybix;
    if (typeof hosp?.catalog?.disponibilidad !== 'function') return true;
    try {
      const rs = await hosp.catalog.disponibilidad({
        productId,
        options: opciones.map(o => ({ optionId: o.optionId, quantity: o.quantity })),
      });
      const d = rs?.data;
      if (!rs?.success || !d) return true;
      if (Number(d.disponible) > 0) return true;
      /* 0099 · Se vende sin existencias: se avisa al agregar, no se detiene. */
      if (d.vende_sin_existencias) { this.negativoDeLaHoja = d.motivo || 'sin existencias'; return true; }
      this.mostrar(d.motivo || 'No hay existencias para esta combinación');
      return false;
    } catch (e) {
      // La venta vuelve a validar dentro de su transaccion: esto es UX.
      console.error('[TOUCH] No se pudo consultar la disponibilidad:', e);
      return true;
    }
  }

  confirmarHoja() {
    const p = this.hoja();
    if (!p) return;
    if (!this.puedeAgregar()) {
      this.mostrar(this.faltantes().length ? `Falta elegir ${this.faltantes()[0].name}` : 'Este producto no tiene precio en el canal seleccionado.');
      return;
    }
    const opciones: SelectedOption[] = [];
    for (const g of this.grupos()) {
      for (const o of (this.seleccion().get(g.id) || [])) {
        opciones.push({
          groupId: g.id, optionId: o.id, groupName: g.name, optionName: o.name,
          priceDelta: Number(o.price_delta || 0),
          quantity: this.admiteCantidad(g) ? this.cantidadDe(o) : 1,
        });
      }
    }

    // Con la seleccion completa se pregunta si ALCANZA, antes de meterla al
    // carrito. Asi el mensaje nombra el ingrediente que falta en vez de
    // fallar al cobrar con un error generico.
    this.negativoDeLaHoja = null;
    this.alcanzaLaSeleccion(p.id, opciones).then(ok => {
      if (!ok) return;
      const negativo = this.negativoDeLaHoja || (this.sinExistencias(p, this.cantidadHoja()) ? 'sin existencias' : null);
      this.agregar(p, this.cantidadHoja(), opciones, this.notaHoja().trim() || null);
      this.cerrarHoja();
      if (negativo) this.mostrar(`${p.product_name} agregado · ${negativo === 'sin existencias' ? 'sin existencias' : negativo.replace(/.$/, '')}: quedará en negativo`, 'aviso');
      else this.mostrar(`${p.product_name} agregado`, 'ok');
    });
  }

  private agregar(p: MenuProduct, qty: number, opciones: SelectedOption[], nota: string | null) {
    const linea = this.cart.addProduct({
      productId: p.id,
      productName: p.product_name,
      unitPrice: Number(p.price),
      catalogPrice: Number(p.price),
      claveProdServ: p.clave_prod_serv ?? null,
      claveUnidad: p.clave_unidad ?? null,
      objetoImpuesto: p.objeto_impuesto ?? null,
      tasaIva: p.tasa_iva ?? null,
      inventoryMode: p.inventory_mode,
      decimal: CatalogService.esGranel(p),
    }, qty, opciones);
    if (nota) linea.note = nota;
    // La disponibilidad mostrada baja al instante; el stock real lo valida SQL.
    this.menu.consumeEstimate(p.id, qty);
  }

  // ============================================================== CARRITO

  mas(l: CartLine, delta: number) {
    if (l.enviada != null) { this.mostrar('Eso ya se envió: para quitarlo, cancela su comanda'); return; }
    if (l.qty + delta <= 0) { this.cart.removeLine(l); return; }
    this.cart.adjustQty(l, delta);
  }

  quitar(l: CartLine) {
    this.cart.removeLine(l);
  }

  vaciar() {
    if (!this.lineas().length) return;
    /* En una mesa solo se vacia lo que no se ha enviado: lo enviado esta en
       la cuenta de la base y en cocina. */
    if (this.cuentaMesa()) {
      for (const l of this.pendientesMesa()) this.cart.removeLine(l);
      return;
    }
    this.cart.clearActive();
  }

  nuevaCuenta() {
    if (!this.cart.createCart()) this.mostrar(`Máximo ${CartService.MAX_CARTS} cuentas abiertas`);
  }

  cambiarCuenta(id: number) {
    this.cart.switchTo(id);
  }

  readonly nombreDeMesa = nombreDeMesa;

  etiquetaCuenta(id: number, i: number): string {
    const mesa = this.cuentas().find(c => c.id === id)?.meta?.['cuentaMesa'] as { titulo?: string } | undefined;
    return mesa?.titulo ? nombreDeMesa(mesa.titulo) : `Cuenta ${i + 1}`;
  }

  itemsDe(c: { lines: CartLine[] }): number {
    return c.lines.reduce((a, l) => a + l.qty, 0);
  }

  /**
   * AQUI con mesas: si la cuenta aun no tiene mesa, se elige aqui mismo.
   * PARA LLEVAR no pide mesa ni envia nada al elegirse: enviar es un boton.
   * Una cuenta que ya es de una mesa sigue siendo «aqui».
   */
  fijarServicio(m: ServiceMode) {
    const mesa = this.cuentaMesa()?.mesaId;
    if (m === 'DINE_IN' && this.caps.mesas && !mesa) {
      this.cart.setServiceMode('DINE_IN');
      this.eligiendoMesa.set(true);
      return;
    }
    if (m === 'DINE_IN' && mesa) { this.cart.setServiceMode('DINE_IN'); return; }
    this.cart.setServiceMode(this.serviceMode() === m ? null : m);
  }

  // ================================================================ COBRO

  /**
   * Cuantas lineas que van a preparacion aun no se enviaron, si se pidio
   * cobrar asi. La caja no cobra en silencio algo que la cocina nunca
   * recibio: pregunta.
   */
  readonly sinEnviar = signal<number | null>(null);

  async irACobro() {
    if (!this.lineas().length) { this.mostrar('Agrega productos antes de cobrar'); return; }
    const ok = await this.shift.ensureOpen();
    if (!ok) { this.mostrar('Abre el turno de esta caja antes de vender'); return; }
    /* Solo donde se puede enviar: una cuenta, o un «para llevar» con cocina.
       Un producto sin estacion (una botella de agua) no cuenta. */
    if (this.cuentaMesa() || this.enviaSinMesa()) {
      const pend = await this.mesaSvc.pendientesDePreparacion(this.cart.activeCart().lines);
      if (pend.length) { this.sinEnviar.set(pend.length); return; }
    }
    this.abrirCobro();
  }

  private abrirCobro() {
    this.pagoMixto.set(false);this.metodosMixtos.set([]);this.capturados.set({});
    this.recibido.set('');
    this.pedidoPlataforma.set('');
    this.metodo.set('EFECTIVO');
    this.vista.set('cobro');
  }

  /** «Enviar y cobrar»: el envio de siempre (sin duplicar), y luego el cobro. */
  async enviarYCobrar() {
    this.sinEnviar.set(null);
    await this.enviarCocina();
    const quedan = await this.mesaSvc.pendientesDePreparacion(this.cart.activeCart().lines);
    if (quedan.length) return; // el envio fallo y ya se dijo por que: no se cobra a ciegas
    this.abrirCobro();
  }

  volverAlMenu() {
    this.vista.set('menu');
  }

  /** Teclado numerico propio: no depende del teclado del sistema. */
  tecla(t: string) {
    if(this.cobrando())return;
    const v=this.recibido(); let n=t==='C'?'':t==='<'?v.slice(0,-1):t==='.'?(v.includes('.')?v:(v||'0')+'.'):(v==='0'?t:v+t);
    if(n.length>9 || /\.\d{3,}$/.test(n))return;
    this.aplicarEntrada(n);
  }
  usarSugerencia(v:number) { if(!this.cobrando())this.aplicarEntrada(String(v)); }
  elegirMetodo(m:PaymentMethod) {
    if(this.cobrando())return;
    if(this.pagoMixto()) {
      const pm=m as PagoAplicado['method'];
      if(!['EFECTIVO','TARJETA','TRANSFERENCIA','PLATAFORMA','CREDITO'].includes(pm))return;
      const ms=this.metodosMixtos();
      if(!ms.includes(pm)) {
        if(ms.length>=4)return;
        if(pm==='CREDITO') { void this.agregarCredito(); return; }
        this.metodosMixtos.set([...ms,pm]); this.enfocarPago(pm); return;
      }
      // Tocar el método que ya se está editando lo quita (si queda al menos uno).
      if(this.metodo()===pm && ms.length>1) {
        if(pm==='CREDITO') this.creditoCliente.set(null);
        this.metodosMixtos.set(ms.filter(x=>x!==pm));
        this.capturados.update(c=>{ const x={...c}; delete x[pm]; return x; });
        this.enfocarPago(this.metodosMixtos()[0]);
        return;
      }
      this.enfocarPago(pm);
      return;
    }
    this.metodo.set(m);
    if(m!=='EFECTIVO')this.recibido.set('');
  }

  /**
   * «A crédito» en el pago dividido: necesita al cliente de la cuenta y que
   * se le pueda fiar. Sin cliente, se abre la hoja para elegirlo; sin
   * crédito, se dice por qué y no se agrega.
   */
  private async agregarCredito() {
    const cli = this.cliente();
    if (!cli) { this.mostrar('Elige el cliente de la cuenta para dejar una parte a crédito'); void this.abrirClientes(); return; }
    const r = await this.clientesSvc.creditoDe(cli.id);
    if (!r.ok) { this.mostrar(r.error); return; }
    if (r.datos.motivo) { this.mostrar(`${cli.name}: ${r.datos.motivo}`); return; }
    this.creditoCliente.set(r.datos);
    this.metodosMixtos.update(ms => [...ms, 'CREDITO']);
    this.enfocarPago('CREDITO');
  }

  async confirmar() {
    if (this.cobrando()) return;
    if (!this.alcanza()) { this.mostrar('El importe recibido no alcanza'); return; }
    this.cobrando.set(true);
    /* Se lee ANTES de cobrar: `checkout` cierra la cuenta activa, y con ella
       se iria saber de que mesa era. */
    const mesa = this.cuentaMesa();
    try {
      const res = await this.sale.checkout({
        method: this.pagoMixto() ? 'MIXTO' : this.metodo(),
        payments: this.pagoMixto() ? this.pagos().filter(p=>p.amount>0)
          : this.metodo()==='PLATAFORMA' && this.pedidoPlataforma().trim()
            ? [{ method: 'PLATAFORMA' as const, amount: this.totales().total, reference: this.pedidoPlataforma().trim().slice(0, 100) }]
            : undefined,
        /* Con tarjeta o transferencia se cobra el total exacto. Mandar `null`
           hacia que `SaleService.validate` lo rechazara como «dinero recibido
           insuficiente», y Touch no podia cobrar mas que en efectivo. */
        received: this.metodo() === 'EFECTIVO' ? this.recibidoNum() : this.totales().total,
        /* 0081: la parte a crédito es del cliente de la cuenta. */
        creditCustomerId: this.pagoMixto() && this.pagos().some(p => p.method === 'CREDITO') ? (this.cliente()?.id ?? null) : null,
        tip: this.pagoMixto() ? null : this.propina(),
      }, {
        openDrawer: this.pagoMixto() ? this.pagos().some(p=>p.method==='EFECTIVO'&&p.amount>0) : this.metodo()==='EFECTIVO',
        autoPrint: true,
      });

      /* 0071: la regla «checar entrada antes de cobrar» abre Checar ahi mismo. */
      if (!res.ok && res.motivo === 'ASISTENCIA_SIN_ENTRADA') { this.abrirChecar(res.error || null); return; }
      /* 0087: quien cobra decidió no capturar la receta; la cuenta sigue intacta. */
      if (!res.ok && res.motivo === 'RECETA_CANCELADA') return;
      if (!res.ok) { this.reaccionar('error', 3500); this.mostrar(res.error || 'No se pudo registrar la venta'); return; }

      /* La venta ya esta. Enlazarla libera la mesa; si fallara, se dice y la
         mesa se libera despues desde el salon: nada se deshace. */
      if (mesa) {
        const e = await this.mesaSvc.enlazarCobro(mesa.id, res.saleId ?? null);
        if (!e.ok) this.mostrar(e.error, 'error');
      }
      await preguntarCajonVoucher(this.sale, this.pagoMixto() ? this.pagos().filter(p => p.amount > 0).map(p => p.method) : [this.metodo()]);

      this.clienteFactura=res.customer??null;
      this.conceptosFactura=(res.lines??[]).map(l=>({description:l.productName,quantity:l.qty,unitPrice:l.unitPrice,claveProdServ:l.claveProdServ,claveUnidad:l.claveUnidad,taxObject:l.objetoImpuesto,taxRate:l.tasaIva}));
      this.propina.set(null);
      if (res.propinaError) this.mostrar(`La venta quedó; la propina no: ${res.propinaError}`, 'error');
      if (res.saludError) this.mostrar(res.saludError, 'error');
      const cambio = res.change ?? 0;
      this.ultimoCambio.set(cambio);
      this.ultimoFolio.set(res.saleId ?? null);
      this.ultimoPedido.set(mesa?.numero ?? null);
      this.vista.set('menu');
      this.recibido.set('');
      // El catalogo cambio: se recarga en segundo plano para refrescar
      // existencias y disponibilidad derivada.
      this.menu.load(true);
      this.mostrarCambio.set(true);
      this.reaccionar('exito', 3200);
      /* Con numero de pedido se queda mas: el cajero tiene que decirlo. */
      // Las acciones posventa permanecen hasta que el cajero las cierre.
      // Los premios se pintan encima del aviso de cambio: en Touch el
      // cliente esta delante de la caja y es AHORA cuando hay que decirselo.
      this.premiosUltimaVenta.set(res.premios ?? []);
      // Un canje fallido NO se calla: el cliente ya se llevo el beneficio.
      if (res.cupon && !res.cupon.ok) this.mostrar(`Cupón: ${res.cupon.mensaje}`, 'error');
    } finally {
      this.cobrando.set(false);
    }
  }

  verTicket=false;enviarCorreo=false;facturaAbierta=false;conceptosFactura:ConceptoFactura[]=[];clienteFactura:CartCustomer|null=null;
  ultimoCambio = signal(0);
  ultimoFolio = signal<number | null>(null);
  /** El numero de pedido del dia de la ultima venta, si era de mostrador. */
  ultimoPedido = signal<number | null>(null);
  /** Lo que gano la ultima venta, si Fidelizacion esta encendida. */
  premiosUltimaVenta = signal<LoyaltyAward[]>([]);
  cerrarPremios() { this.premiosUltimaVenta.set([]); }
  mostrarCambio = signal(false);

  cerrarCambio() { this.mostrarCambio.set(false); }

  async imprimirUltimo() {
    const folio = this.ultimoFolio();
    if (!folio) return;
    const r=await this.sale.printTicket(folio, { silent: true });
    if(!r.success){this.mostrar(r.error||'No se pudo imprimir');return;}
    this.mostrar('Ticket enviado', 'ok');
  }

  // ------------------------------------------------------------- turno/salida
  abrirTurno = signal(false);
  fondo = signal('');

  /* Si el turno se abre por otro camino -la barra superior, otra pantalla,
     la preparacion de una demo-, la hoja pedida al entrar ya no tiene razon
     de estar: se quedaba encima de la caja, pidiendo algo que ya estaba hecho. */
  private readonly cerrarHojaConTurno = effect(() => {
    if (this.hayTurno() && untracked(this.abrirTurno)) this.abrirTurno.set(false);
  });

  /** Mismo teclado numerico que el cobro: la caja no necesita uno fisico. */
  teclaFondo(t: string) {
    if (t === '<') { this.fondo.update(v => v.slice(0, -1)); return; }
    if (t === '.') { this.fondo.update(v => (v.includes('.') ? v : (v || '0') + '.')); return; }
    this.fondo.update(v => {
      const n = v + t;
      if (/\.\d{3,}$/.test(n)) return v;
      return n.length > 9 ? v : n;
    });
  }

  async confirmarTurno() {
    const r = await this.shift.open(Number(this.fondo() || 0), null);
    if (!r.ok) { this.mostrar(r.error || 'No se pudo abrir el turno'); return; }
    this.abrirTurno.set(false);
    this.fondo.set('');
    this.mostrar('Turno abierto', 'ok');
  }

  salir() {
    this.router.navigate(['/dashboard/inicio']);
  }

  // ------------------------------------------------- atajos de la caja
  /* Los mismos que Retail (F1 y F10), como botones grandes: en una pantalla
     tactil no hay teclas de funcion. Las teclas tambien funcionan si hay
     teclado conectado. */
  readonly salidaAbierta = signal(false);

  /** Salida de dinero: retiro, pago a proveedor o gasto. Sin turno, primero el turno. */
  abrirSalida() {
    if (!this.hayTurno()) { this.abrirTurno.set(true); return; }
    this.salidaAbierta.set(true);
  }

  /** 0076: entrada de efectivo (cambio, dinero del dueño, préstamo). Sin turno, primero el turno. */
  readonly entradaAbierta = signal(false);
  abrirEntrada() {
    if (!this.hayTurno()) { this.abrirTurno.set(true); return; }
    this.entradaAbierta.set(true);
  }

  /** Abrir el cajon sin venta: lo autoriza otra persona y queda registrado. */
  async abrirCajon() {
    await this.cajon.abrirSinVenta();
  }

  @HostListener('window:keydown.f1', ['$event'])
  onF1(e: Event) { e.preventDefault(); this.abrirCajon(); }

  @HostListener('window:keydown.f10', ['$event'])
  onF10(e: Event) { e.preventDefault(); this.abrirSalida(); }

  @HostListener('window:keydown.f4', ['$event'])
  onF4(e: Event) { e.preventDefault(); this.abrirEntrada(); }

  /** Escape cierra lo que este abierto: util con teclado conectado. */
  @HostListener('window:keydown.escape')
  onEsc() {
    if (this.hoja()) { this.cerrarHoja(); return; }
    if (this.vista() === 'cobro') { this.volverAlMenu(); return; }
    if (this.buscando()) this.alternarBusqueda();
  }
}
