/**
 * CON UN SOLO MONITOR, LA PANTALLA DE CLIENTE NO TAPA LA CAJA.
 *
 *     npx playwright test e2e/pantalla-cliente-un-monitor.spec.js
 *
 * La pantalla de cliente se abre a pantalla completa y sin marco. En el
 * monitor principal tapa el POS: pasó al arrancar un equipo con la pantalla
 * habilitada y sin segundo monitor (el video del negocio encima de todo,
 * antes de la licencia y el acceso).
 *
 * Las demás e2e abren la ventana real en el único monitor del equipo de
 * pruebas; aquí se apaga ese permiso (WYBIX_E2E_PANTALLA_PRINCIPAL=0) para
 * ver lo que vería una caja de verdad:
 *   1. abrirla a mano responde que falta el segundo monitor y no abre nada;
 *   2. la vista previa (ventana corriente) sí se abre;
 *   3. con la pantalla habilitada en la config, al volver a arrancar no se
 *      abre sola.
 * Solo vale en un equipo con un monitor: con dos, se salta.
 */
const fs = require('node:fs');
const { test, expect, _electron: electron } = require('@playwright/test');
const { nuevoPerfil, opcionesDeArranque } = require('./perfil');
const { CUENTAS } = require('./fixtures');

const DB = 'Wybix_E2E_PantallaUnMonitor';

test('Con un solo monitor la pantalla de cliente no se abre sobre la caja', async () => {
  test.setTimeout(10 * 60 * 1000);
  const bases = await import('./preparar-bases.mjs');
  const temporal = await import('../scripts/db/lib/temporal.mjs');
  bases.prepararBase(DB, { perfil: 'RETAIL' });
  const perfil = await nuevoPerfil(DB);
  const opciones = () => {
    const o = opcionesDeArranque(perfil);
    return { ...o, env: { ...o.env, WYBIX_E2E_PANTALLA_PRINCIPAL: '0' } };
  };
  const hayPantalla = (app) => app.windows().some((w) => !w.isClosed() && w.url().includes('customer.html') && !w.url().includes('preview'));

  let app = null;
  try {
    app = await electron.launch(opciones());
    const monitores = await app.evaluate(({ screen }) => screen.getAllDisplays().length);
    test.skip(monitores > 1, 'este equipo tiene segundo monitor');

    const ventana = await app.firstWindow({ timeout: 120000 });
    await ventana.waitForFunction(() => !!window.electronAPI, null, { timeout: 60000 });
    await ventana.waitForSelector('#username', { timeout: 60000 });
    await ventana.fill('#username', CUENTAS.admin.usuario);
    await ventana.fill('#password', CUENTAS.admin.password);
    await ventana.click('#btnLogin');
    await expect.poll(async () => {
      try { return (await ventana.evaluate(() => window.electronAPI.sesion()))?.data?.usuario ?? null; } catch { return null; }
    }, { timeout: 30000 }).toBe(CUENTAS.admin.usuario);

    // 1. a mano: no se abre, y lo dice
    const r = await ventana.evaluate(() => window.electronAPI.customerDisplayOpen(null));
    expect(r?.ok, JSON.stringify(r)).toBe(false);
    expect(r?.error).toMatch(/Solo hay un monitor/);
    await new Promise((x) => setTimeout(x, 1500));
    expect(hayPantalla(app), 'no hay ventana de pantalla de cliente').toBe(false);

    // 2. la vista previa sí
    const v = await ventana.evaluate(() => window.electronAPI.customerPreviewOpen());
    expect(v?.ok ?? true, JSON.stringify(v)).toBeTruthy();
    await ventana.evaluate(() => window.electronAPI.customerPreviewClose());

    // 3. habilitada en la config: al arrancar no se abre sola
    const c = await ventana.evaluate(() => window.electronAPI.setDeviceConfig({ customerDisplay: { enabled: true, displayId: null } }));
    expect(c?.success ?? c?.ok ?? true, JSON.stringify(c)).toBeTruthy();
    await app.close();
    app = await electron.launch(opciones());
    const otra = await app.firstWindow({ timeout: 120000 });
    await otra.waitForSelector('#username', { timeout: 60000 });
    await new Promise((x) => setTimeout(x, 4000));
    expect(hayPantalla(app), 'al arrancar no se abrió sobre la caja').toBe(false);
  } finally {
    if (app) await app.close().catch(() => {});
    try { fs.rmSync(perfil, { recursive: true, force: true }); } catch { /* noop */ }
    temporal.eliminar(DB);
  }
});
