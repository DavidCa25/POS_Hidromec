import { Injectable, effect, inject, signal } from '@angular/core';
import { CartService } from './cart.service';
import { ElectronBridge } from './electron-bridge.service';
import { CustomerDisplayState, PaymentMethod } from './models';

/**
 * Pantalla de cliente (segundo monitor).
 *
 * La UI de venta ya no habla con esa ventana: este servicio observa el
 * carrito activo y empuja el estado (push unidireccional, sin SQL, sin
 * escritura). El cobro llama a `showCheckout`. Funciona igual para Retail y
 * para Touch porque los dos usan el mismo CartService.
 */
@Injectable({ providedIn: 'root' })
export class CustomerDisplayService {
  private readonly bridge = inject(ElectronBridge);
  private readonly cart = inject(CartService);

  private pendiente: CustomerDisplayState | null = null;
  private timer: any = null;
  /** Mientras se muestra el "gracias", el carrito vacio no lo interrumpe. */
  private checkoutHasta = 0;

  /**
   * El video de espera de la pantalla (hueco `pantallaCliente.videoReposo`)
   * y si suena. `hayVideo` decide si el boton de la barra existe: sin video
   * no hay nada que silenciar.
   */
  readonly hayVideo = signal(false);
  readonly sonido = signal(false);
  private sonidoCambiando = false;

  /** Lee el estado del proceso principal (lo guarda por equipo). */
  async cargarSonido(): Promise<void> {
    try {
      const r = await this.bridge.api?.customerDisplaySonido?.();
      if (r?.ok) { this.hayVideo.set(!!r.video); this.sonido.set(!!r.sonido); }
    } catch { /* sin Electron: sin boton */ }
  }

  /** Silencio ↔ sonido. La pantalla cambia al instante. */
  async alternarSonido(): Promise<void> {
    if (this.sonidoCambiando) return;
    this.sonidoCambiando = true;
    const quiere = !this.sonido();
    this.sonido.set(quiere);
    try {
      const r = await this.bridge.api?.customerDisplaySonido?.(quiere);
      if (r?.ok) this.sonido.set(!!r.sonido);
    } catch { this.sonido.set(!quiere); }
    finally { this.sonidoCambiando = false; }
  }

  constructor() {
    void this.cargarSonido();
    // Cada mutacion del carrito (version) reenvia el estado. Se coalescen las
    // rafagas (escaneo rapido) en un solo IPC por frame.
    effect(() => {
      this.cart.version();
      const c = this.cart.activeCart();
      this.push(this.estadoDeCarrito(c));
    });
  }

  private estadoDeCarrito(c: ReturnType<CartService['activeCart']>): CustomerDisplayState {
    if (!c.lines.length) return { mode: 'idle' };
    const t = CartService.totalsOf(c);
    return {
      mode: 'sale',
      items: c.lines.map(l => ({
        name: l.productName,
        qty: l.qty,
        unitPrice: CartService.displayOf(c,l).unit,
        importe: CartService.displayOf(c,l).amount,
        options: l.optionsLabel || undefined,
        /* Roles v2: la promocion a la vista del cliente, aparte de las opciones.
           Si le cobran completo con una promocion registrada, la ve y reclama. */
        promo: CartService.displayOf(c,l).label || undefined,
      })),
      subtotal: t.subtotal,
      tax: t.tax,
      discount: !c.commercial?.pending?Number(c.commercial?.quote?.discount??0):0,
      total: t.total,
      serviceMode: c.serviceMode,
      /* Solo el nombre: nunca telefono, correo ni RFC en la pantalla del cliente. */
      cliente: c.customer?.name ?? null,
    };
  }

  showCheckout(p: { total: number; paid: number | null; change: number | null; method: PaymentMethod; credito: boolean; pedido?: { numero: number; cuentaId: number; cliente?: string | null } | null }): void {
    /* Con numero de pedido, el cliente tiene que alcanzar a escanear el QR. */
    this.checkoutHasta = Date.now() + (p.pedido ? 30000 : 8000);
    this.push({ mode: 'checkout', ...p }, true);
  }

  showMessage(text: string): void {
    this.push({ mode: 'message', text }, true);
  }

  // ------------------------------------------------------- Fidelizacion
  /**
   * Lo que la venta acaba de ganar.
   *
   * Extiende la ventana de "gracias" en lugar de competir con ella: sin esto
   * el carrito vacio que llega justo despues volveria a idle y el premio
   * duraria un parpadeo.
   */
  showPremios(items: { tipo: string; nombre: string | null; codigo: string | null; numero: number | null }[]): void {
    if (!items.length) return;
    this.checkoutHasta = Math.max(this.checkoutHasta, Date.now() + 12000);
    this.push({ mode: 'premios', items }, true);
  }

  /**
   * La dinamica, en la pantalla del cliente.
   *
   * Se manda el estado COMPLETO en cada fase. La pantalla no acumula: si
   * guardara trozos, abrirla a mitad de partida la dejaria sin saber que
   * estaba pasando.
   *
   * La ventana se mantiene viva mucho mas que un "gracias": una partida dura
   * lo que el cliente tarde en decidirse.
   */
  showDinamica(p: Omit<Extract<CustomerDisplayState, { mode: 'dinamica' }>, 'mode'>): void {
    this.checkoutHasta = Date.now() + 120000;
    this.push({ mode: 'dinamica', ...p }, true);
  }

  /**
   * Lo que el cliente pulso en SU pantalla.
   *
   * Llega como intencion -empezar, parar, girar-, nunca como resultado. Quien
   * la convierte en jugada es quien escucha esto; quien decide, SQL.
   */
  alPulsarCliente(cb: (a: { tipo: string; centesimas?: number }) => void): void {
    try { this.bridge.api?.onCustomerAction?.(cb); } catch { /* sin pantalla, sin acciones */ }
  }

  showResultadoDinamica(p: { gano: boolean; mensaje: string; premio: string | null; codigo: string | null }): void {
    this.checkoutHasta = Date.now() + 12000;
    // `origen` explicito: reutilizar el diseno no puede costar el dato.
    this.push({ mode: 'dinamica-resultado', origen: 'DYNAMIC', ...p }, true);
  }

  /** 0066 · La tarjeta del Club en Wallet: el QR (ya imagen) para que el cliente la guarde. */
  showWallet(p: { qr: string; nombre: string }): void {
    this.push({ mode: 'wallet', ...p }, true);
  }
  /** Quita la tarjeta si sigue en pantalla (el cajero cerró el diálogo). */
  finWallet(): void {
    this.push({ mode: 'wallet-fin' }, true);
  }

  idle(): void {
    this.push({ mode: 'idle' }, true);
  }

  /** Reenvia el carrito actual (p. ej. al abrir la pantalla). */
  resync(): void {
    this.push(this.estadoDeCarrito(this.cart.activeCart()), true);
  }

  private push(state: CustomerDisplayState, inmediato = false): void {
    // Un carrito vacio justo despues de cobrar no debe pisar el "gracias";
    // la propia ventana ya lo ignora, pero asi no se manda IPC inutil.
    if (state.mode === 'idle' && Date.now() < this.checkoutHasta) return;
    /* Una venta nueva ya sustituyo al "gracias" en la pantalla (la ventana
       lo descarta al recibirla). Si ese carrito se vacia enseguida, el idle
       tiene que llegar: guardarlo dejaba al cliente viendo una venta que ya
       no existe hasta el siguiente toque. */
    if (state.mode === 'sale') this.checkoutHasta = 0;
    this.pendiente = state;
    if (inmediato) { this.flush(); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 16);
  }

  private flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const s = this.pendiente;
    this.pendiente = null;
    if (!s) return;
    try {
      this.bridge.api?.customerDisplayState?.(s);
    } catch { /* la pantalla de cliente nunca frena la venta */ }
  }
}
