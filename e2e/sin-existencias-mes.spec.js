/**
 * UN MES DE UNA TIENDA QUE VENDE SIN EXISTENCIAS, AUDITADO (0099).
 *
 *     npm run e2e:sin-existencias-mes                 (30 días)
 *     SINEXIST_DIAS=7 npm run e2e:sin-existencias-mes  (de 3 a 90 días)
 *
 * Mismo método que taqueria-mes: Electron de verdad, por los canales que usan
 * las pantallas (Inventario, Compras, Venta, Corte, Configuración). Lo único
 * que se escribe a mano en SQL es la fecha, y los traspasos entre sucursales
 * (sus canales exigen la nube; se llama al MISMO procedimiento que llaman).
 *
 * La tienda tiene productos con las tres reglas de «Cuando se acaba»:
 *   · Refresco y Queso (kg)   → «Seguir vendiendo»: se surten tarde y quedan en negativo.
 *   · Leche                   → «Dejar de vender»: se bloquea aunque el negocio venda sin existencias.
 *   · Pan, Arroz, Torta       → «Lo del negocio»: el ajuste global se prende el día 10 y se apaga el 20.
 *   · Torta de jamón es RECETA (jamón en gramos + bolillo): manda la regla de la torta.
 *
 * Mientras opera, la prueba lleva SU contabilidad y decide qué venta DEBE
 * pasar y cuál DEBE bloquearse. Al final compara con Wybix:
 *
 *   · cada venta: pasó o se bloqueó como dice la regla;
 *   · cada corte: efectivo esperado y diferencia;
 *   · cada producto: existencia (también negativa) y kárdex;
 *   · conteo físico de una existencia negativa, y devolución de algo vendido en negativo;
 *   · alertas (agotado / poca existencia), reorden y pedido sugerido con negativos;
 *   · valor del inventario (no resta lo negativo);
 *   · traspasos: no sale lo que no hay; lo que llega sí tapa el negativo;
 *   · DOS CAJAS cobrando la última pieza a la vez: con «seguir vendiendo» pasan
 *     las dos y queda en −1; con «dejar de vender» pasa exactamente una;
 *   · el estado de resultados del mes y lo vendido por producto.
 *
 * Al final, las PANTALLAS (lo que antes era una verificación suelta en tmp/):
 * Touch (tarjeta «Sin existencias», aviso y cobro), Venta Retail (aviso),
 * Configuración (ajuste del negocio) e Inventario (ficha «Cuando se acaba»).
 *
 * No se detiene en el primer problema: anota hallazgos, escribe
 * tmp/e2e-sin-existencias-mes/reporte.json y falla si hubo alguno.
 * La base es Wybix_E2E_SinExistMes; se borra salvo con SINEXIST_CONSERVAR=1.
 */
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { test, expect, _electron: electron } = require('@playwright/test');
const { nuevoPerfil, opcionesDeArranque } = require('./perfil');
const { CUENTAS } = require('./fixtures');

const DB = 'Wybix_E2E_SinExistMes';
const DIAS = Math.max(3, Math.min(90, Number(process.env.SINEXIST_DIAS) || 30));
const SALIDA = path.join(__dirname, '..', 'tmp', 'e2e-sin-existencias-mes');

// ------------------------------------------------------------------ bitácora
const hallazgos = [];
const notas = [];
const anotar = (dia, que, detalle = '') => {
  hallazgos.push({ dia, que, detalle });
  console.log(`   HALLAZGO [${dia}] ${que}${detalle ? ' · ' + detalle : ''}`);
};
const nota = (que) => { notas.push(que); console.log(`   nota  ${que}`); };

// ------------------------------------------------------- azar reproducible
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rnd = mulberry32(Number(process.env.SINEXIST_SEMILLA) || 2099);
const entre = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const elegir = (pesos) => { let r = rnd() * pesos.reduce((s, [, p]) => s + p, 0);
  for (const [v, p] of pesos) { r -= p; if (r <= 0) return v; } return pesos[pesos.length - 1][0]; };

const c2 = (n) => Math.round(n * 100) / 100;
const c4 = (n) => Math.round(n * 10000) / 10000;
const $ = (n) => `$${Number(n).toFixed(2)}`;
const pad = (n) => String(n).padStart(2, '0');
const fechaLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------- el catálogo
/* `regla` es lo que se captura en la ficha: SI = seguir vendiendo, NO = dejar
   de vender, NEGOCIO = lo que diga Configuración. `costos` por semana, en la
   unidad de COMPRA (kilo para el jamón). */
const PRODUCTOS = {
  refresco: { pn: 'SE-REF', nombre: 'Refresco 600 ml', precio: 20, regla: 'SI', uom: 'pza', costos: [12, 12, 12.5, 12.5, 13] },
  queso:    { pn: 'SE-QUE', nombre: 'Queso fresco',    precio: 0.16, regla: 'SI', uom: 'g', kilo: true, granel: true, costos: [110, 112, 112, 115, 115] },
  leche:    { pn: 'SE-LEC', nombre: 'Leche 1 L',       precio: 28, regla: 'NO', uom: 'pza', costos: [21, 21, 21.5, 21.5, 22] },
  pan:      { pn: 'SE-PAN', nombre: 'Pan dulce',       precio: 9,  regla: 'NEGOCIO', uom: 'pza', costos: [4.5, 4.5, 4.6, 4.6, 4.7] },
  arroz:    { pn: 'SE-ARR', nombre: 'Arroz 1 kg',      precio: 32, regla: 'NEGOCIO', uom: 'pza', costos: [22, 22, 22, 23, 23] },
  /* Insumos de la torta: no se venden solos. */
  jamon:    { pn: 'SE-JAM', nombre: 'Jamón de pierna', insumo: true, uom: 'g', kilo: true, costos: [150, 150, 155, 155, 158] },
  bolillo:  { pn: 'SE-BOL', nombre: 'Bolillo',         insumo: true, uom: 'pza', costos: [2, 2, 2, 2.2, 2.2] },
  /* Receta. */
  torta:    { pn: 'SE-TOR', nombre: 'Torta de jamón',  precio: 45, regla: 'NEGOCIO', receta: { jamon: 80, bolillo: 1 } },
};
for (const p of Object.values(PRODUCTOS)) p.factor = p.kilo ? 1000 : 1;
const DIRECTOS = Object.keys(PRODUCTOS).filter((k) => !PRODUCTOS[k].receta);
const VENDIBLES = Object.keys(PRODUCTOS).filter((k) => !PRODUCTOS[k].insumo);
const PESOS = [['refresco', 30], ['pan', 26], ['torta', 14], ['leche', 12], ['queso', 10], ['arroz', 8]];
const CANTIDAD = { refresco: [1, 3], pan: [2, 6], torta: [1, 2], leche: [1, 2], queso: [5, 20], arroz: [1, 2] };
const TICKETS_POR_DIA = [26, 24, 26, 28, 34, 40, 30];   // lunes a domingo
const FONDO = 1000;
const DIA_PRENDE = 10, DIA_APAGA = 20;

// ------------------------------------------------------------- la sesión
async function abrir() {
  const perfil = await nuevoPerfil(DB);
  const app = await electron.launch(opcionesDeArranque(perfil));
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
  await entrar();
  const cerrar = async () => {
    await app.close().catch(() => {});
    try { fs.rmSync(perfil, { recursive: true, force: true }); } catch { /* noop */ }
  };
  return { app, ventana, cerrar, entrar };
}

test.describe.configure({ mode: 'serial' });

test('Un mes vendiendo sin existencias: reglas, negativos, dos cajas, alertas, cortes, resultados y pantallas', async () => {
  test.setTimeout(3 * 60 * 60 * 1000);
  fs.rmSync(SALIDA, { recursive: true, force: true });
  fs.mkdirSync(SALIDA, { recursive: true });

  const bases = await import('./preparar-bases.mjs');
  const temporal = await import('../scripts/db/lib/temporal.mjs');
  const { consultarTemporal } = await import('../scripts/db/lib/temporal-consulta.mjs');
  bases.prepararBase(DB, { perfil: 'RETAIL' });

  const sqlSets = (texto) => { const r = consultarTemporal(DB, texto); if (!r.ok) throw new Error(r.error); return r.sets; };
  const sql = (texto) => { const s = sqlSets(texto); return s.length ? s[s.length - 1] : []; };
  const sqlIntento = (texto) => { const r = consultarTemporal(DB, texto); return r.ok ? { ok: true, sets: r.sets } : { ok: false, error: r.error }; };

  const sesion = await abrir();
  const { ventana } = sesion;
  const api = (m, ...a) => ventana.evaluate(([mm, aa]) => window.electronAPI[mm](...aa), [m, a]);
  const wy = (ruta, p) => ventana.evaluate(([r, pp]) => r.split('.').reduce((o, k) => o[k], window.wybix)(pp), [ruta, p]);
  const filas = (r) => Array.isArray(r) ? r : (Array.isArray(r?.recordset) ? r.recordset : (Array.isArray(r?.data) ? r.data : []));
  const exigir = (r, que) => { if (!r?.success) throw new Error(`${que}: ${r?.error ?? JSON.stringify(r)}`); return r; };
  const ir = async (ruta) => {
    await ventana.evaluate((r) => {
      const base = location.pathname.slice(0, location.pathname.indexOf('/browser/') + '/browser'.length);
      history.pushState({}, '', base + r); dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    }, ruta);
    await espera(1800);
  };
  const foto = async (n) => { await espera(500); await ventana.screenshot({ path: path.join(SALIDA, `${n}.png`) }).catch(() => {}); };

  try {
    const yo = (await api('sesion')).data.userId;

    // ==================================================== CONFIGURACIÓN
    await api('createCategory', { nombre: 'Tienda' });
    await api('createCategory', { nombre: 'Insumos' });
    await api('createBrand', { nombre: 'Casa' });
    const cats = filas(await api('getCategories'));
    const cat = (n) => Number(cats.find((c) => (c.namee ?? c.name ?? c.nombre) === n)?.id);
    const marca = Number(filas(await api('getBrands'))[0]?.id);

    for (const [k, p] of Object.entries(PRODUCTOS)) {
      const control = p.receta
        ? { inventory_mode: 'RECIPE', sellable: 1, base_uom: 'pza', sell_without_stock: p.regla }
        : { inventory_mode: 'DIRECT', sellable: p.insumo ? 0 : 1, base_uom: p.uom, allow_decimal_qty: !!(p.decimal || p.kilo),
            ...(p.insumo ? {} : { sell_without_stock: p.regla }) };
      const r = await api('agregarProducto', marca, cat(p.insumo ? 'Insumos' : 'Tienda'), p.pn, p.nombre, p.precio ?? 0, 0,
        null, null, '02', p.insumo ? 0 : 0.16, null, control);
      if (r && r.success === false) throw new Error(`alta de ${k}: ${r.error}`);
    }
    const filaProd = Object.fromEntries(sql(`SELECT part_number, id, sell_without_stock, base_uom FROM dbo.products;`).map((r) => [r.part_number, r]));
    for (const [k, p] of Object.entries(PRODUCTOS)) {
      const f = filaProd[p.pn];
      expect(f, `producto ${k}`).toBeTruthy();
      p.id = Number(f.id);
      if (p.insumo || p.receta) continue;
      const esperado = p.regla === 'SI' ? true : p.regla === 'NO' ? false : null;
      if (f.sell_without_stock !== esperado) anotar('config', `El alta de ${p.nombre} no guardó «Cuando se acaba»`, `${f.sell_without_stock} ≠ ${esperado}`);
      if (f.base_uom !== p.uom) anotar('config', `${p.nombre} no quedó en ${p.uom}`, f.base_uom);
    }
    /* El jamón se compra por kilo y la receta lo pide en gramos. */
    for (const k of ['jamon', 'queso']) {
      exigir(await wy('presentations.save', { productId: PRODUCTOS[k].id, name: 'Kilo', factorToBase: 1000, isDefault: true }), `presentación Kilo de ${k}`);
      PRODUCTOS[k].presentacion = Number(sql(`SELECT TOP 1 id FROM dbo.product_presentations WHERE product_id = ${PRODUCTOS[k].id} ORDER BY id DESC;`)[0]?.id);
    }
    exigir(await wy('recipes.save', { productId: PRODUCTOS.torta.id, lines: Object.entries(PRODUCTOS.torta.receta)
      .map(([k, q]) => ({ ingredientProductId: PRODUCTOS[k].id, inputQty: q, inputUom: PRODUCTOS[k].uom })) }), 'receta de la torta');

    const prov = Number(exigir(await api('addSupplier', 'Abarrotes del Centro'), 'proveedor').data.id);
    const panadero = Number(exigir(await api('addSupplier', 'Panadería La Espiga'), 'panadero').data.id);
    /* El pedido sugerido agrupa por el proveedor del producto: el de la compra. */

    // ======================================================= EL MODELO
    const modelo = {
      negocio: false,
      stock: Object.fromEntries(DIRECTOS.map((k) => [k, 0])),
      costo: Object.fromEntries(DIRECTOS.map((k) => [k, 0])),
      vendidos: Object.fromEntries(VENDIBLES.map((k) => [k, 0])),
      tickets: 0, cobrado: 0, devuelto: 0, costoVentas: 0, ajustes: 0,
      bloqueos: { esperados: 0, wybix: 0 }, negativos: {},
    };
    const regla = (k) => { const r = PRODUCTOS[k].regla; return r === 'SI' ? true : r === 'NO' ? false : modelo.negocio; };
    const consumo = (l) => (PRODUCTOS[l.k].receta
      ? Object.fromEntries(Object.entries(PRODUCTOS[l.k].receta).map(([i, q]) => [i, q * l.qty]))
      : { [l.k]: l.qty });
    /** Lo que dice la regla 0099: falta algo y alguna línea que lo consume NO puede seguir. */
    const debeBloquearse = (lineas) => {
      const uso = {}, quien = {};
      for (const l of lineas) for (const [i, q] of Object.entries(consumo(l))) {
        uso[i] = (uso[i] || 0) + q; (quien[i] ||= []).push(l.k);
      }
      return Object.entries(uso).some(([i, q]) => modelo.stock[i] + 1e-9 < q && quien[i].some((k) => !regla(k)));
    };
    const aplicarVenta = (lineas) => {
      for (const l of lineas) {
        modelo.vendidos[l.k] += l.qty;
        for (const [i, q] of Object.entries(consumo(l))) { modelo.stock[i] = c4(modelo.stock[i] - q); modelo.costoVentas += q * modelo.costo[i]; }
      }
    };

    // ===================================================== LA FECHA
    const hoy = new Date(); hoy.setHours(12, 0, 0, 0);
    const diaSim = (i) => { const d = new Date(hoy); d.setDate(hoy.getDate() - (DIAS - i)); return d; };
    const primerDia = fechaLocal(diaSim(0)), ultimoDia = fechaLocal(diaSim(DIAS - 1));
    console.log(`\n== La tienda, del ${primerDia} al ${ultimoDia} (${DIAS} días)`);

    sql(`IF OBJECT_ID('dbo.zz_e2e_marca') IS NULL CREATE TABLE dbo.zz_e2e_marca (tabla SYSNAME NOT NULL PRIMARY KEY, col SYSNAME NOT NULL, max_id BIGINT NOT NULL);`);
    const TIPOS_FECHA = `('date','datetime','datetime2','smalldatetime','datetimeoffset')`;
    const marcar = () => sql(`
      DELETE FROM dbo.zz_e2e_marca;
      DECLARE @s NVARCHAR(MAX) = N'';
      SELECT @s += N'INSERT dbo.zz_e2e_marca SELECT N''' + t.name + N''', N''' + c.name + N''', ISNULL(MAX(' + QUOTENAME(c.name) + N'), 0) FROM dbo.' + QUOTENAME(t.name) + N';'
        FROM sys.tables t JOIN sys.identity_columns c ON c.object_id = t.object_id
       WHERE t.schema_id = SCHEMA_ID('dbo') AND t.name NOT LIKE N'zz[_]%' AND t.name NOT LIKE N'%lease%' AND t.name NOT LIKE N'%licen%'
         AND EXISTS (SELECT 1 FROM sys.columns d JOIN sys.types y ON y.user_type_id = d.user_type_id
                      WHERE d.object_id = t.object_id AND y.name IN ${TIPOS_FECHA} AND d.is_computed = 0);
      EXEC sp_executesql @s;`);
    const mover = (dias) => sql(`
      DECLARE @s NVARCHAR(MAX) = N'';
      SELECT @s += N'DISABLE TRIGGER ALL ON dbo.' + QUOTENAME(m.tabla) + N'; UPDATE dbo.' + QUOTENAME(m.tabla) + N' SET '
               + STRING_AGG(CAST(QUOTENAME(d.name) + N' = DATEADD(day, -${dias}, ' + QUOTENAME(d.name) + N')' AS NVARCHAR(MAX)), N', ')
               + N' WHERE ' + QUOTENAME(m.col) + N' > ' + CAST(m.max_id AS NVARCHAR(20)) + N'; ENABLE TRIGGER ALL ON dbo.' + QUOTENAME(m.tabla) + N';'
        FROM dbo.zz_e2e_marca m
        JOIN sys.columns d ON d.object_id = OBJECT_ID(N'dbo.' + m.tabla)
        JOIN sys.types y ON y.user_type_id = d.user_type_id
       WHERE y.name IN ${TIPOS_FECHA} AND d.is_computed = 0
       GROUP BY m.tabla, m.col, m.max_id;
      EXEC sp_executesql @s;`);

    const stockWybix = () => Object.fromEntries(sql(`SELECT id, stock FROM dbo.products;`).map((r) => [Number(r.id), Number(r.stock)]));
    const compararStock = (dia, que) => {
      const w = stockWybix();
      for (const k of DIRECTOS) {
        if (Math.abs(w[PRODUCTOS[k].id] - modelo.stock[k]) > 0.005) {
          anotar(dia, `${que}: la existencia de ${PRODUCTOS[k].nombre} no es la esperada`, `Wybix ${w[PRODUCTOS[k].id]} · esperado ${modelo.stock[k]}`);
          modelo.stock[k] = w[PRODUCTOS[k].id];   // se sigue desde lo que dice Wybix
        }
      }
    };

    /* Segunda caja, para cobrar a la vez. */
    let caja2 = null;
    {
      const r = await api('registersAdd', { name: 'Caja 2', code: 'C2' });
      caja2 = Number(r?.data?.id ?? r?.data?.register_id ?? 0) || null;
      if (!caja2) nota(`no se pudo dar de alta la Caja 2 (${r?.error ?? JSON.stringify(r).slice(0, 120)}); las dos ventas a la vez usarán la misma caja`);
    }

    const cortes = [];
    let devolucionHecha = false;
    const concurrencia = [];
    const revisiones = [];
    const traspasos = [];
    let traspasoHecho = false;

    for (let i = 0; i < DIAS; i++) {
      const fecha = diaSim(i);
      const dia = fechaLocal(fecha);
      const dow = (fecha.getDay() + 6) % 7;
      const semana = Math.floor(i / 7);
      const t0 = Date.now();
      marcar();

      // ---------------------------------------- el ajuste del negocio
      if (i === Math.min(DIA_PRENDE, DIAS - 2) || i === Math.min(DIA_APAGA, DIAS - 1)) {
        const prender = i === Math.min(DIA_PRENDE, DIAS - 2);
        const r = await api('venderSinExistencias', { enabled: prender });
        if (!r?.success || r.enabled !== prender) anotar(dia, `Configuración no ${prender ? 'prendió' : 'apagó'} «Seguir vendiendo»`, JSON.stringify(r));
        modelo.negocio = prender;
        const cfg = await api('getConfig');
        const leido = cfg?.data?.sell_without_stock ?? cfg?.sell_without_stock;
        if (!!leido !== prender) anotar(dia, 'getConfig no refleja el ajuste del negocio', String(leido));
        nota(`[${dia}] el negocio ${prender ? 'PRENDE' : 'APAGA'} «seguir vendiendo cuando se acaba»`);
      }

      // ------------------------------------------------ abrir el turno
      exigir(await api('openShift', { user_id: yo, opening_cash: FONDO }), `[${dia}] abrir turno`);
      const turno = sql(`SELECT TOP 1 id, register_id FROM dbo.cash_closures WHERE closed_at IS NULL ORDER BY id DESC;`)[0];
      const caja = Number(turno.register_id);
      let efectivo = FONDO;

      // --------------------------------- compras (tarde, a propósito)
      const comprar = async (proveedor, metodo, renglones) => {
        renglones = renglones.filter((x) => x.cantidad > 0);
        if (!renglones.length) return;
        const subtotal = c2(renglones.reduce((s, r) => s + r.cantidad * r.precio, 0));
        const r = await api('registerPurchase', {
          user_id: yo, supplier_id: proveedor, tax_rate: 0, tax_amount: 0, subtotal, total: subtotal,
          payment_method: metodo, register_id: caja,
          detalles: renglones.map((x) => {
            const p = PRODUCTOS[x.k];
            /* El margen que conserva el precio de hoy, como lo calcula Compras. */
            const margen = p.insumo ? 0 : c2((p.precio / ((x.precio / p.factor) * 1.16) - 1) * 100);
            return { product_id: p.id, cantidad: x.cantidad, precio_unitario: x.precio, profit_percent: margen, presentation_id: p.presentacion ?? null };
          }),
        });
        if (!r?.success) { anotar(dia, 'No se registró una compra', `${r?.error} · ${renglones.map((x) => x.k).join(', ')}`); return; }
        const negativosAntes = renglones.filter((x) => modelo.stock[x.k] < 0).map((x) => `${x.k} ${modelo.stock[x.k]}`);
        for (const x of renglones) {
          const p = PRODUCTOS[x.k];
          modelo.stock[x.k] = c4(modelo.stock[x.k] + x.cantidad * p.factor);
          modelo.costo[x.k] = c4(x.precio / p.factor);
        }
        if (negativosAntes.length) nota(`[${dia}] la compra tapa negativos: ${negativosAntes.join(', ')}`);
        if (metodo === 'EFECTIVO') efectivo -= subtotal;
        /* Comprar no debe mover el precio de venta. */
        const precios = Object.fromEntries(sql(`SELECT id, price FROM dbo.products WHERE id IN (${renglones.map((x) => PRODUCTOS[x.k].id).join(',')});`).map((f) => [Number(f.id), Number(f.price)]));
        for (const x of renglones.filter((y) => !PRODUCTOS[y.k].insumo)) {
          const p = PRODUCTOS[x.k], ahora = precios[p.id];
          if (Math.abs(ahora - p.precio) > 0.004) {
            if (Math.abs(ahora - p.precio) > 0.05) anotar(dia, `Comprar ${p.nombre} cambió su precio de venta`, `${$(p.precio)} → ${$(ahora)}`);
            else nota(`[${dia}] ${p.nombre}: el margen redondeó el precio ${$(p.precio)} → ${$(ahora)}`);
            p.precio = ahora;
          }
        }
      };
      const costoHoy = (k) => PRODUCTOS[k].costos[semana % PRODUCTOS[k].costos.length];
      const hasta = (k, meta) => Math.max(0, Math.ceil(meta - modelo.stock[k] / PRODUCTOS[k].factor));
      const surtir = [];
      if (i % 4 === 0) surtir.push({ k: 'refresco', cantidad: hasta('refresco', 50), precio: costoHoy('refresco') });
      if (i % 3 === 0) surtir.push({ k: 'leche', cantidad: hasta('leche', 16), precio: costoHoy('leche') });
      if (modelo.stock.arroz < 15) surtir.push({ k: 'arroz', cantidad: hasta('arroz', 40), precio: costoHoy('arroz') });
      if (i % 5 === 0) surtir.push({ k: 'queso', cantidad: hasta('queso', 4), precio: costoHoy('queso') });
      if (i % 3 === 0) surtir.push({ k: 'jamon', cantidad: hasta('jamon', 4), precio: costoHoy('jamon') });
      await comprar(prov, 'TRANSFERENCIA', surtir);
      /* El panadero deja lo mismo cada mañana y se le paga del cajón. */
      await comprar(panadero, 'EFECTIVO', [{ k: 'pan', cantidad: 30, precio: costoHoy('pan') }, { k: 'bolillo', cantidad: 6, precio: costoHoy('bolillo') }]);
      compararStock(dia, 'después de las compras');

      // ---------------------------------------------------- vender
      const nTickets = Math.round(TICKETS_POR_DIA[dow] * (0.85 + rnd() * 0.3));
      const delDia = { tickets: 0, total: 0, efectivo: 0, bloqueadas: 0 };
      const ventasDelDia = [];
      const armarLineas = () => {
        const n = elegir([[1, 50], [2, 35], [3, 15]]);
        const usadas = new Set(), lineas = [];
        for (let j = 0; j < n; j++) {
          const k = elegir(PESOS);
          if (usadas.has(k)) continue;
          usadas.add(k);
          const [a, b] = CANTIDAD[k];
          lineas.push({ k, qty: PRODUCTOS[k].granel ? entre(a, b) * 50 : entre(a, b) });
        }
        return lineas;
      };
      const totalDe = (lineas) => c2(lineas.reduce((s, l) => s + l.qty * PRODUCTOS[l.k].precio, 0));
      const intentoDeVenta = (lineas, metodo, registerId) => api('registerSaleV2', {
        userId: yo, paymentMethod: metodo, registerId, serviceMode: 'TAKEAWAY',
        lines: lineas.map((l) => ({ productId: PRODUCTOS[l.k].id, qty: l.qty, unitPrice: PRODUCTOS[l.k].precio, catalogPrice: null, options: [] })),
      });
      const registrar = (lineas, metodo, r) => {
        const total = totalDe(lineas);
        if (r.total != null && Math.abs(Number(r.total) - total) > 0.01) anotar(dia, `La venta ${r.saleId} cobró otro total`, `${$(r.total)} ≠ ${$(total)}`);
        aplicarVenta(lineas);
        modelo.tickets++; modelo.cobrado += total; delDia.tickets++; delDia.total += total;
        if (metodo === 'EFECTIVO') { efectivo += total; delDia.efectivo += total; }
        const v = { saleId: r.saleId, total, lineas, metodo };
        ventasDelDia.push(v);
        return v;
      };
      const cobrar = async (lineas, metodo) => {
        const bloquear = debeBloquearse(lineas);
        const antes = Object.fromEntries(lineas.flatMap((l) => Object.keys(consumo(l))).map((x) => [x, modelo.stock[x]]));
        const r = await intentoDeVenta(lineas, metodo, caja);
        const desc = lineas.map((l) => `${l.qty} ${l.k}`).join(', ');
        if (bloquear) modelo.bloqueos.esperados++;
        if (!r?.success) {
          modelo.bloqueos.wybix++;
          if (!bloquear) anotar(dia, 'Wybix bloqueó una venta que la regla deja pasar', `${r?.error} · ${desc} · existencias ${JSON.stringify(antes)} · negocio ${modelo.negocio}`);
          else delDia.bloqueadas++;
          return null;
        }
        if (bloquear) anotar(dia, 'Wybix vendió algo que la regla debía bloquear', `${desc} · existencias ${JSON.stringify(antes)} · negocio ${modelo.negocio}`);
        const v = registrar(lineas, metodo, r);
        for (const [x, q] of Object.entries(modelo.stock)) if (q < 0 && antes[x] !== undefined && antes[x] >= 0)
          (modelo.negativos[x] ||= []).push(dia);
        return v;
      };
      for (let t = 0; t < nTickets; t++) {
        const lineas = armarLineas();
        if (!lineas.length) continue;
        await cobrar(lineas, elegir([['EFECTIVO', 60], ['TARJETA', 40]]));
      }
      compararStock(dia, 'después de vender');

      // ------------------- devolución de algo vendido en negativo (una)
      if (!devolucionHecha && modelo.stock.refresco < 0) {
        const v = ventasDelDia.slice().reverse().find((x) => x.metodo === 'EFECTIVO' && x.lineas.some((l) => l.k === 'refresco'));
        if (v) {
          const precio = PRODUCTOS.refresco.precio;
          const r = await api('refundSale', { sale_id: v.saleId, user_id: yo, payment_method: 'EFECTIVO', motivo: 'Producto en mal estado',
            note: 'Refresco vendido sin existencia', items: [{ product_id: PRODUCTOS.refresco.id, productId: PRODUCTOS.refresco.id, qty: 1, quantity: 1, unit_price: precio, unitPrice: precio }] });
          if (!r?.success) anotar(dia, 'No se pudo devolver un refresco vendido en negativo', r?.error);
          else {
            devolucionHecha = true;
            efectivo -= precio; modelo.devuelto += precio;
            modelo.stock.refresco = c4(modelo.stock.refresco + 1); modelo.costoVentas -= modelo.costo.refresco;
            nota(`[${dia}] se devolvió un refresco de la venta ${v.saleId} con la existencia en negativo`);
            compararStock(dia, 'después de la devolución');
          }
        }
      }

      // -------------------- dos cajas cobran la última pieza a la vez
      if (i === Math.min(15, DIAS - 1)) {
        let turno2 = null;
        if (caja2) {
          const r = await api('openShift', { user_id: yo, opening_cash: 0, register_id: caja2 });
          turno2 = r?.success ? sql(`SELECT TOP 1 id FROM dbo.cash_closures WHERE closed_at IS NULL AND register_id = ${caja2} ORDER BY id DESC;`)[0]?.id : null;
          if (!turno2) nota(`[${dia}] la Caja 2 no abrió turno en este equipo (${r?.error}); las dos ventas van por la misma caja`);
        }
        const otraCaja = turno2 ? caja2 : caja;
        for (const [k, ronda] of [['refresco', 1], ['leche', 1], ['refresco', 2], ['leche', 2], ['refresco', 3], ['leche', 3]]) {
          /* El encargado cuenta y deja UNA pieza. */
          const sistema = stockWybix()[PRODUCTOS[k].id];
          const c = await api('inventoryApplyCount', { items: [{ product_id: PRODUCTOS[k].id, fisico: 1 }] });
          if (!c?.success) { anotar(dia, `No se pudo contar ${PRODUCTOS[k].nombre} para la prueba de dos cajas`, c?.error); continue; }
          modelo.ajustes += (1 - sistema) * modelo.costo[k]; modelo.stock[k] = 1;
          const linea = [{ k, qty: 1 }];
          const [a, b] = await Promise.all([intentoDeVenta(linea, 'TARJETA', caja), intentoDeVenta(linea, 'TARJETA', otraCaja)]);
          const ganaron = [a, b].filter((x) => x?.success);
          const quedo = stockWybix()[PRODUCTOS[k].id];
          const esperado = regla(k) ? 2 : 1;
          concurrencia.push({ producto: PRODUCTOS[k].nombre, ronda, cobradas: ganaron.length, existencia: quedo, errores: [a, b].filter((x) => !x?.success).map((x) => x?.error) });
          if (ganaron.length !== esperado)
            anotar(dia, `Dos cajas a la vez con la última pieza de ${PRODUCTOS[k].nombre}: pasaron ${ganaron.length}, debían ${esperado}`, JSON.stringify([a?.error, b?.error]));
          for (const g of ganaron) {
            registrar(linea, 'TARJETA', g);
            /* Las ventas de la otra caja no son de este turno. */
            if (g === b && otraCaja !== caja) { delDia.tickets--; delDia.total -= g.total ?? totalDe(linea); }
          }
          if (Math.abs(quedo - (1 - ganaron.length)) > 0.001)
            anotar(dia, `Tras las dos cajas, ${PRODUCTOS[k].nombre} quedó en ${quedo}`, `cobradas ${ganaron.length} → debía ${1 - ganaron.length}`);
          modelo.stock[k] = quedo;
        }
        if (turno2) {
          const r = await api('closeShift', { closure_id: turno2, cash_delivered: 0, register_id: caja2 });
          if (!r?.success) anotar(dia, 'No se pudo cerrar el turno de la Caja 2', r?.error);
          /* Abrir turno en la Caja 2 desde ESTE equipo le dio su arriendo: con dos
             arriendos, Retail y Touch eligen cajas distintas. Se suelta, como
             haría el administrador. */
          const l = await api('registerReleaseAdmin', { id: caja2 });
          if (!l?.success) nota(`[${dia}] no se pudo soltar la Caja 2 (${l?.error})`);
        }
        nota(`[${dia}] dos cajas a la vez: ${concurrencia.map((c) => `${c.producto} ${c.cobradas}→${c.existencia}`).join(' · ')}`);
      }

      // -------------------------- traspasos entre sucursales (una vez)
      const hayNegativo = DIRECTOS.some((k) => !PRODUCTOS[k].insumo && modelo.stock[k] < 0);
      if (!traspasoHecho && ((i >= Math.min(16, DIAS - 1) && hayNegativo) || i === DIAS - 1)) {
        traspasoHecho = true;
        const uuidDe = Object.fromEntries(sql(`SELECT id, LOWER(CONVERT(VARCHAR(36), uuid)) u FROM dbo.products;`).map((r) => [Number(r.id), r.u]));
        const sucursal = randomUUID();
        const mandar = (k, qty) => sqlIntento(`EXEC dbo.sp_branch_transfer_send @user_id = ${yo}, @to_location_uuid = '${sucursal}', @to_name = N'Sucursal Norte',
           @lines = N'${JSON.stringify([{ product_uuid: uuidDe[PRODUCTOS[k].id], qty }])}', @note = N'E2E', @machine_name = N'E2E';`);
        const recibir = (k, qty) => sqlIntento(`EXEC dbo.sp_branch_transfer_receive @transfer_uuid = '${randomUUID()}', @user_id = ${yo}, @from_location_uuid = '${sucursal}',
           @from_name = N'Sucursal Norte', @lines = N'${JSON.stringify([{ product_uuid: uuidDe[PRODUCTOS[k].id], nombre: PRODUCTOS[k].nombre, qty_sent: qty, qty: qty }])}',
           @note = N'E2E', @machine_name = N'E2E';`);
        const negativo = DIRECTOS.find((k) => !PRODUCTOS[k].insumo && modelo.stock[k] < 0);
        const positivo = DIRECTOS.find((k) => !PRODUCTOS[k].insumo && modelo.stock[k] >= 3);
        if (positivo) {
          const r = mandar(positivo, 2);
          traspasos.push({ que: `mandar 2 ${positivo} con ${modelo.stock[positivo]}`, ok: r.ok, error: r.error });
          if (!r.ok) anotar(dia, `No se pudo traspasar ${PRODUCTOS[positivo].nombre} con existencia`, r.error);
          else modelo.stock[positivo] = c4(modelo.stock[positivo] - 2);
        }
        if (negativo) {
          const antes = modelo.stock[negativo];
          const r = mandar(negativo, 1);
          traspasos.push({ que: `mandar 1 ${negativo} con ${antes}`, ok: r.ok, error: r.error });
          if (r.ok) { anotar(dia, `Se traspasó ${PRODUCTOS[negativo].nombre} con la existencia en negativo`, `${antes}`); modelo.stock[negativo] = c4(antes - 1); }
          const llega = Math.ceil(-modelo.stock[negativo]) + 2;
          const r2 = recibir(negativo, llega);
          traspasos.push({ que: `recibir ${llega} ${negativo} con ${modelo.stock[negativo]}`, ok: r2.ok, error: r2.error });
          if (!r2.ok) anotar(dia, `No se pudo recibir ${PRODUCTOS[negativo].nombre} estando en negativo`, r2.error);
          else modelo.stock[negativo] = c4(modelo.stock[negativo] + llega);
        } else anotar(dia, 'En todo el periodo no hubo producto en negativo para probar el traspaso');
        compararStock(dia, 'después de los traspasos');
      }

      // ------------------------- conteo de lo negativo (cada domingo)
      if (dow === 6 && modelo.stock.queso < 0) {
        const sistema = stockWybix()[PRODUCTOS.queso.id];
        const r = await api('inventoryApplyCount', { items: [{ product_id: PRODUCTOS.queso.id, fisico: 0 }] });
        if (!r?.success) anotar(dia, 'No se pudo contar el queso estando en negativo', r?.error);
        else {
          modelo.ajustes += (0 - sistema) * modelo.costo.queso; modelo.stock.queso = 0;
          nota(`[${dia}] conteo: el queso estaba en ${sistema} g y se cuenta 0`);
        }
      }

      // ----------------- alertas, reorden, pedido y valor (dos veces)
      if (i === Math.min(12, DIAS - 1) || i === DIAS - 1) {
        compararStock(dia, 'antes de revisar alertas');
        const neg = DIRECTOS.filter((k) => modelo.stock[k] < 0);
        const agotados = new Set(filas(await api('alertsOutOfStock')).map((x) => Number(x.id)));
        const pocos = new Set(filas(await api('alertsLowStock', { min: 3 })).map((x) => Number(x.id)));
        for (const k of DIRECTOS) {
          const s = modelo.stock[k], id = PRODUCTOS[k].id;
          if (s <= 0 && !agotados.has(id)) anotar(dia, `${PRODUCTOS[k].nombre} con existencia ${s} no sale en «Agotados»`);
          if (s > 0 && agotados.has(id)) anotar(dia, `${PRODUCTOS[k].nombre} con existencia ${s} sale en «Agotados»`);
          if (s < 0 && pocos.has(id)) anotar(dia, `${PRODUCTOS[k].nombre} en negativo sale en «Poca existencia» en vez de «Agotados»`);
        }
        const reorden = filas(await api('alertsReorder', { dias_ventana: 30, dias_alerta: 7, dias_objetivo: 14 }));
        const pedido = filas(await api('comprasPedidoSugerido', { dias_alerta: 7, dias_objetivo: 7 }));
        for (const k of neg.filter((x) => !PRODUCTOS[x].insumo)) {
          const r = reorden.find((x) => Number(x.id ?? x.product_id) === PRODUCTOS[k].id);
          if (!r) anotar(dia, `${PRODUCTOS[k].nombre} en negativo no aparece en el reorden`);
          else if (Number(r.stock) > 0) anotar(dia, `El reorden muestra ${PRODUCTOS[k].nombre} con existencia positiva`, `${r.stock} ≠ ${modelo.stock[k]}`);
          const p = pedido.find((x) => Number(x.product_id) === PRODUCTOS[k].id);
          if (!p) anotar(dia, `${PRODUCTOS[k].nombre} en negativo no aparece en el pedido sugerido`);
          else if (Number(p.pedir) < -modelo.stock[k] - 1e-6) anotar(dia, `El pedido sugerido de ${PRODUCTOS[k].nombre} no alcanza a tapar el negativo`, `pedir ${p.pedir} · existencia ${modelo.stock[k]}`);
          else if (Number(p.dias_restantes) !== 0) anotar(dia, `El pedido sugerido da días de sobra a ${PRODUCTOS[k].nombre} en negativo`, `${p.dias_restantes}`);
        }
        /* Valor del inventario: lo negativo no resta. */
        const costoActual = Object.fromEntries(sql(`SELECT id, ISNULL(cost, 0) c FROM dbo.products;`).map((r) => [Number(r.id), Number(r.c)]));
        const valorEsperado = c2(DIRECTOS.filter((k) => modelo.stock[k] > 0).reduce((s, k) => s + modelo.stock[k] * costoActual[PRODUCTOS[k].id], 0));
        const resp = await api('asistenteEnviar', { texto: '¿cuánto vale mi inventario?' });
        const mensajes = Array.isArray(resp) ? resp : (resp?.data ?? []);
        const texto = mensajes.map((m) => m?.texto ?? m?.text ?? '').join(' ');
        const m = texto.match(/vale\s+\$?\s*([\d,]+(?:\.\d+)?)/i);
        const valor = m ? Number(m[1].replace(/,/g, '')) : NaN;
        if (!Number.isFinite(valor)) anotar(dia, 'El asistente no dijo cuánto vale el inventario', texto.slice(0, 200));
        else if (Math.abs(valor - valorEsperado) > 1) anotar(dia, 'El valor del inventario no es el esperado', `Wybix ${$(valor)} · esperado ${$(valorEsperado)} (sin restar negativos)`);
        revisiones.push({ dia, negativos: Object.fromEntries(neg.map((k) => [k, modelo.stock[k]])), agotados: agotados.size, valor, valorEsperado,
          pedido: pedido.filter((x) => neg.some((k) => PRODUCTOS[k].id === Number(x.product_id))).map((x) => ({ producto: x.product_name, existencia: Number(x.stock), pedir: Number(x.pedir) })) });
      }

      // --------------------------------------------------- el corte
      const descuadre = i === Math.min(9, DIAS - 1) ? -20 : 0;
      const esperado = c2(efectivo);
      const r = await api('closeShift', { closure_id: turno.id, cash_delivered: c2(esperado + descuadre), register_id: caja });
      if (!r?.success) anotar(dia, 'El corte no se pudo cerrar', r?.error);
      const fila = sql(`SELECT cash_expected, difference FROM dbo.cash_closures WHERE id = ${turno.id};`)[0];
      const vendido = sql(`SELECT COUNT(*) n, ISNULL(SUM(total), 0) total FROM dbo.sales WHERE closure_id = ${turno.id};`)[0];
      if (Math.abs(Number(fila.cash_expected) - esperado) > 0.01)
        anotar(dia, 'El corte espera otro efectivo', `Wybix ${$(fila.cash_expected)} · contador ${$(esperado)}`);
      if (Math.abs(Number(fila.difference) - descuadre) > 0.01)
        anotar(dia, 'La diferencia del corte no es la que se contó', `${$(fila.difference)} ≠ ${$(descuadre)}`);
      if (Number(vendido.n) !== delDia.tickets || Math.abs(Number(vendido.total) - delDia.total) > 0.01)
        anotar(dia, 'Las ventas del turno no son las del día', `${vendido.n} tickets ${$(vendido.total)} ≠ ${delDia.tickets} ${$(delDia.total)}`);
      cortes.push({ dia, negocio: modelo.negocio, tickets: delDia.tickets, bloqueadas: delDia.bloqueadas, ventas: c2(delDia.total),
        esperado, wybix: Number(fila.cash_expected),
        existencias: Object.fromEntries(DIRECTOS.map((k) => [k, modelo.stock[k]])) });

      mover(DIAS - i);
      console.log(`   ${dia}  ${modelo.negocio ? 'SIGUE' : 'PARA '}  ${String(delDia.tickets).padStart(3)} tickets  ${String(delDia.bloqueadas).padStart(2)} bloq  ${$(delDia.total).padStart(10)}  ref ${String(modelo.stock.refresco).padStart(4)} que ${String(modelo.stock.queso).padStart(6)} pan ${String(modelo.stock.pan).padStart(4)} bol ${String(modelo.stock.bolillo).padStart(4)}  (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    }

    // ================================================ AUDITORÍA FINAL
    console.log('\n== Auditoría del mes');
    if (modelo.bloqueos.esperados === 0) anotar('mes', 'En todo el mes no hubo una sola venta que debiera bloquearse: la prueba no probó el bloqueo');
    if (!Object.keys(modelo.negativos).length) anotar('mes', 'Ningún producto llegó a negativo: la prueba no probó la venta sin existencias');

    // 1. Existencias y kárdex
    const stockFinal = stockWybix();
    const kardex = Object.fromEntries(sql(`SELECT product_id, SUM(CASE WHEN typee = 'entrada' THEN quantity WHEN typee = 'salida' THEN -quantity ELSE quantity END) neto FROM dbo.inventory_movements GROUP BY product_id;`)
      .map((r) => [Number(r.product_id), Number(r.neto)]));
    const inventario = [];
    for (const k of DIRECTOS) {
      const p = PRODUCTOS[k], w = stockFinal[p.id], kx = kardex[p.id];
      inventario.push({ producto: p.nombre, esperado: modelo.stock[k], wybix: w, kardex: kx });
      if (Math.abs(w - modelo.stock[k]) > 0.005) anotar('mes', `La existencia final de ${p.nombre} no es la esperada`, `Wybix ${w} · esperado ${modelo.stock[k]}`);
      if (kx != null && Math.abs(kx - w) > 0.005) anotar('mes', `El kárdex de ${p.nombre} no suma su existencia`, `movimientos ${kx} ≠ existencia ${w}`);
    }

    // 2. Estado de resultados
    const er = exigir(await api('estadoResultados', { desde: primerDia, hasta: ultimoDia }), 'estado de resultados');
    const R = er.data?.actual ?? null;
    const neto = modelo.cobrado - modelo.devuelto;
    const ivaEsperado = neto - neto / 1.16;
    const esperadoER = {
      tickets: modelo.tickets, ventas_cobradas: modelo.cobrado, devoluciones_cobradas: modelo.devuelto,
      iva_trasladado: ivaEsperado, ventas_netas: neto - ivaEsperado, costo_ventas: modelo.costoVentas,
      ajustes_inventario: -modelo.ajustes,
    };
    esperadoER.utilidad_operacion = esperadoER.ventas_netas - esperadoER.costo_ventas - esperadoER.ajustes_inventario;
    const tolerancia = { tickets: 0, iva_trasladado: 0.01 * modelo.tickets, ventas_netas: 0.01 * modelo.tickets, costo_ventas: 1, utilidad_operacion: 0.01 * modelo.tickets + 1, ajustes_inventario: 1 };
    const er_ = {};
    if (!R) anotar('mes', 'El estado de resultados no regresó el periodo', JSON.stringify(er).slice(0, 300));
    else for (const [campo, esp] of Object.entries(esperadoER)) {
      const w = Number(R[campo]);
      er_[campo] = { wybix: w, esperado: c2(esp) };
      if (!Number.isFinite(w) || Math.abs(w - esp) > (tolerancia[campo] ?? 0.01))
        anotar('mes', `Estado de resultados: «${campo}» no cuadra`, `Wybix ${w} · esperado ${c2(esp)}`);
    }

    // 3. Lo vendido por producto
    const porProducto = er.data?.productos ?? [];
    for (const k of VENDIBLES) {
      const f = porProducto.find((x) => Number(x.id) === PRODUCTOS[k].id);
      const devueltos = k === 'refresco' && devolucionHecha ? 1 : 0;
      const w = Number(f?.cantidad ?? 0);
      if (Math.abs(w - (modelo.vendidos[k] - devueltos)) > 0.001 && Math.abs(w - modelo.vendidos[k]) > 0.001)
        anotar('mes', `Se vendieron ${c2(modelo.vendidos[k])} «${PRODUCTOS[k].nombre}» y el reporte dice ${w}`);
    }

    // 4. Nada abierto, ninguna venta de más
    const abierto = sql(`SELECT COUNT(*) n FROM dbo.cash_closures WHERE closed_at IS NULL;`)[0];
    if (Number(abierto.n)) anotar('mes', `Quedaron ${abierto.n} turno(s) abiertos`);
    const nVentas = Number(sql(`SELECT COUNT(*) n FROM dbo.sales;`)[0].n);
    if (nVentas !== modelo.tickets) anotar('mes', 'Hay ventas de más o de menos en la base', `${nVentas} ≠ ${modelo.tickets}`);

    // ================================================ LAS PANTALLAS
    console.log('\n== Las pantallas');
    /* Hoy, con fecha real. El negocio queda en «Dejar de vender» (se apagó el
       día 20); el Agua sigue por su ficha, las Galletas por el negocio. */
    const pantallas = [];
    const ok = (c, t) => { pantallas.push(`${c ? 'ok   ' : 'FALLA'} ${t}`); if (!c) anotar('pantallas', t); };
    {
      for (const [pn, nombre, regla_] of [['UI-AGUA', 'Agua natural 600 ml', 'SI'], ['UI-GALLETA', 'Galletas de avena', 'NEGOCIO']]) {
        const r = await api('agregarProducto', marca, cat('Tienda'), pn, nombre, pn === 'UI-AGUA' ? 18 : 25, 0, null, null, '02', 0.16, null,
          { inventory_mode: 'DIRECT', sellable: 1, base_uom: 'pza', sell_without_stock: regla_ });
        if (r && r.success === false) throw new Error(`alta de ${nombre}: ${r.error}`);
      }
      const agua = Number(sql(`SELECT id FROM dbo.products WHERE part_number = N'UI-AGUA';`)[0].id);
      if (modelo.negocio) await api('venderSinExistencias', { enabled: false });

      // ---- Venta Retail: agregar dos Agua sin existencias avisa y deja cobrar
      await ir('/dashboard/venta'); await espera(2500);
      /* El turno de hoy lo abre la cajera en la pantalla. */
      const abrirTurno = ventana.getByRole('button', { name: /^Abrir turno$/ });
      if (await abrirTurno.isVisible({ timeout: 3000 }).catch(() => false)) { await abrirTurno.click(); await espera(1500); }
      await ventana.getByRole('button', { name: 'Entendido' }).click({ timeout: 3000 }).catch(() => {});
      ok(Number(sql('SELECT COUNT(*) n FROM dbo.cash_closures WHERE closed_at IS NULL')[0].n) === 1, 'Venta: la cajera abre el turno de hoy en la pantalla');
      await ventana.locator('[data-guide=venta-agregar]').click().catch(() => {}); await espera(1000);
      await ventana.locator('[data-guide=venta-producto]', { hasText: 'Agua natural' }).first().click().catch(() => {}); await espera(500);
      const toast = await ventana.locator('.swal2-toast').innerText({ timeout: 4000 }).catch(() => '');
      await foto('1-venta-aviso');
      ok(/negativo/i.test(toast), `Venta: aviso al agregar Agua sin existencias («${toast.replace(/\s+/g, ' ').trim()}»)`);
      await ventana.locator('[data-guide=venta-agregar]').click().catch(() => {}); await espera(1000);
      const galleta = ventana.locator('[data-guide=venta-producto]', { hasText: 'Galletas' }).first();
      const galletaVisible = await galleta.isVisible().catch(() => false);
      if (galletaVisible) {
        const habil = await galleta.isEnabled().catch(() => true);
        const clase = (await galleta.getAttribute('class').catch(() => '')) || '';
        await galleta.click({ timeout: 1500 }).catch(() => {}); await espera(500);
        await ventana.locator('.swal2-popup:not(.swal2-toast)').waitFor({ timeout: 5000 }).catch(() => {});
        const t2 = await ventana.locator('.swal2-popup:not(.swal2-toast)').last().innerText().catch(() => '');
        await foto('2-venta-galletas');
        await ventana.getByRole('button', { name: 'Entendido' }).click({ timeout: 3000 }).catch(() => {}); await espera(500);
        ok(!habil || /agotad|sin exist|no hay suficiente/i.test(t2 + clase), `Venta: Galletas (negocio en «Dejar de vender», 0) no se agrega como si hubiera («${t2.replace(/\s+/g, ' ').trim()}»)`);
      }
      await ventana.getByRole('button', { name: /^Cerrar$/ }).last().click({ timeout: 2000 }).catch(() => {}); await espera(600);
      const enCarrito = await ventana.locator('tr, .venta-linea', { hasText: 'Galletas de avena' }).count().catch(() => 0);
      ok(enCarrito === 0, `Venta: Galletas sin existencias no entra al carrito (${enCarrito})`);
      ok(await ventana.locator('tr', { hasText: 'Agua natural' }).count() > 0, 'Venta: el Agua sí quedó en el carrito');

      // ---- Touch: tarjeta «Sin existencias», aviso y cobro que deja −1
      await api('setDeviceConfig', { deviceProfile: 'TOUCH_POS' });
      await ventana.click('.wx-yo__btn').catch(() => {});
      await ventana.click('.wx-yo__fila:has-text("Cerrar sesión")').catch(() => {});
      if (!(await ventana.locator('#username').isVisible({ timeout: 5000 }).catch(() => false))) {
        await foto('2b-cerrar-sesion');
        await ventana.locator('.swal2-confirm, .wx-dialogo button.primario, button:has-text("Cerrar sesión")').last().click({ timeout: 3000 }).catch(() => {});
      }
      await sesion.entrar();
      await ventana.waitForSelector('app-touch-pos .tp-card', { timeout: 60000 }).catch(() => {});
      await espera(1500);
      const hojaTurno = ventana.getByRole('button', { name: /^Abrir turno$/ }).last();
      if (await hojaTurno.isVisible({ timeout: 2000 }).catch(() => false)) {
        const turnos = sql('SELECT id, register_id, closed_at FROM dbo.cash_closures WHERE closed_at IS NULL');
        const regs = sql('SELECT id, name FROM dbo.registers');
        const asig = await api('registersAssignments', true).catch((e) => ({ error: e.message }));
        anotar('pantallas', `Touch pide abrir turno con uno abierto: turnos ${JSON.stringify(turnos)} · cajas ${JSON.stringify(regs)} · asignaciones ${JSON.stringify(asig).slice(0, 300)}`);
        await foto('3a-touch-pide-turno');
        await ventana.getByRole('button', { name: /^Abrir turno$/ }).last().click().catch(() => {}); await espera(1500);
      }
      const tarjeta = (n) => ventana.locator('[data-guide=touch-producto]', { hasText: n }).first();
      await foto('3-touch-catalogo');
      ok(await tarjeta('Agua natural').isEnabled().catch(() => false), 'Touch: Agua («seguir vendiendo», 0) se puede tocar');
      ok(/sin existencias/i.test(await tarjeta('Agua natural').innerText().catch(() => '')), 'Touch: la tarjeta del Agua dice «Sin existencias»');
      ok(!(await tarjeta('Galletas').isEnabled().catch(() => true)), 'Touch: Galletas (lo del negocio, apagado, 0) sigue Agotado');
      const stockAntes = stockWybix()[agua];
      await tarjeta('Agua natural').click().catch(() => {}); await espera(300);
      const aviso = await ventana.locator('.tp-aviso').innerText().catch(() => '');
      await foto('4-touch-aviso');
      ok(/negativo/i.test(aviso), `Touch: aviso al agregar («${aviso.trim()}»)`);
      await espera(3500);
      await ventana.click('.tp-cart__foot .tp-primaria').catch(() => {}); await espera(1000);
      await ventana.locator('.tp-metodo', { hasText: 'Tarjeta' }).click().catch(() => {}); await espera(300);
      await ventana.click('.tp-cobro__confirmar').catch(() => {}); await espera(2500);
      for (let n = 0; n < 3; n++) await ventana.locator('app-premios-venta').getByRole('button', { name: 'Continuar' }).first().click({ timeout: 1500 }).catch(() => {});
      await foto('5-touch-cobrado');
      await ventana.locator('.tp-overlay--exito').getByRole('button', { name: 'Listo' }).first().click({ timeout: 3000 }).catch(() => {});
      const stockDespues = stockWybix()[agua];
      /* La cuenta pasa de Retail a Touch: el Agua que ya estaba se cobra junto. */
      const cobradas = Number(sql(`SELECT ISNULL(SUM(d.quantity), 0) q FROM dbo.sale_detail d WHERE d.product_id = ${agua} AND d.sale_id = (SELECT MAX(id) FROM dbo.sales);`)[0].q);
      ok(cobradas >= 1 && Math.abs(stockDespues - (stockAntes - cobradas)) < 0.001, `Touch: se cobraron ${cobradas} Agua y la existencia pasó de ${stockAntes} a ${stockDespues}`);

      // ---- Configuración > Datos del negocio
      await ventana.locator('[aria-label="Salir del punto de venta"]').click().catch(() => {});
      await api('setDeviceConfig', { deviceProfile: 'RETAIL_POS' }).catch(() => {});
      await ir('/dashboard/configuracion'); await espera(1500);
      await ventana.locator('text=Datos del negocio').first().click().catch(() => {}); await espera(1500);
      const sec = ventana.locator('[data-guide=negocio-sin-existencias]');
      await sec.scrollIntoViewIfNeeded().catch(() => {});
      await foto('6-config-negocio');
      ok(await sec.isVisible().catch(() => false), 'Configuración: aparece «Cuando se acaba un producto»');
      await sec.locator('label.wx-choice', { hasText: 'Seguir vendiendo' }).click().catch(() => {});
      await ventana.getByRole('button', { name: /Guardar cambios/ }).click().catch(() => {}); await espera(1800);
      ok(sql('SELECT TOP 1 sell_without_stock v FROM dbo.business_config ORDER BY id')[0].v === true, 'Configuración: guardar prende el ajuste del negocio');

      // ---- Inventario: la ficha
      await ir('/dashboard/inventario'); await espera(2500);
      await ventana.locator('tr', { hasText: 'Galletas de avena' }).first().locator('button[title*="ditar"], .btn-edit, [aria-label*="ditar"]').first().click().catch(() => {});
      await espera(1500);
      const campo = ventana.locator('[data-guide=producto-sin-existencias]');
      ok(await campo.isVisible().catch(() => false), 'Inventario: la ficha muestra «Cuando se acaba»');
      await campo.scrollIntoViewIfNeeded().catch(() => {});
      await campo.locator('wx-select').getByRole('combobox').click().catch(() => {}); await espera(400);
      await foto('7-inventario-opciones');
      await ventana.getByRole('option', { name: /^Dejar de vender/ }).first().click().catch(() => {}); await espera(300);
      await ventana.getByRole('button', { name: /^Guardar|Actualizar/ }).last().click().catch(() => {}); await espera(2000);
      ok(sql("SELECT sell_without_stock v FROM dbo.products WHERE part_number = N'UI-GALLETA'")[0].v === false, 'Inventario: guardar «Dejar de vender» guarda 0');
      console.log(pantallas.map((x) => '   ' + x).join('\n'));
    }

    const reporte = { dias: DIAS, desde: primerDia, hasta: ultimoDia, tickets: modelo.tickets, cobrado: c2(modelo.cobrado),
      bloqueos: modelo.bloqueos, negativos: modelo.negativos, concurrencia, traspasos, revisiones,
      estadoResultados: er_, inventario, cortes, pantallas, notas, hallazgos };
    fs.writeFileSync(path.join(SALIDA, 'reporte.json'), JSON.stringify(reporte, null, 2));
    console.log(`\n   ${modelo.tickets} tickets · ${$(modelo.cobrado)} · ${modelo.bloqueos.wybix} bloqueadas (esperadas ${modelo.bloqueos.esperados}) · ${hallazgos.length} hallazgo(s)`);
    console.log(`   Reporte: ${path.join(SALIDA, 'reporte.json')}`);
    expect(hallazgos, JSON.stringify(hallazgos, null, 2)).toEqual([]);
  } finally {
    await sesion.cerrar();
    if (!process.env.SINEXIST_CONSERVAR) { try { temporal.eliminar(DB); } catch { /* noop */ } }
  }
});
