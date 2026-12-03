/**
 * La marca de la pantalla de cliente: el hueco `pantallaCliente` de un addon
 * (src/app/marca/marca.ts), ya limpio.
 *
 * Llega desde la ventana principal por IPC. Aquí se queda solo lo que se
 * conoce: colores `#rrggbb` y rutas relativas bajo `assets/addon/` con una
 * extensión de imagen o video. Las rutas se resuelven en el proceso
 * principal, contra la carpeta de la interfaz compilada o el servidor de
 * desarrollo: la pantalla nunca recibe una dirección que eligiera otro.
 */
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const COLOR = /^#[0-9a-f]{6}$/i;
const IMAGEN = /^assets\/addon\/[a-z0-9][a-z0-9_\-/]*\.(png|webp|jpe?g|svg)$/i;
const VIDEO = /^assets\/addon\/[a-z0-9][a-z0-9_\-/]*\.(mp4|webm)$/i;

const color = (v) => (typeof v === 'string' && COLOR.test(v.trim()) ? v.trim().toLowerCase() : null);

function ruta(v, patron) {
  if (typeof v !== 'string') return null;
  const r = v.trim().replace(/^\.?\//, '');
  if (!patron.test(r) || r.includes('..') || r.includes('//')) return null;
  return r;
}

/**
 * @param {unknown} m  el hueco tal como lo mandó la ventana principal
 * @param {string} base  URL que termina en `/` y contiene `assets/addon/`
 * @param {string} [baseVideo]  igual, para los videos (fuera del asar)
 */
function limpiarMarcaPantalla(m, base, baseVideo = base) {
  if (!m || typeof m !== 'object') return null;
  const url = (r) => (r ? new URL(r, base).href : null);
  const out = {};

  const c = m.colores;
  if (c && typeof c === 'object') {
    const fondo = color(c.fondo), texto = color(c.texto), tenue = color(c.tenue), acento = color(c.acento);
    // Sin los cuatro básicos no hay paleta: mezclar la mitad con la de Wybix
    // da una pantalla que no es de nadie.
    if (fondo && texto && tenue && acento) {
      out.colores = { fondo, texto, tenue, acento, ok: color(c.ok) || acento, sobreOk: color(c.sobreOk) || fondo };
    }
  }

  const rv = ruta(m.videoReposo, VIDEO);
  const video = rv ? new URL(rv, baseVideo).href : null;
  if (video) out.videoReposo = video;
  const imagen = url(ruta(m.imagenReposo, IMAGEN));
  if (imagen) out.imagenReposo = imagen;

  const masc = m.mascota;
  const img = masc && typeof masc === 'object' ? url(ruta(masc.imagen, IMAGEN)) : null;
  if (img) out.mascota = { imagen: img, nombre: String(masc.nombre || '').trim().slice(0, 40) };

  const deco = m.decoracion;
  if (deco && typeof deco === 'object' && Array.isArray(deco.imagenes)) {
    const imagenes = deco.imagenes.map((r) => url(ruta(r, IMAGEN))).filter(Boolean).slice(0, 6);
    const o = Number(deco.opacidad);
    if (imagenes.length) out.decoracion = { imagenes, opacidad: Number.isFinite(o) ? Math.min(0.35, Math.max(0.04, o)) : 0.14 };
  }

  return Object.keys(out).length ? out : null;
}

/**
 * Dónde viven los assets del addon para esta forma de arrancar.
 *
 * Los videos se empaquetan fuera del asar (`asarUnpack` en package.json):
 * un <video> pide el archivo por rangos y desde dentro del asar no es fiable.
 */
function baseDeAssets({ desdeBundle, dirElectron, existe = () => false }) {
  if (!desdeBundle) return { base: 'http://localhost:4200/', baseVideo: 'http://localhost:4200/' };
  const dir = path.join(dirElectron, '../dist/filtros_lubs_rios/browser');
  const fuera = dir.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
  const base = pathToFileURL(dir + path.sep).href;
  return { base, baseVideo: fuera !== dir && existe(fuera) ? pathToFileURL(fuera + path.sep).href : base };
}

module.exports = { limpiarMarcaPantalla, baseDeAssets };
