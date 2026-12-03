/**
 * La pantalla de cliente muestra la marca del NEGOCIO, no la del POS.
 *
 *     node scripts/pruebas/customer-display-marca.mjs
 *
 * Esta pantalla es el escaparate del comercio: es lo unico de Wybix que mira
 * un cliente que no trabaja ahi. Durante un tiempo encabezo la pantalla de
 * espera con el isotipo de Wybix, igual que el ticket llego a imprimir la
 * marca de OTRO cliente. Las dos cosas son el mismo error y ninguna se ve
 * desde el codigo: hay que mirar una caja encendida para notarlas.
 *
 * Por eso esta prueba: que no vuelva a entrar por descuido.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const VISTA = join('electron', 'customer-display', 'customer.html');
const MAIN = join('electron', 'main.js');
const PRELOAD = join('electron', 'customer-display', 'customer-preload.js');

let ok = 0;
const fallos = [];
const check = (cond, titulo, detalle) => {
  if (cond) { ok++; console.log(`   ok     ${titulo}`); }
  else { fallos.push(titulo); console.log(`   FALLA  ${titulo}${detalle ? `\n            ${detalle}` : ''}`); }
};
const seccion = (t) => console.log(`\n-- ${t}`);

const vista = readFileSync(VISTA, 'utf8');
const main = readFileSync(MAIN, 'utf8');
const preload = readFileSync(PRELOAD, 'utf8');

/** El HTML sin comentarios: lo que de verdad se pinta. */
const sinComentarios = vista
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

// ===================================================================
seccion('1. Ningun asset de marca ajena se pinta como identidad del comercio');

/*
 * Se buscan sobre el HTML SIN comentarios a proposito. Los comentarios
 * explican por que el logo de Wybix ya no esta, y esa explicacion nombra el
 * archivo: una busqueda ingenua sobre el texto completo fallaria por leer la
 * propia advertencia que evita el fallo.
 */
const ASSETS_PROHIBIDOS = ['wybie_logo', 'wybix_logo', 'LogoHidromec', 'FILURI', 'OcusCR'];
for (const asset of ASSETS_PROHIBIDOS) {
  check(!sinComentarios.includes(asset),
    `no referencia ${asset}`,
    `la pantalla del cliente no puede llevar un logo que no sea el del negocio`);
}

check(!/<img[^>]+src\s*=\s*["'][^"']*assets\//i.test(sinComentarios),
  'ninguna <img> apunta a los assets del instalador',
  'el logo tiene que venir de lo que configuro el negocio, no del paquete');

// ===================================================================
seccion('2. La identidad se pide y se pinta');

check(/getBusiness\s*:/.test(preload), 'el preload expone getBusiness()');
check(/customer:get-business/.test(main), 'el proceso principal atiende customer:get-business');

const handler = main.slice(main.indexOf("ipcMain.handle('customer:get-business'"));
const cuerpoHandler = handler.slice(0, handler.indexOf('});') + 3);
check(/logoUrl\s*:/.test(cuerpoHandler), 'y devuelve el logo del negocio',
  'sin esto la pantalla no tiene de donde sacarlo');
check(/name\s*:/.test(cuerpoHandler), 'y su nombre');
check(/ticketLogoUrl\(\)/.test(cuerpoHandler),
  'reutilizando el MISMO logo que encabeza el ticket',
  'dos copias de la misma marca acaban no coincidiendo');

check(/b\.logoUrl/.test(vista), 'la vista usa el logo que le llega');
check(/idleBiz/.test(vista) && /saleBiz/.test(vista), 'y el nombre del negocio en espera y en venta');

// ===================================================================
seccion('3. Sin logo hay un fallback neutro, no una marca prestada');

check(/idleInicial/.test(sinComentarios), 'existe el monograma de respaldo');
check(/charAt\(0\)\.toUpperCase\(\)/.test(vista),
  'que usa la inicial del negocio',
  'un negocio sin logo se ve con su inicial, no con la de nadie mas');
check(/onerror/.test(vista),
  'y si el archivo del logo falla, se cae al monograma',
  'antes que ensenarle al cliente el icono de imagen rota');

/*
 * El fallo original no fue solo el asset: la linea que pretendia personalizar
 * escribia `.textContent` sobre un `<img>`, que no renderiza texto. El logo
 * ajeno se quedaba puesto pasara lo que pasara.
 */
const marca = sinComentarios.slice(sinComentarios.indexOf('id="idleMarca"'), sinComentarios.indexOf('id="idleBiz"'));
check(marca.includes('id="idleInicial"') && /<span/.test(marca),
  'el monograma es un elemento de texto, no una <img>',
  'escribir texto dentro de una <img> no pinta nada: ese fue el fallo original');

// ===================================================================
seccion('4. Wybix puede firmar, pero no suplantar');

check(/Powered by Wybix/.test(vista), 'la firma discreta existe');
const firma = sinComentarios.slice(sinComentarios.indexOf('porwybix'));
check(!/#idle .marca/.test(firma.slice(0, 200)),
  'y no ocupa el lugar de la identidad del comercio');

// ===================================================================
seccion('5. Todos los estados, incluidos los de Fidelizacion');

/* `juego` sustituyo a `dinamica`: la experiencia dejo de ser un cronometro
   suelto y paso a ser una pantalla con fases -reto, juego y resultado-. */
for (const id of ['idle', 'sale', 'checkout', 'premios', 'juego', 'dinres']) {
  check(new RegExp(`id="${id}"`).test(vista), `existe el estado ${id}`);
}

const cuerpo = sinComentarios.slice(sinComentarios.indexOf('<body>'));
check(!/Wybix/.test(cuerpo.replace(/Powered by Wybix/g, '')),
  'ningun estado nombra a Wybix salvo la firma',
  'la marca del POS no aparece como si fuera la del comercio');

// ===================================================================
seccion('6. La marca del addon (hueco pantallaCliente) llega limpia');

const { createRequire } = await import('node:module');
const { limpiarMarcaPantalla, baseDeAssets } = createRequire(import.meta.url)('../../electron/customer-display/marca.js');
const BASE = 'file:///C:/app/dist/browser/';
const limpio = limpiarMarcaPantalla({
  colores: { fondo: '#141412', texto: '#F0F3D0', tenue: '#b9be98', acento: '#afc556' },
  videoReposo: 'assets/addon/reposo.mp4',
  imagenReposo: 'assets/addon/reposo.png',
  mascota: { imagen: 'assets/addon/personaje.png', nombre: 'Personaje' },
}, BASE);
check(limpio?.colores?.texto === '#f0f3d0' && limpio.colores.ok === '#afc556' && limpio.colores.sobreOk === '#141412',
  'los colores pasan y ok/sobreOk toman acento/fondo por omision');
check(limpio?.videoReposo === BASE + 'assets/addon/reposo.mp4' && limpio.mascota.imagen === BASE + 'assets/addon/personaje.png',
  'las rutas se resuelven contra la carpeta de la interfaz');

const malas = [
  '../secreto.mp4', 'assets/addon/../../main.js', 'https://otro.com/x.mp4', 'file:///C:/x.mp4',
  '/etc/x.mp4', 'assets/otra/x.mp4', 'assets/addon/x.exe', 'assets/addon//x.mp4', 'javascript:alert(1)',
];
check(malas.every((r) => !limpiarMarcaPantalla({ videoReposo: r, imagenReposo: r, mascota: { imagen: r } }, BASE)),
  'cualquier ruta fuera de assets/addon/ se descarta', 'la pantalla nunca recibe una direccion que eligiera otro');
check(!limpiarMarcaPantalla({ colores: { fondo: 'red', texto: '#fff', tenue: '#999999', acento: '#00ff00' } }, BASE),
  'una paleta incompleta o con colores no #rrggbb no se aplica a medias');
check(limpiarMarcaPantalla(null, BASE) === null && limpiarMarcaPantalla('x', BASE) === null,
  'sin hueco, la pantalla de siempre');
const deco = limpiarMarcaPantalla({ decoracion: { opacidad: 2, imagenes: [
  'assets/addon/a.svg', '../x.svg', 'https://otro.com/b.png', ...Array(8).fill('assets/addon/c.png')] } }, BASE)?.decoracion;
check(deco && deco.imagenes.length === 6 && deco.imagenes.every((u) => u.startsWith(BASE + 'assets/addon/')) && deco.opacidad === 0.35,
  'la decoracion: hasta 6 imagenes de assets/addon/ y la opacidad acotada a 0.35',
  'un fondo nunca compite con el mensaje');
check(!/Math\.random/.test(sinComentarios), 'ningun lugar ni gesto se sortea en el render');
check(/body\.con-deco\[data-pantalla="sale"\] \.deco,/.test(vista) && /con-deco:not\(\.con-pedido\)\[data-pantalla="checkout"\]/.test(vista),
  'los personajes de fondo acompañan la venta y el «gracias», no solo la espera',
  'con video la espera ES el video: si solo salieran ahi, no se verian nunca');
check(/\[data-pantalla="sale"\] \.deco img:nth-child\(2\)/.test(vista) && /\[data-pantalla="checkout"\] \.deco img:nth-child\(3\)/.test(vista),
  'y se apartan de los importes y del total');

const bases = baseDeAssets({ desdeBundle: true, dirElectron: 'C:\\W\\resources\\app.asar\\electron', existe: () => true });
check(/app\.asar\.unpacked/.test(bases.baseVideo) && !/unpacked/.test(bases.base),
  'los videos se leen fuera del asar; las imagenes, de dentro');

check(/customerDisplayMarca/.test(readFileSync(join('electron', 'preload.js'), 'utf8'))
  && /customer-display:marca/.test(readFileSync(join('electron', 'seguridad', 'canales.js'), 'utf8')),
  'el canal existe en el preload y esta declarado en canales.js');
check(/marca:\s*marcaPantallaCliente/.test(cuerpoHandler), 'customer:get-business entrega la marca');
check(/onMarca\s*:/.test(preload), 'una pantalla ya abierta recibe la marca cuando llega');

const alEstado = sinComentarios.slice(sinComentarios.indexOf("s.mode === 'sale'"));
check(alEstado.indexOf("show('sale')") < alEstado.indexOf('renderSale(s)'),
  'la venta se muestra ANTES de pintarse',
  'oculta mide cero: una venta de varias lineas de golpe pintaba solo «y N articulos mas»');
check(/prefers-reduced-motion: reduce\)\{\s*\.pc-mascota\{animation:none/.test(vista.replace(/\s+/g, ' ').replace(/ \{/g, '{').replace(/\{ /g, '{').replace(/: /g, ': ')) || /\.pc-mascota\{animation:none !important;\}/.test(vista),
  'con movimiento reducido el personaje se queda quieto');
check(/sinMovimiento\.matches/.test(vista), 'y el video de espera no se reproduce');

// ===================================================================
seccion('7. El sonido del video de espera');

check((main.match(/autoplayPolicy:\s*'no-user-gesture-required'/g) || []).length === 2,
  'la pantalla y la vista previa reproducen solas, tambien con sonido',
  'nadie toca la pantalla del cliente para permitir el audio');
check(/<video id="reposoVideo" muted/.test(vista) && /let sonidoVideo = false/.test(vista),
  'el video arranca en silencio');
check(/customer-display:sonido/.test(main) && /pantalla-cliente\.json/.test(main),
  'el proceso principal guarda la decision por equipo');
check(/onSonido\s*:/.test(preload) && /api\.onSonido/.test(vista), 'la pantalla cambia al instante');
check(/customerDisplaySonido/.test(readFileSync(join('electron', 'preload.js'), 'utf8'))
  && /customer-display:sonido/.test(readFileSync(join('electron', 'seguridad', 'canales.js'), 'utf8')),
  'el canal existe en el preload y esta declarado en canales.js');
check(/e\.name !== 'NotAllowedError'/.test(vista),
  'solo un bloqueo de reproduccion le quita el sonido',
  'una venta que pausa el video a media carga rechaza play() con AbortError: no es motivo para silenciar');
check(/if \(state\.mode === 'sale'\) this\.checkoutHasta = 0/.test(readFileSync(join('src', 'core', 'customer-display.service.ts'), 'utf8')),
  'una venta nueva tras cobrar deja pasar el idle si se vacia',
  'sin esto la pantalla se quedaba con un carrito que ya no existe');
const touch = readFileSync(join('src', 'touch', 'touch-pos.html'), 'utf8');
const retail = readFileSync(join('src', 'venta', 'appVenta', 'venta.html'), 'utf8');
check(/\*ngIf="display\.hayVideo\(\)"/.test(touch) && /\*ngIf="pantallaCliente\.hayVideo\(\)"/.test(retail),
  'el boton esta en Touch y en Retail, y solo si hay video');
check(/aria-pressed/.test(touch.slice(touch.indexOf('touch-sonido-pantalla'), touch.indexOf('touch-sonido-pantalla') + 400)),
  'y dice si esta activo a un lector de pantalla');

// ===================================================================
seccion('8. Nunca sobre la caja');

check(/esMonitorPrincipal\(disp\) && !pantallaEnPrincipalPermitida\(\)/.test(main),
  'abrirla en el monitor principal se rechaza',
  'a pantalla completa y sin marco, tapa el POS');
const auto = main.slice(main.indexOf('function autoOpenCustomerDisplay'), main.indexOf('function autoOpenCustomerDisplay') + 600);
check(/esMonitorPrincipal\(pickDisplay/.test(auto), 'al arrancar, sin segundo monitor no se abre sola',
  'paso: el video del negocio encima de todo, antes de la licencia y el acceso');
check(/WYBIX_E2E === '1' && !app\.isPackaged/.test(main), 'el permiso para el principal es solo de las e2e, sin empaquetar');

console.log(`\nRESULTADO: ${fallos.length ? `${fallos.length} FALLO(S) de ${ok + fallos.length}` : `OK (${ok} comprobaciones)`}`);
process.exit(fallos.length ? 1 : 0);
