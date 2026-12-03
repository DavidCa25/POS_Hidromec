/**
 * wybix_focus — personalización de Focus Café («Pon el focus en lo bueno»).
 *
 * Marca de su kit: lima #AFC556, verde oscuro #5E7A0F, crema #F0F3D0,
 * negro #141412.
 *
 * Llena estos huecos del núcleo (src/app/marca/marca.ts):
 *   - mascota: el Vasito, su vaso de café con tapa, en lugar de Wybix donde
 *     ya aparece la mascota, y acompañando el cobro en Touch;
 *   - fondoTouch: el logo, casi transparente, detrás del catálogo de Touch;
 *   - menuEnLinea y tarjetaWallet: su verde, su lima y su crema;
 *   - pantallaCliente: sus colores y el Vasito en la espera, la venta y el cobro.
 *
 * La carta (productos, precios, temperaturas, extras y combos) no vive aquí:
 * son datos del cliente y se cargan en la app con QuickStart.
 *
 * Nada de aquí toca archivos del núcleo.
 */
import type { AddonWybix, MascotaDeMarca } from '../../src/app/marca/marca';
import type { EstadoMascota } from '../../src/app/wx-mascota/wx-mascota.component';

/* Un solo personaje. Antes eran tres (taza, vaso y cafetera) y cada estado
   cambiaba de personaje; la regla es que el estado cambia el GESTO, nunca la
   identidad. El Vasito camina, se asoma, brinca o tiembla. La taza (cup) no
   se usa: recortada se ve mal. Con movimiento reducido se queda quieto. */
const ESTILO = `
.fc-vasito{display:block;width:100%;height:100%;object-fit:contain;transform-origin:50% 95%}
.fc-vasito--idle{animation:fc-camina 1.8s ease-in-out infinite}
.fc-vasito--atencion{animation:fc-asoma .9s ease-in-out 2}
.fc-vasito--exito{animation:fc-brinca .6s cubic-bezier(.34,1.4,.5,1) 2}
.fc-vasito--error{animation:fc-tiembla .45s ease-in-out 2;filter:saturate(.55)}
@keyframes fc-camina{0%,100%{transform:rotate(-3deg)}50%{transform:translateY(-3%) rotate(3deg)}}
@keyframes fc-asoma{0%,100%{transform:rotate(0)}30%{transform:rotate(-7deg)}70%{transform:rotate(5deg)}}
@keyframes fc-brinca{0%,100%{transform:translateY(0) scale(1)}45%{transform:translateY(-18%) scale(1.04,.96)}}
@keyframes fc-tiembla{0%,100%{transform:translateX(0)}25%{transform:translateX(-4%)}75%{transform:translateX(4%)}}
@media (prefers-reduced-motion: reduce){.fc-vasito{animation:none!important}}
`;

function ponerEstilo() {
  if (document.getElementById('fc-vasito-estilo')) return;
  const s = document.createElement('style');
  s.id = 'fc-vasito-estilo';
  s.textContent = ESTILO;
  document.head.appendChild(s);
}

async function cargarMascota(): Promise<MascotaDeMarca> {
  return {
    nombre: 'Vasito',
    montar(host) {
      ponerEstilo();
      const img = document.createElement('img');
      img.src = 'assets/addon/vasito.png';
      img.alt = '';
      img.setAttribute('aria-hidden', 'true');
      img.draggable = false;
      host.appendChild(img);
      const poner = (e: EstadoMascota) => { img.className = `fc-vasito fc-vasito--${e}`; };
      poner('idle');
      /* Un gesto pasajero vuelve a caminar al terminar. */
      img.addEventListener('animationend', () => poner('idle'));
      return {
        estado: poner,
        destruir: () => img.remove(),
      };
    },
  };
}

const addon: AddonWybix = {
  id: 'wybix_focus',
  nombre: 'Focus Café',
  mascota: cargarMascota,
  mascotaEnTouch: true,
  fondoTouch: {
    claro: 'assets/addon/fondo-touch-claro.png',
    oscuro: 'assets/addon/fondo-touch-oscuro.png',
    tamano: '640px 420px',
  },
  menuEnLinea: {
    logo: 'assets/addon/logo.png',
    color: '#5e7a0f',
    acento: '#afc556',
  },
  /* El logo es negro: sobre la crema se lee. */
  tarjetaWallet: {
    fondo: '#f0f3d0',
    texto: '#141412',
    etiqueta: '#5e7a0f',
    logo: 'assets/addon/logo.png',
  },
  /* Pantalla de cliente: su lima de fondo con su negro (9.6:1). Acento y
     «Cambio» van en negro: su verde sobre la lima no se lee (2.6:1). Lo
     tenue es su negro mezclado con la lima (4.9:1). Elegido por el cliente
     frente al verde y la crema.
     El Vasito espera, se asoma al agregar algo y brinca al cobrar.
     Video de espera: su menú en pantalla (60 s, 1920×1080, con audio). No
     se versiona (es su menú y sus precios): el original está en
     Documents/Wybix/Focus/wybix/video/ y se copia como assets/reposo.mp4
     antes de compilar. Arranca en silencio; la caja le pone sonido con el
     botón de la barra. */
  pantallaCliente: {
    colores: {
      fondo: '#afc556',
      texto: '#141412',
      tenue: '#434926',
      acento: '#141412',
      ok: '#141412',
      sobreOk: '#afc556',
    },
    videoReposo: 'assets/addon/reposo.mp4',
    mascota: { imagen: 'assets/addon/vasito.svg', nombre: 'Vasito' },
    /* La taza y la cafetera como textura de fondo sobre la lima: en la
       venta, el «gracias» y los premios (la espera es el video). */
    decoracion: {
      imagenes: [
        'assets/addon/fondo-cup-verde.svg',
        'assets/addon/fondo-tetera-verde.svg',
        'assets/addon/fondo-cup-verde.svg',
        'assets/addon/fondo-tetera-verde.svg',
        'assets/addon/fondo-cup-verde.svg',
        'assets/addon/fondo-tetera-verde.svg',
      ],
      opacidad: 0.16,
    },
  },
};

export default addon;
