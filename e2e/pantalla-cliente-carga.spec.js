/**
 * LA PANTALLA DE CLIENTE AGUANTA UN DÍA DE CAJA: muchas ventas seguidas.
 *
 *     npm run e2e:pantalla-cliente                 (150 ventas)
 *     PC_VENTAS=40 npm run e2e:pantalla-cliente     (de 10 a 600)
 *
 * Electron de verdad con la marca de un addon (video de espera, personaje y
 * decoración: el script compila con WYBIX_ADDON). La pantalla del cliente
 * abierta de verdad y la venta por la interfaz de Touch, como la haría quien
 * cobra: la pantalla se alimenta del carrito y solo así se prueba lo que ve
 * el cliente.
 *
 * Mezcla de ventas: de una línea, de varias, ráfagas de toques muy rápidos,
 * ventas de 25 líneas (más de las que caben), quitar líneas, vaciar el
 * carrito justo después de cobrar, cerrar y volver a abrir la pantalla a
 * media venta, y el botón de sonido.
 *
 * En CADA venta se comprueba en la pantalla del cliente:
 *   · que llega, y cuánto tarda (de tocar a verse, p50/p95/máx);
 *   · el total igual al de la caja;
 *   · las líneas: la última agregada a la vista, «y N artículos más» cuadra,
 *     ninguna fila cortada ni importe desbordado;
 *   · el personaje dentro de la pantalla y sin tapar importes ni el total;
 *   · el video de espera en pausa durante la venta;
 *   · el «gracias» con el total cobrado.
 * Y de vez en cuando, en la espera: el video corre, en silencio o con sonido
 * según el botón. Memoria y nodos de la pantalla, para ver si crecen.
 *
 * No se detiene en el primer problema: anota hallazgos, escribe
 * tmp/e2e-pantalla-cliente/reporte.json y falla si hubo alguno.
 * La base es Wybix_E2E_PantallaCliente; se borra salvo con PC_CONSERVAR=1.
 */
const path = require('node:path');
const fs = require('node:fs');
const { test, expect, _electron: electron } = require('@playwright/test');
const { nuevoPerfil, opcionesDeArranque } = require('./perfil');
const { CUENTAS } = require('./fixtures');

const DB = 'Wybix_E2E_PantallaCliente';
const VENTAS = Math.max(10, Math.min(600, Number(process.env.PC_VENTAS) || 150));
const SALIDA = path.join(__dirname, '..', 'tmp', 'e2e-pantalla-cliente');
/* Lo que se tolera de tocar en la caja a verse en la pantalla del cliente. */
const LATENCIA_MAX_MS = 1500;
const LATENCIA_P95_MS = 600;

// ------------------------------------------------------------------ bitácora
const hallazgos = [];
const notas = [];
const anotar = (venta, que, detalle = '') => {
  hallazgos.push({ venta, que, detalle });
  console.log(`   HALLAZGO [${venta}] ${que}${detalle ? ' · ' + detalle : ''}`);
};
const nota = (que) => { notas.push(que); console.log(`   nota  ${que}`); };

// ------------------------------------------------------- azar reproducible
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rnd = mulberry32(Number(process.env.PC_SEMILLA) || 4242);
const entre = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const elegir = (pesos) => { let r = rnd() * pesos.reduce((s, [, p]) => s + p, 0);
  for (const [v, p] of pesos) { r -= p; if (r <= 0) return v; } return pesos[pesos.length - 1][0]; };
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const dinero = (t) => Number(String(t ?? '').replace(/[^0-9.\-]/g, '')) || 0;
const pct = (xs, p) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// ------------------------------------------------------------- el catálogo
/* Productos de prueba (no la carta de nadie): precios redondos para que el
   total se pueda comprobar a mano. Uno con nombre largo, a propósito. */
const PRODUCTOS = Array.from({ length: 30 }, (_, i) => {
  const n = String(i + 1).padStart(2, '0');
  return { pn: `PC-${n}`, nombre: `Producto de carga ${n}`, precio: 10 + (i % 9) * 5 };
});
PRODUCTOS[7].nombre = 'Producto de carga 08 con un nombre larguísimo que no cabe en una sola línea de la pantalla';
PRODUCTOS[19].precio = 1234.5;

/* Cuántas líneas distintas lleva cada venta. */
const TAMANOS = [[1, 30], [2, 25], [3, 18], [5, 12], [8, 8], [12, 4], [25, 3]];

// ------------------------------------------------------------- la sesión
async function abrir() {
  const perfil = await nuevoPerfil(DB);
  const app = await electron.launch(opcionesDeArranque(perfil));
  const registro = [];
  app.process().stdout.on('data', (d) => registro.push(String(d)));
  app.process().stderr.on('data', (d) => registro.push('[err] ' + String(d)));
  const ventana = await app.firstWindow({ timeout: 120000 });
  await ventana.waitForFunction(() => !!window.electronAPI, null, { timeout: 60000 });
  await ventana.evaluate(() => { try { localStorage.setItem('wx-guide:auto', '0'); } catch { /* noop */ } });
  const entrar = async () => {
    await ventana.waitForSelector('#username', { timeout: 60000 });
    await ventana.fill('#username', CUENTAS.admin.usuario);
    await ventana.fill('#password', CUENTAS.admin.password);
    await ventana.click('#btnLogin');
    await expect.poll(async () => {
      try { return (await ventana.evaluate(() => window.electronAPI.sesion()))?.data?.usuario ?? null; } catch { return null; }
    }, { timeout: 30000 }).toBe(CUENTAS.admin.usuario);
  };
  const salir = async () => {
    await ventana.click('.wx-yo__btn');
    await ventana.locator('.wx-yo__fila').filter({ hasText: 'Cerrar sesión' }).click();
    await ventana.waitForSelector('#username', { timeout: 30000 });
  };
  await entrar();
  const cerrar = async () => {
    await app.close().catch(() => {});
    try { fs.rmSync(perfil, { recursive: true, force: true }); } catch { /* noop */ }
  };
  return { app, ventana, cerrar, entrar, salir, registro };
}

/* ------------------------------------------- lo que ve el cliente, medido */

/** Estado completo de la pantalla del cliente, en una sola ida. */
function leerPantalla() {
  const q = (s) => document.querySelector(s);
  const cont = document.getElementById('saleItems');
  const cr = cont.getBoundingClientRect();
  const filas = [...cont.querySelectorAll('.linea')];
  const mas = filas.find((f) => f.classList.contains('linea--mas'));
  const lineas = filas.filter((f) => !f.classList.contains('linea--mas'));
  const vw = innerWidth, vh = innerHeight;
  const cruza = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
  const total = q('.cierre__total .amt');
  const tr = total.getBoundingClientRect();
  const importes = [...cont.querySelectorAll('.linea__imp')].filter((e) => e.textContent.trim());
  let mascota = null;
  const m = document.getElementById('pcMascota');
  if (m && getComputedStyle(m).display !== 'none' && m.getBoundingClientRect().width > 0) {
    const r = m.getBoundingClientRect();
    mascota = {
      fuera: r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1,
      sobreTotal: cruza(r, tr),
      sobreImporte: importes.some((e) => cruza(r, e.getBoundingClientRect())),
    };
  }
  const v = document.getElementById('reposoVideo');
  return {
    pantalla: document.body.dataset.pantalla || null,
    conReposo: document.body.classList.contains('con-reposo'),
    lineas: lineas.map((f) => f.querySelector('.linea__n')?.childNodes[0]?.textContent?.trim() ?? ''),
    mas: mas ? Number((/y (\d+)/.exec(mas.textContent) || [])[1]) : 0,
    total: total.textContent,
    coTotal: q('#coTotal')?.textContent ?? '',
    cortadas: filas.filter((f) => { const b = f.getBoundingClientRect(); return b.bottom > cr.bottom + 1 || b.top < cr.top - 1; }).length,
    desbordados: importes.filter((e) => e.scrollWidth > e.clientWidth + 1).length,
    totalFuera: tr.right > vw + 1 || tr.bottom > vh + 1 || tr.left < 0,
    mascota,
    video: v ? { paused: v.paused, muted: v.muted, t: v.currentTime, error: !!v.error, src: !!v.currentSrc } : null,
    nodos: document.getElementsByTagName('*').length,
    heap: performance.memory ? performance.memory.usedJSHeapSize : null,
  };
}

test.describe.configure({ mode: 'serial' });

test(`Pantalla de cliente con ${VENTAS} ventas seguidas: llega, cuadra, no se traba ni se descompone`, async () => {
  test.setTimeout(2 * 60 * 60 * 1000);
  fs.rmSync(SALIDA, { recursive: true, force: true });
  fs.mkdirSync(SALIDA, { recursive: true });

  const bases = await import('./preparar-bases.mjs');
  const temporal = await import('../scripts/db/lib/temporal.mjs');
  const { consultarTemporal } = await import('../scripts/db/lib/temporal-consulta.mjs');
  bases.prepararBase(DB, { perfil: 'RETAIL' });
  const sql = (texto) => { const r = consultarTemporal(DB, texto); if (!r.ok) throw new Error(r.error); return r.sets[r.sets.length - 1] || []; };

  const s = await abrir();
  const { app, ventana } = s;
  const api = (m, ...a) => ventana.evaluate(([mm, aa]) => window.electronAPI[mm](...aa), [m, a]);
  const filas = (r) => Array.isArray(r) ? r : (Array.isArray(r?.recordset) ? r.recordset : (r?.data ?? []));
  const errores = [];
  ventana.on('pageerror', (e) => errores.push({ donde: 'caja', msg: String(e?.message || e) }));

  const latencias = [];
  const memoria = [];
  let totalCobrado = 0;
  let sonido = false;
  let pantalla = null;

  try {
    // ------------------------------------------------ preparar la caja
    let r = await api('modulosSet', 'hospitality', true);
    expect(r?.success, JSON.stringify(r)).toBeTruthy();
    let cats = filas(await api('getCategories'));
    if (!cats.length) { await api('createCategory', { nombre: 'Carga' }); cats = filas(await api('getCategories')); }
    let marcas = filas(await api('getBrands'));
    if (!marcas.length) { await api('createBrand', { nombre: 'Casa' }); marcas = filas(await api('getBrands')); }
    const idDe = (x) => Number(x?.id ?? x?.category_id ?? x?.brand_id);
    for (const p of PRODUCTOS) {
      await api('agregarProducto', idDe(marcas[0]), idDe(cats[0]), p.pn, p.nombre, p.precio, 0,
        null, null, '02', 0.16, null, { inventory_mode: 'NONE', sellable: 1, base_uom: 'pza' });
    }
    const activos = filas(await api('getActiveProducts'));
    for (const p of PRODUCTOS) expect(activos.some((x) => x.part_number === p.pn), `${p.pn} existe`).toBeTruthy();

    const userId = (await api('sesion')).data.userId;
    r = await api('openShift', { user_id: userId, opening_cash: 1000 });
    expect(r?.success || /ya existe un turno/i.test(String(r?.error ?? '')), JSON.stringify(r)).toBeTruthy();
    await api('setDeviceConfig', { deviceProfile: 'TOUCH_POS' });
    await s.salir();
    await s.entrar();
    await ventana.waitForSelector('app-touch-pos .tp-card', { timeout: 60000 });
    const turno = ventana.getByRole('dialog').filter({ has: ventana.getByRole('heading', { name: 'Abrir turno', exact: true }) });
    if (await turno.count()) await turno.getByRole('button', { name: 'Abrir turno', exact: true }).click();

    // ------------------------------------------------ la pantalla, de verdad
    const abrirPantalla = async () => {
      const ab = await api('customerDisplayOpen', null);
      expect(ab?.ok, JSON.stringify(ab)).toBeTruthy();
      await expect.poll(() => app.windows().some((x) => x.url().includes('customer.html') && !x.isClosed()), { timeout: 20000 }).toBeTruthy();
      const p = app.windows().find((x) => x.url().includes('customer.html') && !x.isClosed());
      await p.waitForLoadState('domcontentloaded');
      p.on('pageerror', (e) => errores.push({ donde: 'pantalla', msg: String(e?.message || e) }));
      p.on('console', (m) => { if (m.type() === 'error') errores.push({ donde: 'pantalla (consola)', msg: m.text() }); });
      await p.waitForFunction(() => !!document.body.dataset.pantalla, null, { timeout: 20000 });
      return p;
    };
    pantalla = await abrirPantalla();
    const leer = () => pantalla.evaluate(leerPantalla);

    const inicio = await leer();
    if (!inicio.conReposo) anotar(0, 'La pantalla no recibió el video de espera del addon', '¿se compiló con WYBIX_ADDON?');
    const botonSonido = ventana.locator('[data-guide=touch-sonido-pantalla]');
    await expect(botonSonido, 'el botón de sonido está en Touch').toBeVisible({ timeout: 20000 });
    await pantalla.screenshot({ path: path.join(SALIDA, 'espera.png') });

    const muestraMemoria = async (venta) => {
      const l = await leer();
      const caja = await ventana.evaluate(() => ({ heap: performance.memory?.usedJSHeapSize ?? null, nodos: document.getElementsByTagName('*').length }));
      memoria.push({ venta, pantallaHeap: l.heap, pantallaNodos: l.nodos, cajaHeap: caja.heap, cajaNodos: caja.nodos });
    };
    await muestraMemoria(0);

    /** Espera la espera y comprueba que el video corre y suena como dice el botón. */
    const comprobarEspera = async (venta) => {
      const ok = await pantalla.waitForFunction(() => document.body.dataset.pantalla === 'idle', null, { timeout: 15000 }).then(() => true, () => false);
      if (!ok) { anotar(venta, 'La pantalla no volvió a la espera tras el «gracias»', (await leer()).pantalla); return; }
      await espera(300);
      const a = await leer();
      await espera(1500);
      const b = await leer();
      if (!b.video || b.video.error) { anotar(venta, 'El video de espera falló', JSON.stringify(b.video)); return; }
      if (b.video.paused || !(b.video.t > a.video.t)) anotar(venta, 'El video de espera no avanza', `${a.video.t.toFixed(2)} → ${b.video.t.toFixed(2)}, paused=${b.video.paused}`);
      if (b.video.muted === sonido) anotar(venta, 'El sonido del video no es el del botón', `muted=${b.video.muted}, botón=${sonido ? 'con sonido' : 'sin sonido'}`);
    };

    const tarjeta = (p) => ventana.locator(`[data-guide=touch-producto][data-guide-clave="${p.pn}"]`).first();
    const totalCaja = async () => dinero(await ventana.locator('.tp-cart__total b').textContent());

    /**
     * Espera a que la pantalla muestre el carrito esperado y devuelve cuánto
     * tardó. `orden`: los nombres en el orden en que entraron.
     */
    const esperarVenta = async (venta, orden, cantidades, desde) => {
      const esperado = await totalCaja();
      const ultimo = orden[orden.length - 1];
      const llego = await pantalla.waitForFunction(([tot, ult, n]) => {
        if (document.body.dataset.pantalla !== 'sale') return false;
        const t = Number(document.querySelector('.cierre__total .amt').textContent.replace(/[^0-9.\-]/g, ''));
        const ls = [...document.querySelectorAll('#saleItems .linea:not(.linea--mas) .linea__n')];
        const last = ls.length ? ls[ls.length - 1].childNodes[0].textContent : '';
        const mas = document.querySelector('#saleItems .linea--mas');
        const vistas = ls.length + (mas ? Number((/y (\d+)/.exec(mas.textContent) || [])[1]) : 0);
        return Math.abs(t - tot) < 0.005 && last.endsWith(ult) && vistas === n;
      }, [esperado, ultimo, orden.length], { timeout: 8000, polling: 16 }).then(() => true, () => false);
      const ms = Date.now() - desde;
      const l = await leer();
      if (!llego) {
        const caja = await ventana.locator('[data-guide=touch-linea]').evaluateAll((fs) => fs.map((f) =>
          `${f.querySelector('.tp-linea__num')?.textContent.trim()} × ${f.querySelector('.tp-linea__nombre')?.textContent.trim()}`));
        await espera(3000);
        const despues = await leer();
        anotar(venta, 'La pantalla no mostró el carrito de la caja', `caja ${esperado} [${caja.join('; ')}] · pantalla ${l.total} en «${l.pantalla}» [${l.lineas.join('; ')}] + ${l.mas} ocultas · 3 s después: ${despues.total} [${despues.lineas.join('; ')}]`);
        await pantalla.screenshot({ path: path.join(SALIDA, `desfase-${venta}.png`) });
        await ventana.screenshot({ path: path.join(SALIDA, `desfase-${venta}-caja.png`) });
        return { l, ms: null };
      }
      latencias.push(ms);
      if (ms > LATENCIA_MAX_MS) anotar(venta, 'La pantalla tardó en mostrar la venta', `${ms} ms`);
      if (l.cortadas) anotar(venta, 'Hay filas cortadas en la lista', `${l.cortadas}`);
      if (l.desbordados) anotar(venta, 'Hay importes desbordados', `${l.desbordados}`);
      if (l.totalFuera) anotar(venta, 'El total se sale de la pantalla');
      if (orden.length > 1 && l.lineas.length === 0) anotar(venta, 'Solo se ve «y N artículos más», ninguna línea');
      if (l.mascota?.fuera) anotar(venta, 'El personaje se sale de la pantalla');
      if (l.mascota?.sobreTotal) anotar(venta, 'El personaje tapa el total');
      if (l.mascota?.sobreImporte) anotar(venta, 'El personaje tapa un importe');
      if (l.video && !l.video.paused) anotar(venta, 'El video de espera sigue corriendo durante la venta');
      /* La cantidad pegada al nombre: «3 × Producto». */
      for (const txt of l.lineas) {
        const nombre = txt.replace(/^\d+ × /, '');
        const q = cantidades.get(nombre);
        if (q == null) { anotar(venta, 'Una línea de la pantalla no está en la caja', txt); continue; }
        const visto = /^(\d+) × /.exec(txt);
        if ((visto ? Number(visto[1]) : 1) !== q) anotar(venta, 'La cantidad no cuadra', `${txt} (caja ${q})`);
      }
      return { l, ms };
    };

    /** Cobra lo que hay en el carrito; devuelve el total cobrado. */
    const cobrar = async (venta, metodo) => {
      const total = await totalCaja();
      const servicio = ventana.locator('.tp-servicio button', { hasText: 'Para llevar' });
      if (await servicio.count() && !(await servicio.first().evaluate((b) => b.classList.contains('on')))) await servicio.first().click();
      await ventana.click('[data-guide=touch-cobrar]');
      if (metodo === 'TARJETA') await ventana.click('.tp-metodo:has-text("Tarjeta")');
      else await ventana.locator('.tp-rapidas button').first().click();
      await ventana.click('.tp-cobro__confirmar');
      const listo = ventana.locator('.tp-overlay--exito .tp-primaria', { hasText: 'Listo' });
      const ok = await listo.waitFor({ timeout: 30000 }).then(() => true, () => false);
      if (!ok) { anotar(venta, 'La caja no confirmó el cobro'); await ventana.screenshot({ path: path.join(SALIDA, `cobro-${venta}.png`) }); return 0; }
      /* El «gracias» con el total, antes de cerrar el aviso. */
      const gracias = await pantalla.waitForFunction((t) => document.body.dataset.pantalla === 'checkout'
        && Math.abs(Number(document.getElementById('coTotal').textContent.replace(/[^0-9.\-]/g, '')) - t) < 0.005, total, { timeout: 5000 })
        .then(() => true, () => false);
      if (!gracias) { const l = await leer(); anotar(venta, 'La pantalla no dio el «gracias» con el total', `${l.pantalla} · ${l.coTotal} ≠ ${total}`); }
      const premios = ventana.getByRole('button', { name: 'Continuar' });
      if (await premios.count()) await premios.first().click().catch(() => {});
      await listo.click();
      return total;
    };

    // ------------------------------------------------ el día
    const t0 = Date.now();
    for (let v = 1; v <= VENTAS; v++) {
      const tam = elegir(TAMANOS);
      const rafaga = rnd() < 0.25;
      const metodo = rnd() < 0.3 ? 'TARJETA' : 'EFECTIVO';

      /* Escoge productos distintos y cuántas veces se toca cada uno. */
      const elegidos = [];
      const libres = [...PRODUCTOS];
      for (let i = 0; i < tam && libres.length; i++) elegidos.push(libres.splice(entre(0, libres.length - 1), 1)[0]);
      const toques = [];
      for (const p of elegidos) { const n = rnd() < 0.2 ? entre(2, 4) : 1; for (let k = 0; k < n; k++) toques.push(p); }
      /* A veces se vuelve a tocar uno anterior al final: la línea no se mueve. */
      if (elegidos.length > 2 && rnd() < 0.2) toques.push(elegidos[0]);

      const orden = [];
      const cantidades = new Map();
      for (const p of toques) {
        if (!cantidades.has(p.nombre)) orden.push(p.nombre);
        cantidades.set(p.nombre, (cantidades.get(p.nombre) || 0) + 1);
      }

      let desde = Date.now();
      if (rafaga) {
        /* Ráfaga: todos los toques en el mismo tick, como un dedo nervioso. */
        await ventana.evaluate((pns) => {
          for (const pn of pns) document.querySelector(`[data-guide=touch-producto][data-guide-clave="${pn}"]`)?.click();
        }, toques.map((p) => p.pn));
        desde = Date.now();
      } else {
        for (const p of toques) { await tarjeta(p).click(); }
        desde = Date.now();
      }
      await expect.poll(async () => ventana.locator('[data-guide=touch-linea]').count(), { timeout: 10000 }).toBe(orden.length);
      const { l } = await esperarVenta(v, orden, cantidades, desde);

      if (tam >= 25 && !fs.existsSync(path.join(SALIDA, 'venta-larga.png'))) await pantalla.screenshot({ path: path.join(SALIDA, 'venta-larga.png') });
      if (tam >= 25 && l.mas === 0) anotar(v, 'Una venta de 25 líneas no resume las que no caben');

      /* Quitar líneas a media venta (de cada 7 ventas grandes). */
      if (orden.length >= 3 && v % 7 === 0) {
        const fila = ventana.locator('[data-guide=touch-linea]').last();
        const nombre = (await fila.locator('.tp-linea__nombre').textContent()).trim();
        const q = cantidades.get(nombre) ?? 1;
        for (let k = 0; k < q; k++) await fila.locator('.tp-linea__qty button').first().click();
        cantidades.delete(nombre);
        orden.splice(orden.indexOf(nombre), 1);
        /* Primero que la caja la quite: su total es la referencia. */
        await expect.poll(async () => ventana.locator('[data-guide=touch-linea]').count(), { timeout: 10000 }).toBe(orden.length);
        await esperarVenta(v, orden, cantidades, Date.now());
      }

      /* Cerrar y volver a abrir la pantalla a media venta: se pone al día. */
      if (v === Math.ceil(VENTAS / 2)) {
        await api('customerDisplayClose');
        await expect.poll(() => app.windows().some((x) => x.url().includes('customer.html') && !x.isClosed()), { timeout: 10000 }).toBeFalsy();
        pantalla = await abrirPantalla();
        const re = await pantalla.waitForFunction(([n]) => {
          const ls = document.querySelectorAll('#saleItems .linea:not(.linea--mas)').length;
          const mas = document.querySelector('#saleItems .linea--mas');
          return document.body.dataset.pantalla === 'sale' && ls > 0 && ls + (mas ? Number((/y (\d+)/.exec(mas.textContent) || [])[1]) : 0) === n;
        }, [orden.length], { timeout: 8000 }).then(() => true, () => false);
        if (!re) { const x = await leer(); anotar(v, 'Al reabrir a media venta la pantalla no se puso al día', `${x.pantalla}, ${x.lineas.length} + ${x.mas} de ${orden.length}`); }
        else nota(`venta ${v}: pantalla cerrada y reabierta a media venta (${orden.length} líneas): se puso al día`);
        /* La decisión de sonido llega con los datos del negocio, un instante después. */
        const conservado = await pantalla.waitForFunction((son) => {
          const vid = document.getElementById('reposoVideo');
          return !vid || vid.muted === !son;
        }, sonido, { timeout: 3000 }).then(() => true, () => false);
        if (!conservado) {
          const d = await pantalla.evaluate(() => { const vid = document.getElementById('reposoVideo'); return { muted: vid.muted, on: vid.classList.contains('on'), src: vid.getAttribute('src'), pantalla: document.body.dataset.pantalla }; });
          const b = await pantalla.evaluate(() => window.customerAPI?.getBusiness?.().then((x) => ({ sonido: x?.sonido, video: !!x?.marca?.videoReposo })).catch((e) => String(e)));
          anotar(v, 'Al reabrir, el sonido del video no se conservó', JSON.stringify({ ...d, negocio: b }));
        }
      }

      totalCobrado += await cobrar(v, metodo);

      /* Vaciar un carrito justo después de cobrar (aún con el «gracias»):
         la pantalla no puede quedarse con una venta que ya no existe. */
      if (v % 11 === 0) {
        const p = PRODUCTOS[v % PRODUCTOS.length];
        await tarjeta(p).click();
        await ventana.locator('[data-guide=touch-linea] .tp-linea__qty button').first().click();
        await expect.poll(async () => ventana.locator('[data-guide=touch-linea]').count(), { timeout: 5000 }).toBe(0);
        await espera(600);
        const x = await leer();
        if (x.pantalla === 'sale') anotar(v, 'Carrito vaciado justo después de cobrar: la pantalla se queda con una venta que ya no existe', `${x.lineas.join(', ')} · ${x.total}`);
        /* Y la caja sigue: lo que venga después se ve. */
        if (x.pantalla === 'sale') { await espera(9000); const y = await leer(); if (y.pantalla === 'sale') anotar(v, '… y sigue ahí 9 s después'); }
      }

      /* El botón de sonido: se enciende a un tercio y se apaga a dos tercios. */
      if (v === Math.ceil(VENTAS / 3) || v === Math.ceil((2 * VENTAS) / 3)) {
        await botonSonido.click();
        sonido = !sonido;
        await expect(botonSonido).toHaveAttribute('aria-pressed', String(sonido));
        nota(`venta ${v}: sonido ${sonido ? 'encendido' : 'apagado'}`);
      }

      /* De vez en cuando, la espera entera (el resto de las ventas empieza en pleno «gracias»). */
      if (v % 10 === 0 || v === VENTAS) {
        await comprobarEspera(v);
        if (v === 10) await pantalla.screenshot({ path: path.join(SALIDA, 'espera-tras-ventas.png') });
      }
      if (v % 25 === 0 || v === VENTAS) {
        await muestraMemoria(v);
        console.log(`   ${v}/${VENTAS} ventas · ${((Date.now() - t0) / 1000).toFixed(0)} s · p95 ${pct(latencias, 0.95)} ms`);
      }
    }

    // ------------------------------------------------ la cuenta final
    const vendido = sql('SELECT COUNT(*) n, ISNULL(SUM(total), 0) total FROM dbo.sales;')[0];
    if (Number(vendido.n) !== VENTAS) anotar('fin', 'Ventas en la base ≠ ventas cobradas', `${vendido.n} ≠ ${VENTAS}`);
    if (Math.abs(Number(vendido.total) - totalCobrado) > 0.01) anotar('fin', 'Total en la base ≠ total cobrado', `${vendido.total} ≠ ${totalCobrado.toFixed(2)}`);

    const p50 = pct(latencias, 0.5), p95 = pct(latencias, 0.95), max = Math.max(0, ...latencias);
    if (p95 > LATENCIA_P95_MS) anotar('fin', 'La pantalla responde lento (p95)', `${p95} ms`);
    const m0 = memoria[0], mf = memoria[memoria.length - 1];
    if (mf.pantallaNodos > m0.pantallaNodos * 1.5 + 200) anotar('fin', 'Los nodos de la pantalla crecen con las ventas', `${m0.pantallaNodos} → ${mf.pantallaNodos}`);
    if (m0.pantallaHeap && mf.pantallaHeap - m0.pantallaHeap > 40 * 1024 * 1024) anotar('fin', 'La memoria de la pantalla crece con las ventas', `${(m0.pantallaHeap / 1048576).toFixed(1)} → ${(mf.pantallaHeap / 1048576).toFixed(1)} MB`);
    for (const e of errores) anotar('errores', `Error en ${e.donde}`, e.msg.slice(0, 300));

    const reporte = {
      ventas: VENTAS, semilla: Number(process.env.PC_SEMILLA) || 4242, duracion_s: Math.round((Date.now() - t0) / 1000),
      latencia_ms: { p50, p95, max, muestras: latencias.length },
      memoria, total_cobrado: Math.round(totalCobrado * 100) / 100, base: vendido, notas, hallazgos,
    };
    fs.writeFileSync(path.join(SALIDA, 'reporte.json'), JSON.stringify(reporte, null, 2));
    console.log(`\n   ${VENTAS} ventas en ${reporte.duracion_s} s · pantalla p50 ${p50} ms, p95 ${p95} ms, máx ${max} ms`);
    console.log(`   pantalla: nodos ${m0.pantallaNodos} → ${mf.pantallaNodos}, heap ${(m0.pantallaHeap / 1048576).toFixed(1)} → ${(mf.pantallaHeap / 1048576).toFixed(1)} MB`);
    console.log(`   ${hallazgos.length} hallazgo(s) · reporte en tmp/e2e-pantalla-cliente/reporte.json`);
  } catch (e) {
    await ventana.screenshot({ path: path.join(SALIDA, 'fallo-caja.png') }).catch(() => {});
    if (pantalla) await pantalla.screenshot({ path: path.join(SALIDA, 'fallo-pantalla.png') }).catch(() => {});
    fs.writeFileSync(path.join(SALIDA, 'proceso-principal.log'), s.registro.join(''));
    throw e;
  } finally {
    await s.cerrar();
    if (!process.env.PC_CONSERVAR) temporal.eliminar(DB);
  }
  expect(hallazgos, JSON.stringify(hallazgos, null, 2)).toEqual([]);
});
