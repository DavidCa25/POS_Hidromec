/**
 * MARCA — los huecos que un addon de cliente puede llenar.
 *
 * El núcleo nunca pregunta por un cliente. Pregunta por un HUECO: «¿hay una
 * mascota de marca?», «¿hay un fondo para Touch?». Si un addon lo llena, se usa;
 * si no, Wybix se ve como siempre. Un `if (cliente === 'X')` está prohibido.
 *
 * Los addons viven en `custom-addons/<id>/` y se incluyen AL COMPILAR
 * (`npm run dist:addon -- <id>`). Un build sin addon no lleva ni un byte suyo.
 * Detalle y reglas: `custom-addons/README.md`.
 *
 * Este archivo es el CONTRATO. Cambiarlo es cambiar lo que todos los addons
 * prometen: se agrega, no se rompe.
 */
import type { EstadoMascota } from '../wx-mascota/wx-mascota.component';

/** Una mascota ya montada en pantalla. */
export interface MascotaViva {
  /** Mismos cuatro estados que Wybix: el addon decide cómo se ven. */
  estado(estado: EstadoMascota): void;
  /** Libera bucle de animación, observadores y nodos. */
  destruir(): void;
}

/** El personaje de la marca que sustituye a Wybix (Blobatar) como mascota. */
export interface MascotaDeMarca {
  /** Cómo se llama, para lectores de pantalla. */
  nombre: string;
  /**
   * Monta el personaje dentro de `host`, que ya tiene el tamaño final.
   * Se llama fuera de la zona de Angular: el bucle de animación no dispara
   * detección de cambios.
   */
  montar(host: HTMLElement, opciones: { tam: number }): MascotaViva;
}

/**
 * Fondo de marca detrás del catálogo de Touch. Las imágenes ya traen su
 * transparencia: el núcleo no decide qué tan visible es una marca ajena.
 */
export interface FondoDeMarca {
  /** Ruta bajo `assets/addon/` para tema claro y tema oscuro. */
  claro: string;
  oscuro: string;
  /** Tamaño de cada mosaico, en CSS (`background-size`). */
  tamano: string;
}

/**
 * 0067 · La marca del MENÚ EN LÍNEA: la página que abre el cliente con el QR.
 * La caja la publica con el menú; la página solo sabe pintar esto.
 */
export interface MarcaMenuEnLinea {
  /** Ruta bajo `assets/addon/` (SVG o PNG pequeño: viaja con el menú). */
  logo?: string;
  /** Color principal y de acento, en `#rrggbb`. */
  color: string;
  acento?: string;
}

/**
 * La tarjeta del Club en Apple Wallet y Google Wallet (0066). La nube pinta el
 * pase de TODOS los clientes de la empresa con estos colores y este logo; sin
 * hueco, el pase sale con los colores de Wybix y el nombre del negocio.
 */
export interface TarjetaWallet {
  /** Colores del pase, `#rrggbb`: fondo, valores y etiquetas. */
  fondo: string;
  texto: string;
  etiqueta: string;
  /**
   * Logo horizontal bajo `assets/addon/` (SVG o PNG). La caja lo convierte a
   * PNG (480×150, el espacio de logo de Apple) y lo sube; también hace el
   * icono cuadrado sobre el color de fondo.
   */
  logo?: string;
}

/**
 * La PANTALLA DE CLIENTE (segundo monitor) con la marca del negocio.
 *
 * Esa pantalla es HTML suelto de Electron, no Angular: el núcleo le pasa este
 * hueco tal cual y Electron resuelve las rutas. Sin hueco se ve con los
 * colores de Wybix, como siempre.
 *
 * Todas las rutas van bajo `assets/addon/`; cualquier otra se descarta.
 */
export interface PantallaClienteDeMarca {
  /**
   * Colores `#rrggbb`. El addon responde del contraste: `texto` y `acento`
   * sobre `fondo` a 4.5:1 como mínimo, `tenue` a 3:1 (`npm run test:addons`
   * lo comprueba). El rojo del pulsador de las dinámicas no se cambia.
   */
  colores?: {
    fondo: string;
    texto: string;
    /** Texto secundario: etiquetas, reloj, notas. */
    tenue: string;
    /** Rótulos y códigos. */
    acento: string;
    /** «Cambio» y la promoción de una línea; por omisión, `acento`. */
    ok?: string;
    /** El texto sobre `ok` (la cápsula de promoción); por omisión, `fondo`. */
    sobreOk?: string;
  };
  /**
   * Video en bucle mientras la pantalla espera (MP4 o WebM, con o sin
   * audio). Arranca en silencio; quien cobra le pone sonido con el botón de
   * la barra de Touch o Retail, y la decisión se queda en ese equipo.
   * Con movimiento reducido no se reproduce: se ve `imagenReposo`.
   */
  videoReposo?: string;
  /** Imagen fija de la espera: con movimiento reducido o si el video falla. */
  imagenReposo?: string;
  /**
   * El personaje que acompaña la espera, la venta y el «gracias». Una imagen
   * (PNG con transparencia): el núcleo le pone los gestos —espera, atención al
   * agregar, alegría al cobrar— sin cambiar nunca de personaje.
   */
  mascota?: { imagen: string; nombre: string };
  /**
   * Ilustraciones de la marca como FONDO de la espera y del cobro: tenues,
   * quietas y detrás del mensaje. No son personajes que hablen (ese es
   * `mascota`, uno solo): son textura. Hasta 6; el núcleo las acomoda en
   * lugares fijos que no tapan el titular ni los importes. Salen en la
   * venta (más tenues), el «gracias» y los premios; en la espera solo si
   * no hay video. No en el juego, el Wallet ni con QR de pedido.
   */
  decoracion?: {
    imagenes: string[];
    /** Qué tan visibles, de 0.04 a 0.35 (por omisión 0.14). */
    opacidad?: number;
  };
}

export interface AddonWybix {
  /** Igual que su carpeta: `wybix_<cliente>`. */
  id: string;
  /** Nombre del cliente, para soporte y registros. */
  nombre: string;
  /** Carga perezosa: el motor del personaje no entra al paquete inicial. */
  mascota?: () => Promise<MascotaDeMarca>;
  /** La mascota también acompaña el cobro en Touch. */
  mascotaEnTouch?: boolean;
  fondoTouch?: FondoDeMarca;
  /** La página del menú en línea con los colores y el logo de la marca. */
  menuEnLinea?: MarcaMenuEnLinea;
  /** Colores y logo de la tarjeta del Club en Wallet. */
  tarjetaWallet?: TarjetaWallet;
  /** Colores, video de espera y personaje de la pantalla de cliente. */
  pantallaCliente?: PantallaClienteDeMarca;
}
