/**
 * 0099 · Vender sin existencias.
 *
 *     node scripts/db/pruebas/vender-sin-existencias.mjs [--conservar]
 *
 * Un ajuste del negocio (business_config.sell_without_stock) y la excepcion de
 * cada producto (products.sell_without_stock: NULL = lo del negocio). Decide el
 * producto VENDIDO: en una receta, el Latte, no la leche.
 *
 * Comprueba contra SQL de verdad, por los mismos procedimientos que la caja:
 *   - apagado, una venta que pide mas de lo que hay se rechaza como siempre;
 *   - con la casilla del producto se cobra y el stock queda en negativo, con
 *     su movimiento de salida completo;
 *   - encendido para el negocio, un producto en «bloquear» sigue bloqueando;
 *   - en una receta manda el platillo, y si otra linea que comparte el
 *     ingrediente no puede venderse sin existencias, la venta se detiene;
 *   - la edicion de una venta, la disponibilidad y el catalogo dicen lo mismo;
 *   - un producto sin inventario no guarda excepcion.
 *
 * Corre sobre una restauracion del baseline, no sobre ninguna base de trabajo.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { restaurar, eliminar } from '../lib/temporal.mjs';
import { consultarTemporal } from '../lib/temporal-consulta.mjs';
import { limpiar } from './lib.mjs';

const BAK = join('installer', 'template.bak');
const DIR_MIG = join('electron', 'migrations');
const DB = 'Wybix_TmpVenderSinExist';
const CONSERVAR = process.argv.includes('--conservar');

let fallos = 0, pasos = 0;
const check = (cond, titulo, detalle = '') => {
  pasos++;
  if (cond) console.log(`   ok     ${titulo}${detalle ? '  · ' + detalle : ''}`);
  else { fallos++; console.log(`   FALLA  ${titulo}${detalle ? '  · ' + detalle : ''}`); }
};
const seccion = (t) => console.log(`\n-- ${t}`);
const q = (sql) => {
  const r = consultarTemporal(DB, sql);
  if (!r.ok) throw new Error(limpiar(r.error));
  return r.sets.length ? r.sets[0] : [];
};
const uno = (sql) => q(sql)[0] ?? null;
const escalar = (sql) => { const f = uno(sql); return f ? f[Object.keys(f)[0]] : null; };
const falla = (sql, frag) => {
  const r = consultarTemporal(DB, sql);
  if (r.ok) return { ok: false, error: null };
  const msg = limpiar(r.error);
  return { ok: frag ? msg.includes(frag) : true, error: msg };
};
const conjuntoCon = (sql, columna) => {
  const r = consultarTemporal(DB, sql);
  if (!r.ok) throw new Error(limpiar(r.error));
  return r.sets.find(x => x.length && Object.prototype.hasOwnProperty.call(x[0], columna)) ?? [];
};
const stock = (id) => Number(escalar(`SELECT stock FROM dbo.products WHERE id = ${id};`));

try {
  console.log(`\nVENDER SIN EXISTENCIAS   (${DB})`);
  if (!existsSync(BAK)) {
    console.log(`   ----   falta ${BAK}: es un artefacto derivado (npm run db:baseline).`);
    process.exit(0);
  }
  restaurar(DB, BAK);
  const aplicadas = new Set(q('SELECT filename FROM dbo.schema_migrations;').map(r => r.filename));
  for (const f of readdirSync(DIR_MIG, { withFileTypes: true })
      .filter(d => d.isFile() && d.name.toLowerCase().endsWith('.sql'))
      .map(d => d.name).sort((a, b) => a.localeCompare(b, 'en'))
      .filter(f => !aplicadas.has(f))) {
    // La misma regla de lotes que electron/migrationsRunner.js.
    for (const lote of readFileSync(join(DIR_MIG, f), 'utf8').replace(/\r\n/g, '\n').split(/\n\s*GO\s*\n/gi)) {
      if (lote.trim()) q(lote);
    }
    q(`INSERT INTO dbo.schema_migrations (filename) VALUES (N'${f}');`);
  }

  q(`
    INSERT INTO dbo.users (usuario, password_hash, rol, active, creation_date)
    VALUES (N'qa', CONVERT(NVARCHAR(255), HASHBYTES('SHA2_256', N'secreta1'), 2), N'admin', 1, GETDATE());
    INSERT INTO dbo.CAT_brands (namee) VALUES (N'QA');
    INSERT INTO dbo.CAT_categories (namee) VALUES (N'Mostrador');
    IF NOT EXISTS (SELECT 1 FROM dbo.business_config)
      INSERT INTO dbo.business_config (business_name) VALUES (N'Negocio QA');`);
  const userId = Number(escalar(`SELECT TOP 1 id FROM dbo.users ORDER BY id;`));
  const brand = Number(escalar(`SELECT TOP 1 id FROM dbo.CAT_brands ORDER BY id DESC;`));
  const cat = Number(escalar(`SELECT id FROM dbo.CAT_categories WHERE namee = N'Mostrador';`));
  const alta = (o) => Number(escalar(`
    EXEC dbo.sp_add_product @brand=${brand}, @part_number=N'${o.pn}', @name=N'${o.name}',
      @price=${o.price ?? 10}, @stock=${o.stock ?? 0}, @category=${cat},
      @inventory_mode='${o.mode ?? 'DIRECT'}', @sellable=${o.sellable ?? 1},
      @base_uom='${o.uom ?? 'pza'}', @allow_decimal_qty=${o.dec ?? 0}, @cost=${o.cost ?? 1};`));
  const negocio = (v) => q(`EXEC dbo.sp_set_sell_without_stock @enabled=${v};`);
  const casilla = (id, v) => q(`EXEC dbo.sp_set_product_sell_without_stock @product_id=${id}, @valor=${v};`);
  const sqlVenta = (lineas) => `
    DECLARE @d1 dbo.SaleDetailType; DECLARE @d2 dbo.SaleDetailType2; DECLARE @mo dbo.SaleModifierType;
    INSERT INTO @d2 (line_no, product_id, quantity, unit_price) VALUES
      ${lineas.map(([id, n], i) => `(${i + 1}, ${id}, ${n}, 10)`).join(', ')};
    EXEC dbo.sp_register_sale @user_id=${userId}, @payment_method=N'EFECTIVO', @SaleDetails=@d1,
      @register_id=1, @SaleDetails2=@d2, @SaleModifiers=@mo;`;
  const vender = (lineas) => q(sqlVenta(lineas));
  q(`EXEC dbo.sp_open_shift @user_id=${userId}, @opening_cash=500, @register_id=1;`);

  seccion('1. Apagado: como siempre');
  const refresco = alta({ pn: 'R-REFRESCO', name: 'Refresco', stock: 2 });
  check(Number(escalar(`SELECT sell_without_stock FROM dbo.business_config;`)) === 0, 'el negocio nace sin vender sin existencias');
  check(escalar(`SELECT sell_without_stock FROM dbo.products WHERE id = ${refresco};`) === null, 'y el producto nace en NULL: lo que diga el negocio');
  const bloqueada = falla(sqlVenta([[refresco, 3]]), 'No hay stock suficiente');
  check(bloqueada.ok, 'pedir 3 con 2 en existencia se rechaza', bloqueada.error?.slice(0, 70));
  check(stock(refresco) === 2, 'y no se toca la existencia');

  seccion('2. La casilla del producto');
  casilla(refresco, 1);
  vender([[refresco, 3]]);
  check(stock(refresco) === -1, 'con «seguir vendiendo» se cobra y queda en -1', `stock = ${stock(refresco)}`);
  const mov = uno(`SELECT TOP 1 quantity, typee FROM dbo.inventory_movements WHERE product_id = ${refresco} ORDER BY id DESC;`);
  check(Number(mov?.quantity) === 3 && mov?.typee === 'salida', 'el movimiento de salida registra las 3 piezas completas');
  vender([[refresco, 1]]);
  check(stock(refresco) === -2, 'y se puede seguir vendiendo en negativo', `stock = ${stock(refresco)}`);

  seccion('3. Encendido para el negocio');
  negocio(1);
  const galleta = alta({ pn: 'R-GALLETA', name: 'Galleta', stock: 1 });
  vender([[galleta, 2]]);
  check(stock(galleta) === -1, 'un producto en NULL sigue al negocio: se vende', `stock = ${stock(galleta)}`);
  const chicle = alta({ pn: 'R-CHICLE', name: 'Chicle', stock: 1 });
  casilla(chicle, 0);
  const chicleNo = falla(sqlVenta([[chicle, 2]]), 'No hay stock suficiente');
  check(chicleNo.ok, 'uno en «bloquear» sigue bloqueando aunque el negocio venda', chicleNo.error?.slice(0, 70));
  const mixta = falla(sqlVenta([[galleta, 1], [chicle, 2]]), 'Chicle');
  check(mixta.ok && stock(galleta) === -1, 'y una venta que lo incluye se deshace entera');
  negocio(0);

  seccion('4. En una receta manda el platillo');
  const leche = alta({ pn: 'I-LECHE', name: 'Leche', uom: 'ml', stock: 300, dec: 1, sellable: 0, cost: 0.02 });
  const latte = alta({ pn: 'B-LATTE', name: 'Latte', mode: 'RECIPE', price: 55 });
  const capu = alta({ pn: 'B-CAPU', name: 'Capuchino', mode: 'RECIPE', price: 55 });
  for (const id of [latte, capu]) q(`
    DECLARE @l dbo.RecipeLineType;
    INSERT INTO @l (ingredient_product_id, input_qty, input_uom, waste_pct, sort_order) VALUES (${leche}, 250, 'ml', 0, 1);
    EXEC dbo.sp_save_recipe @product_id=${id}, @variant_option_id=NULL, @Lines=@l;`);
  const sinLeche = falla(sqlVenta([[latte, 2]]), 'Leche');
  check(sinLeche.ok, 'apagado: dos Latte con 300 ml de leche no se venden', sinLeche.error?.slice(0, 70));
  casilla(latte, 1);
  vender([[latte, 2]]);
  check(stock(leche) === -200, 'con la casilla del Latte se venden y la leche queda en -200', `leche = ${stock(leche)}`);
  const capuNo = falla(sqlVenta([[capu, 1]]), 'Leche');
  check(capuNo.ok, 'el Capuchino, que comparte la leche y sigue al negocio, no se vende');
  const juntos = falla(sqlVenta([[latte, 1], [capu, 1]]), 'Leche');
  check(juntos.ok && stock(leche) === -200, 'ni junto a un Latte: si una linea bloquea, la venta se deshace');

  seccion('5. Disponibilidad y catalogo dicen lo mismo');
  const disp = conjuntoCon(`DECLARE @m dbo.SaleModifierType; EXEC dbo.sp_check_availability @product_id=${latte}, @SaleModifiers=@m;`, 'disponible')[0];
  check(Number(disp?.disponible) <= 0 && disp?.vende_sin_existencias === true,
    'el Latte no alcanza, pero la disponibilidad dice que se vende igual', `disponible ${disp?.disponible}`);
  const dispCapu = conjuntoCon(`DECLARE @m dbo.SaleModifierType; EXEC dbo.sp_check_availability @product_id=${capu}, @SaleModifiers=@m;`, 'disponible')[0];
  check(dispCapu?.vende_sin_existencias === false, 'y del Capuchino dice que no');
  const menu = conjuntoCon(`EXEC dbo.sp_get_menu_catalog;`, 'product_name');
  const fl = menu.find(p => p.product_name === 'Latte'), fc = menu.find(p => p.product_name === 'Chicle');
  check(fl?.vende_sin_existencias === true && fl?.sell_without_stock === true, 'el catalogo de Touch trae la casilla y su efecto');
  check(fc?.vende_sin_existencias === false && fc?.sell_without_stock === false, 'el Chicle bloqueado viaja como bloqueado');
  const activos = q(`EXEC dbo.sp_get_active_products;`);
  const fg = activos.find(p => p.product_name === 'Galleta');
  check(fg && fg.sell_without_stock === null && fg.vende_sin_existencias === false, 'Inventario ve NULL en la Galleta: con el negocio apagado no se vende sin existencias');

  seccion('6. Editar una venta');
  const pan = alta({ pn: 'R-PAN', name: 'Pan', stock: 2 });
  vender([[pan, 1]]);
  const ventaPan = Number(escalar(`SELECT TOP 1 sale_id FROM dbo.sale_detail WHERE product_id = ${pan} ORDER BY id DESC;`));
  const editar = (n) => `
    DECLARE @d dbo.SaleDetailType; INSERT INTO @d (product_id, quantity, unit_price) VALUES (${pan}, ${n}, 10);
    EXEC dbo.sp_update_sale @sale_id=${ventaPan}, @user_id=${userId}, @SaleDetails=@d, @register_id=1;`;
  const edNo = falla(editar(4), 'stock suficiente');
  check(edNo.ok, 'subir a 4 piezas con 1 en existencia se rechaza', edNo.error?.slice(0, 70));
  casilla(pan, 1);
  q(editar(4));
  check(stock(pan) === -2, 'con la casilla se edita y queda en -2', `stock = ${stock(pan)}`);

  seccion('7. Sin inventario no guarda excepcion');
  const servicio = alta({ pn: 'S-ENVIO', name: 'Envio', mode: 'NONE' });
  casilla(servicio, 1);
  check(escalar(`SELECT sell_without_stock FROM dbo.products WHERE id = ${servicio};`) === null, 'un NONE se queda en NULL: siempre se vende');
  const sinNegocio = falla(`EXEC dbo.sp_set_sell_without_stock @enabled=NULL;`, 'vende sin existencias');
  check(sinNegocio.ok, 'el ajuste del negocio no acepta NULL');
} catch (e) {
  fallos++;
  console.log(`\n   FALLA  ${e.message}`);
} finally {
  if (!CONSERVAR) { try { eliminar(DB); } catch { /* noop */ } }
  else console.log(`\n(${DB} conservada)`);
}

console.log(fallos ? `\nRESULTADO: ${fallos} FALLO(S) de ${pasos}` : `\nRESULTADO: OK (${pasos} comprobaciones)`);
process.exit(fallos ? 1 : 0);
