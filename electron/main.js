const { app, BrowserWindow, ipcMain, shell, dialog, screen, nativeImage, webContents } = require('electron');
/* Antes de registrar cualquier canal: los que cambian productos avisan a
   Venta y Touch para que relean su catálogo (ver lib/aviso-catalogo.js). */
require('./lib/aviso-catalogo').vigilarCanales(ipcMain);
const path = require('path');
const fs = require('fs');
const { poolPromise, sql } = require('./db');
const { generateSaleA4Pdf } = require('./pdf/generateSaleA4Pdf');
const { generateSalesBatchA4Pdf } = require('./pdf/generateSalesBatchA4Pdf');
const { htmlToPdf } = require('./pdf/printToPdfElectron');
const { construirTicketHtml } = require('./lib/ticket');
const { liquidarDeudas } = require('./lib/liquidar-deudas');
const { construirHuella } = require('./lib/huella');
const { autoUpdater } = require('electron-updater');
const { listSerialPorts, startSerialScanner, stopSerialScanner } = require('./scanner');
const { runMigrations } = require('./migrationsRunner');
const ipcHospitality = require('./ipc/hospitality');
const ipcLoyalty = require('./ipc/loyalty');
const ipcServicios = require('./ipc/servicios');
const ipcQuickstart = require('./ipc/quickstart');
const ipcSalon = require('./ipc/salon');
const ipcTerminal = require('./ipc/terminal');
const ipcGuide = require('./ipc/guide');
const ipcEgresos = require('./ipc/egresos');
const { crearLocalHost } = require('./local-host');
const { imprimirHtml } = require('./lib/imprimir-html');
const { verificarObjetosCriticos } = require('./verificarObjetos');
const { estaConfigurado } = require('./lib/setup-estado');
/* FASE CORE 0 — seguridad real.
   `permisos` es el catalogo que viaja con el binario; `sesion` guarda quien
   opera cada ventana y es la UNICA puerta de autorizacion del proceso
   principal. Ver electron/seguridad/. */
const permisos = require('./seguridad/permisos');
const sesion = require('./seguridad/sesion');
const canales = require('./seguridad/canales');
/* Fase 1: contraseñas en scrypt (con migración desde SHA-256), PIN personal
   compartido con Local Host y comprobantes de autorización de un solo uso. */
const contrasenas = require('./seguridad/contrasenas');
const { crearPin } = require('./seguridad/pin');
const reautenticacion = require('./seguridad/reautenticacion');
const mpPoint  = require('./mercadoPoint');
const backup = require('./backupManager');
const logger = require('./logger');
const db = require('./db');
const DB_NAME = 'Wybix_POS';

/* MULTIEMPRESA (docs/multiempresa.md): qué archivos de `userData` son de la
   empresa activa. Se configura antes que nada lea uno; la base de la
   instalación conserva las rutas de siempre. */
const ambito = require('./empresas/ambito');
ambito.configurar({
  userData: () => app.getPath('userData'),
  baseActiva: () => db.getConnectionConfig().database || null,
  baseDeInstalacion: () => loadInstallConfig()?.empresaPrincipal ?? null,
});
/* Los servicios en segundo plano y las memorias de la empresa activa: se
   registran junto a su estado y se detienen, olvidan y arrancan como unidad
   al cambiar de empresa (electron/empresas/ciclo.js). */
const ciclo = require('./empresas/ciclo').crearCiclo({ log: console.log, logError: console.error });

/* ------------------------------------------------------ GESTOR DE DEMOS
   Solo existe en el build INTERNO. En el instalador publico esta carpeta no
   se empaqueta, asi que este `require` falla y `demo` se queda en null: no
   hay gestor, no hay IPC destructivo y no hay perfiles. No es un boton
   escondido tras una bandera; es codigo que no esta en el paquete.

   El aislamiento tiene que ocurrir AQUI, antes de que cualquier modulo
   resuelva su ruta contra `userData`: db-config, install-config,
   device-config, licencia, registros, cache y miniaturas cuelgan todos de
   ella. Un solo `setPath` mueve las trece cosas; hacerlo mas tarde dejaria a
   alguna apuntando a la carpeta de la instalacion real. */
let demo = null;
try {
  const modulo = require('./demo');

  /* EN DESARROLLO NO SE ENCIENDE SOLO.
     El arbol de Git SIEMPRE tiene esta carpeta, asi que sin esta condicion
     `npm run electron` abriria el gestor y movería los datos a la carpeta de
     la demo: quien esta desarrollando perderia de vista su propia
     configuracion sin entender por que. Empaquetado es distinto, porque ahi
     la carpeta solo existe si el build es el interno.

         desarrollo    WYBIX_DEMO=1 npm run electron
         empaquetado   Wybix-Demo-Setup.exe, y ya esta */
  const encendido = app.isPackaged || process.env.WYBIX_DEMO === '1';
  if (encendido) {
    demo = modulo;
    const raiz = demo.aislarDatos(app);
    console.log(`[DEMO] gestor interno activo. Datos aislados en ${raiz}`);
  }
} catch (e) {
  if (e && e.code !== 'MODULE_NOT_FOUND') console.error('[DEMO] no se pudo iniciar:', e.message);
  demo = null;
}
const setupServer = require('./setupServer');
const cloudSync = require('./cloudSync');
const licenseStore = require('./license');
const cajaArrendada = require('./cajaArrendada');
const { normalizarServidor } = require('./lib/servidor-sql');
const arranque = require('./arranque');
const redMulticaja = require('./redMulticaja');
const { crearLicencia } = require('./licencia');
const { llavesDeConfianza, REVOCADAS } = require('./licencia/llaves-publicas');
const { crearRevocaciones } = require('./licencia/revocaciones');
const { execSync } = require('child_process');
const crypto = require('crypto');
const os = require('os');

//Casillas_2512_19

logger.setupLogging({ retentionDays: 14 });

/**
 * Una promesa rechazada que nadie esperaba NO puede tumbar la caja.
 *
 * En Node 20 -el que trae Electron 37- una unhandled rejection termina el
 * proceso. Durante la instalacion de una caja secundaria eso significaba que
 * un intento de conexion fallido, que ni siquiera formaba parte del flujo del
 * asistente, cerraba Wybix entera delante del cliente.
 *
 * La causa concreta ya no existe (ver `poolPromise` en db.js), pero esta red
 * queda puesta: un fallo suelto se anota y se sigue. Cerrar el punto de venta
 * porque una promesa quedo suelta nunca es la respuesta correcta; lo que hay
 * que poder hacer es leer el registro y arreglarlo.
 */
process.on('unhandledRejection', (motivo) => {
  const detalle = motivo instanceof Error ? (motivo.stack || motivo.message) : String(motivo);
  console.error('[PROCESO] Promesa rechazada sin manejar:', detalle);
});

// IPC del dominio Hospitality (recetas, modificadores, presentaciones,
// catalogo Touch e imagenes). Vive en su propio modulo: main.js ya tiene
// 158 handlers y no debe crecer sin orden.
ipcHospitality.registrar({ ipcMain, sql, poolPromise, nativeImage });

// IPC del dominio Fidelizacion (campanas, recompensas, cupones, dinamicas y
// rifas). `machineId` se pasa como funcion, no como valor: al cargar este
// modulo la huella todavia no esta construida.
require('./ipc/comercial').registrar({ipcMain,sql,poolPromise,cajaDeLaOperacion,autorizacionEnCanal,pideAutorizacion,registrarEventoSeguridad,aprobacionesActivas});
/* 0060 · Produccion por tandas: formula de producto, tablero y tandas. */
require('./ipc/produccion').registrar({ ipcMain, sql, poolPromise });
/* 0077: subir el ticket, la nota o la factura de una compra y que se llene sola. */
require('./ipc/compras-documentos').registrar({ ipcMain, sql, poolPromise });
/* MultiSucursal: matriz, catalogo corporativo, excepciones y traspasos. */
const ipcMulti = require('./ipc/multisucursal');
ipcMulti.registrar({ ipcMain, sql, poolPromise, cloudSync,
  esPrincipal: () => (loadInstallConfig()?.role ?? 'principal') === 'principal',
  equipo: () => os.hostname() });

ipcLoyalty.registrar({ ipcMain, sql, poolPromise, machineId: () => machineIdDeEsteEquipo() });

// IPC del dominio Servicios (catalogo, activos del cliente, profesionales,
// ordenes de servicio, agenda y comisiones). El prefijo es `servicios:` y no
// `services:`: ese ya significa los servicios de Windows del panel de red.
/* `olvidarModulos` porque elegir giro ENCIENDE Servicios: sin tirar la cache,
   la pantalla que se abre a continuacion pregunta por un modulo que ya esta
   encendido y recibe la respuesta de hace cinco segundos. */
ipcServicios.registrar({ ipcMain, sql, poolPromise,
  olvidarModulos: () => { modulosCache = { valor: null, leidoEn: 0 }; } });

/* 0087 · Giro Salud: farmacia, expediente clínico y dental. Elegir el giro
   enciende `salud` (y Servicios para la clínica): misma razón para tirar la
   caché de módulos. */
require('./ipc/salud').registrar({ ipcMain, sql, poolPromise,
  olvidarModulos: () => { modulosCache = { valor: null, leidoEn: 0 }; } });

/* IPC de egresos y pagos al personal (0049). La caja de un egreso en
   efectivo es la de ESTE equipo; SQL valida que lo sea en MultiCaja. */
ipcEgresos.registrar({ ipcMain, sql, poolPromise,
  cajaDeEsteEquipo: () => loadDeviceConfig()?.register?.id ?? null,
  identidad: () => cajaArrendada.identidad(),
  /* Un gasto pagado en efectivo desde la caja abre el cajón (ver abrirCajonPorEfectivo). */
  alSacarEfectivo: (motivo) => abrirCajonPorEfectivo(motivo) });

/* IPC de QuickStart: la carga inicial del catalogo.
   Leer, mapear, validar y planificar corren AQUI y no en el renderer: diez
   mil filas analizadas en el hilo de la interfaz dejan la ventana congelada
   y lo primero que hace el usuario es cerrarla. */
ipcQuickstart.registrar({ ipcMain, sql, poolPromise, app,
  contexto: { businessProfile: () => businessConfig?.business_profile || 'RETAIL' } });

/* IPC de mesas, cuentas, comandas y KDS. Las comandas que van a papel se
   imprimen con el mismo `imprimirHtml` que el ticket de venta. */
const hospitalityDominio = ipcSalon.registrar({ ipcMain, sql, poolPromise, imprimirHtml, loadDeviceConfig,
  alCambiarComandas: () => { localHost.avisar(); avisosWhatsapp?.pronto(); },
  /* 0097: el mesero cobra desde su tablet con la caja y la identidad de ESTA
     computadora (la que tiene el arriendo), como cobra Touch. */
  identidadCaja: () => cajaArrendada.identidad(),
  ventaEsencial: () => { try { return !!licencia.evaluador().ventaEsencial; } catch { return false; } } });

/* Wybix Local Host: el KDS en tablets por la red del local. Solo la
   instalacion principal, solo con el arriendo de la base y solo si se
   encendio en Configuracion. Ver electron/local-host/index.js. */
const localHost = crearLocalHost({
  sql, poolPromise,
  machineId: () => machineIdDeEsteEquipo(),
  esPrincipal: () => (loadInstallConfig()?.role ?? 'principal') === 'principal',
  leerConfig: () => loadDeviceConfig(),
  guardarConfig: (cfg) => saveDeviceConfig(cfg),
  /* El mesero envia a preparacion por las MISMAS funciones que Touch y Venta. */
  dominios: { hospitality: hospitalityDominio },
  /* La licencia firmada: qué pantallas incluye y cuántas por giro. `licencia`
     se crea más abajo; aquí solo se guarda cómo preguntarle. */
  licencia: () => licenciaEmpresas.evaluador(),
  alCambiarComandas: () => avisosWhatsapp?.pronto(),
});
localHost.registrarIpc(ipcMain);

/* Modo terminal: directivas oficiales de Windows, con respaldo y vuelta atras. */
ipcTerminal.registrar({ ipcMain, loadDeviceConfig, saveDeviceConfig });

/* Wybix Guide: si esta ventana puede correr una demo automatica. Solo el
   gestor de demostraciones, sobre SU base marcada, dice que si. */
ipcGuide.registrar({ ipcMain, poolPromise, app, demo, licencia: licenseStore });

const isDev = !app.isPackaged || process.env.NODE_ENV === 'development';

const SUPABASE_URL = 'https://swlpspgmkwzlrowllvvj.supabase.co';
/* Las funciones que llama la caja (licencias, prueba gratis, pos-sync) van por
   el dominio de Wybix, que hoy las reenvía a Supabase (vercel.json de la web).
   Así, cambiar de backend es cambiar ese reenvío, no reinstalar cajas. La app
   del dueño (QR) sigue usando SUPABASE_URL: habla con su autenticación. */
const FUNCIONES_URL = (!app.isPackaged && process.env.WYBIX_FUNCIONES_URL)
  /* Solo sin empaquetar (desarrollo y e2e): una nube LOCAL de pruebas
     (wybix-owner/scripts/servidor-menu-local.mjs). Un instalador nunca lo lee. */
  ? String(process.env.WYBIX_FUNCIONES_URL).replace(/\/+$/, '')
  : 'https://www.wybixpos.com.mx/backend';
const ANON_KEY ='eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN3bHBzcGdta3d6bHJvd2xsdnZqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODMwNDMyNzAsImV4cCI6MjA5ODYxOTI3MH0.Wyh4fjmhYJp-USPHtrj_dKAJow038Nj62jR44qirmlM';

let businessConfig = null;
ciclo.registrarMemoria('negocio', () => { businessConfig = null; });

let updateCheckTimer = null;
let mainWindow = null;
let setupWindow = null;

function escSqlString(s) {
  return String(s ?? '').replace(/'/g, "''");
}

function safeSqlBackupDir() {
  return process.env.SQL_BACKUP_DIR || 'C:\\POS_Backups';
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function getCurrentDbName() {
  const pool = await poolPromise;
  return pool?.config?.database || DB_NAME;
}

async function runOnMaster(fn) {
  const poolDb = await poolPromise;
  const baseCfg = poolDb.config; 
  const masterPool = await new sql.ConnectionPool({ ...baseCfg, database: 'master' }).connect();
  try {
    return await fn(masterPool);
  } finally {
    try { await masterPool.close(); } catch {}
  }
}

function buildDrawerKickCmd({ pulseMs = 120, pin = 0 } = {}) {
  const t = Math.max(1, Math.min(255, Math.round((Number(pulseMs) || 120) / 2)));
  return Buffer.from([0x1B, 0x70, pin ? 0x01 : 0x00, t, t]);
}

function getInstallConfigPath() {
  return path.join(app.getPath('userData'), 'install-config.json');
}

function loadInstallConfig() {
  const p = getInstallConfigPath();
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    console.error('Error leyendo install-config.json:', e);
  }
  return null;
}

function saveInstallConfig(cfg) {
  fs.writeFileSync(getInstallConfigPath(), JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

function obtenerSerialDisco() {
  try {
    const out = execSync('wmic diskdrive get serialnumber', { encoding: 'utf8', timeout: 4000 });
    const lineas = out.split('\n').map(l => l.trim()).filter(l => l && l !== 'SerialNumber');
    return lineas[0] || '';
  } catch {
    return '';
  }
}

function obtenerUuidPlaca() {
  try {
    const out = execSync('wmic csproduct get uuid', { encoding: 'utf8', timeout: 4000 });
    const lineas = out.split('\n').map(l => l.trim()).filter(l => l && l !== 'UUID');
    return lineas[0] || '';
  } catch {
    return '';
  }
}
 
/**
 * TODOS los seriales de disco, no solo el primero.
 *
 * `wmic diskdrive` no garantiza el orden: agregar un disco podia cambiar cual
 * salia primero y, con el, la huella entera.
 */
function obtenerSerialesDisco() {
  try {
    const out = execSync('wmic diskdrive get serialnumber', { encoding: 'utf8', timeout: 4000 });
    return out.split(/\r?\n/).map(l => l.trim()).filter(l => l && l !== 'SerialNumber');
  } catch {
    return [];
  }
}

/**
 * Direcciones MAC fisicas.
 *
 * Es la unica senal de identidad que NO pasa por WMI, y por eso es la que
 * sostiene el caso "wmic no respondio al arrancar". No se filtran las de
 * adaptadores virtuales: en una caja con VPN o con una maquina virtual
 * instalada seguirian siendo estables, y descartarlas dejaria sin senal a los
 * equipos donde son las unicas.
 */
function obtenerMacs() {
  try {
    const ifaces = os.networkInterfaces() || {};
    const macs = [];
    for (const nombre of Object.keys(ifaces)) {
      for (const dir of ifaces[nombre] || []) {
        if (dir.internal) continue;
        const m = String(dir.mac || '').trim();
        if (m && m !== '00:00:00:00:00:00') macs.push(m);
      }
    }
    return macs;
  } catch {
    return [];
  }
}

/** Senales crudas del equipo, para construir la huella. */
function senalesDeEquipo() {
  return {
    uuid: obtenerUuidPlaca(),
    discos: obtenerSerialesDisco(),
    macs: obtenerMacs(),
    host: os.hostname(),
    plat: os.platform(),
    arch: os.arch(),
  };
}

/**
 * machineId v1: el identificador HISTORICO, el que ya conoce el servidor de
 * activacion de los clientes dados de alta. No se cambia su formula: cambiarla
 * dejaria a esos clientes sin poder revalidar.
 *
 * Se conserva como identificador REPORTADO. Lo que dejo de hacer es decidir si
 * la licencia se puede leer: de eso se encarga ahora la huella.
 */
function generarMachineId() {
  const partes = [
    obtenerUuidPlaca(),
    obtenerSerialDisco(),
    os.hostname(),
    os.platform(),
    os.arch()
  ].filter(Boolean).join('|');
 
  return crypto.createHash('sha256').update(partes).digest('hex').slice(0, 32);
}

/**
 * Las variantes ENUMERABLES del machineId v1 cuando WMI viene incompleto.
 *
 * `.filter(Boolean)` descartaba las partes vacias, asi que un `wmic` caido
 * producia un hash distinto en silencio y la licencia ya no abria. Las
 * combinaciones posibles son pocas -con o sin uuid, con o sin disco- y
 * probarlas recupera exactamente ese caso sin debilitar nada: si ninguna
 * abre el archivo, la licencia sigue sin leerse.
 *
 * El hostname NO se puede enumerar: no hay forma de saber cual era. Ese caso
 * -equipo renombrado ANTES de esta version- se resuelve reactivando.
 */
function candidatosMachineIdV1() {
  const uuid = obtenerUuidPlaca();
  const disco = obtenerSerialDisco();
  const host = os.hostname();
  const fijo = [os.platform(), os.arch()];
  const combinaciones = [
    [uuid, disco, host, ...fijo],
    [disco, host, ...fijo],
    [uuid, host, ...fijo],
    [host, ...fijo],
  ];
  return [...new Set(combinaciones.map(partes =>
    crypto.createHash('sha256').update(partes.filter(Boolean).join('|')).digest('hex').slice(0, 32)
  ))];
}

/** Contexto que espera electron/license.js. */
function contextoLicencia() {
  if (!cachedMachineId) cachedMachineId = generarMachineId();
  return {
    machineIdV1: cachedMachineId,
    candidatosV1: candidatosMachineIdV1(),
    huella: construirHuella(senalesDeEquipo()),
  };
}

/**
 * La identidad de ESTA maquina, estable.
 *
 * Es la misma que reporta la licencia: el identificador que quedo SELLADO la
 * primera vez, no uno recalculado en cada arranque. Renombrar el equipo, o un
 * fallo temporal de WMI, no deben cambiarlo -ese fue justo el defecto que
 * dejaba licencias ilegibles-, y aqui importa por la misma razon: una caja no
 * puede perderse porque alguien renombro la PC.
 *
 * Si la licencia todavia no existe -durante la prueba, antes de activar- cae
 * al machineId v1 calculado, que es lo que habia antes y sirve igual para
 * distinguir dos equipos entre si.
 */
function machineIdDeEsteEquipo() {
  try {
    const id = licenseStore.machineIdEstable(contextoLicencia());
    if (id) return id;
  } catch { /* sin licencia todavia */ }
  if (!cachedMachineId) cachedMachineId = generarMachineId();
  return cachedMachineId;
}

function getLicensePath() {
  return path.join(app.getPath('userData'), 'license.json');
}

let cachedMachineId = null;

function createSetupWindow() {
  const win = new BrowserWindow({
    width: 640,
    height: 640,
    resizable: false,
    webPreferences: {
      preload: path.join(__dirname, 'setup/setup-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.loadFile(path.join(__dirname, 'setup/setup-wizard.html'));
  return win;
}

const migrationsDir = isDev
  ? path.join(__dirname, 'migrations')
  : path.join(process.resourcesPath, 'migrations');

/**
 * Deja la base ACTIVA lista para operar: migraciones, módulos de arranque y
 * objetos críticos. La usan el arranque y el cambio de empresa: una empresa a
 * la que se entra pasa por lo mismo que la que abre la caja.
 *
 * Lanza `MISSING_OBJECTS` si faltan objetos críticos. Antes de esta
 * comprobación, a una instalación podía faltarle un procedure durante meses:
 * cada pantalla fallaba por su cuenta y parecía un problema de datos.
 */
async function prepararBase(pool) {
  const mig = await runMigrations({ pool, sql, migrationsDir });
  console.log('Migraciones:', mig);
  await encenderModulosDeArranque(pool);

  // Comprobacion de presencia de los objetos SQL criticos, DESPUES de aplicar
  // las migraciones. Antes de esto, a una instalacion podia faltarle un
  // procedure durante meses: cada pantalla fallaba por su cuenta y parecia un
  // problema de datos. Ahora se detecta al arrancar y se dice cual falta.
  let chequeo;
  try {
    chequeo = await verificarObjetosCriticos(pool);
  } catch (e) {
    // Un fallo de la propia comprobacion no debe impedir vender.
    console.error('[OBJETOS] No se pudo verificar:', e.message);
    return;
  }
  if (chequeo.sinLista) {
    console.warn('[OBJETOS] Sin lista de objetos criticos: no se verifico nada.');
    return;
  }
  if (!chequeo.ok) {
    console.error(`[OBJETOS] Faltan ${chequeo.faltantes.length} objetos criticos: ${chequeo.faltantes.join(', ')}`);
    const e = new Error(`a la base le faltan objetos de Wybix (${chequeo.faltantes.join(', ')})`);
    e.code = 'MISSING_OBJECTS';
    e.faltantes = chequeo.faltantes;
    throw e;
  }
  console.log(`[OBJETOS] ${chequeo.comprobados} objetos criticos presentes.`);
}

/**
 * La base con la que se instaló esta caja conserva sus archivos de siempre
 * en `userData` (electron/empresas/ambito.js). Se anota la primera vez que
 * arranca esta versión, antes de que exista otra empresa a la que cambiar.
 */
function recordarEmpresaPrincipal() {
  const inst = loadInstallConfig();
  const base = db.getConnectionConfig().database;
  if (inst && !inst.empresaPrincipal && base) saveInstallConfig({ ...inst, empresaPrincipal: base });
}

/* ------------------------------------------------ SERVICIOS DE LA EMPRESA
   Lo que trabaja solo en segundo plano para la empresa activa. Se arranca
   al abrir Wybix y se detiene y se vuelve a arrancar, como unidad, al cambiar
   de empresa (electron/empresas/ciclo.js). Se inician en este orden y se
   detienen en el inverso. */
ciclo.registrarServicio('caja-arrendada', {
  /* ARRIENDO DE CAJA
     ----------------
     Esta maquina reclama la caja que tiene guardada y empieza a latir. En una
     instalacion que ya existia, la caja guardada es la que ya tenia y nadie
     mas la tiene: la toma sin conflicto y nada cambia para el usuario. En una
     de una sola caja esto es invisible.

     La identidad es la MISMA que usa la licencia -la huella sellada-, no el
     hostname: renombrar un equipo no puede costarle su caja. */
  async iniciar() {
    try {
      cajaArrendada.configurar({
        machineId: machineIdDeEsteEquipo(),
        machineName: os.hostname(),
        leerCaja: () => loadDeviceConfig()?.register ?? null,
      });
      await cajaArrendada.iniciar();
      const c = cajaArrendada.instantanea();
      if (c.registerId) console.log(`[CAJA] ${c.registerName ?? c.registerId}: ${c.ultimo ?? c.error ?? 'sin respuesta'}`);
    } catch (e) {
      // Sin arriendo se opera como siempre. No es motivo para no abrir.
      console.error('[CAJA] No se pudo iniciar el arriendo:', e.message);
    }
  },
  /* Al salir de la empresa se suelta su caja: quien entre en ella desde otro
     equipo no tiene que esperar a que caduque. */
  async detener() {
    try { await cajaArrendada.soltar('EQUIPO'); } finally { cajaArrendada.detener(); }
  },
});
ciclo.registrarServicio('local-host', {
  /* El Local Host arranca DESPUES de la caja: no compite por la base con el
     arranque, y si no esta encendido en Configuracion no abre nada. No se
     espera: la ventana no depende de el. */
  iniciar() { localHost.iniciar().catch(e => console.error('[LOCAL HOST] No se pudo iniciar:', e.message)); },
  detener: () => localHost.detener(),
});
ciclo.registrarServicio('respaldos', {
  iniciar: () => backup.startScheduler(),
  detener: () => backup.stopScheduler(),
});
ciclo.registrarServicio('nube', {
  /* La nube va por la Edge Function pos-sync (sin service role) y se pausa
     en Venta Esencial: es un servicio conectado. Su credencial es la de la
     empresa activa (cloud-config.json de su ámbito). */
  iniciar() {
    // Pasa el machine_id de licencia a la nube (para ligar licencias↔negocio en el admin)
    if (!cachedMachineId) cachedMachineId = generarMachineId();
    cloudSync.setLicenseMachineId(cachedMachineId);
    cloudSync.configurar({
      url: SUPABASE_URL, funciones: FUNCIONES_URL, anonKey: ANON_KEY,
      licenciaPermite: () => { try { return licencia.evaluador().tiene('cloud_sync'); } catch { return true; } },
      /* Fase 1: la base de SQL Server es la sucursal; solo la principal la da
         de alta, sincroniza y manda hechos. */
      esPrincipal: () => (loadInstallConfig()?.role ?? 'principal') === 'principal',
      nombres: () => ({
        negocio: businessConfig?.business_name || os.hostname() || 'Mi negocio',
        sucursal: 'Matriz',
        equipo: os.hostname() || 'Caja',
      }),
      version: app.getVersion(),
    });
    cloudSync.startScheduler();
  },
  detener: () => cloudSync.stopScheduler(),
});

async function bootMainApp(poolYaAbierto) {
  // El pool llega del paso "conectar" del arranque. Se acepta tambien sin
  // argumento porque `setup-run` llama aqui despues de dar de alta la
  // instalacion, y ahi la conexion ya quedo establecida igualmente.
  const pool = poolYaAbierto || await poolPromise;
  recordarEmpresaPrincipal();
  const sinRegistrar = ciclo.faltantes();
  if (sinRegistrar.length) console.error(`[EMPRESA] Falta registrar en el ciclo: ${sinRegistrar.join(', ')}`);

  try {
    await prepararBase(pool);
    void licenciaEmpresas.refrescar();
  } catch (e) {
    if (e.code !== 'MISSING_OBJECTS') throw e;
    dialog.showErrorBox(
      'Instalacion incompleta',
      'A esta base de datos le faltan objetos que Wybix necesita para operar:\n\n' +
      e.faltantes.map(n => `  · ${n}`).join('\n') +
      '\n\nNo se puede continuar de forma segura. Contacta a soporte con este mensaje.',
    );
    app.quit();
    return;
  }

  mainWindow = createWindow();
  await ciclo.iniciarTodo();
  ensureBusinessConfig().catch(err => console.error('businessConfig:', err));

  /* Las OTRAS empresas del grupo se migran despues, sin hacer esperar a la
     ventana: Mis empresas y el cambio de empresa no se encuentran una base
     de una version anterior. */
  empresas.locales.migrarLasDemas().catch(e => console.error('[EMPRESA] migrar las demas:', e.message));

  // Abre la pantalla de cliente si quedo habilitada en la configuracion.
  autoOpenCustomerDisplay();
}

/**
 * En el build interno la aplicacion NO arranca sola: primero se abre el
 * gestor, que es quien decide con que entorno se trabaja.
 *
 * Si ya hay una demo configurada -db-config apunta a una base demo- se sigue
 * el arranque normal contra ella, porque a partir de ahi la demo se usa como
 * se usaria Wybix. El gestor queda disponible en su ventana para restablecer
 * o eliminar cuando haga falta.
 */
/**
 * Abre Wybix contra una demo que YA existe.
 *
 * Sigue el mismo camino que el asistente al terminar una instalacion: apunta
 * la configuracion de base, deja constancia de la instalacion y arranca. No se
 * inventa un arranque paralelo, porque entonces la demo probaria un flujo que
 * ningun cliente ejecuta y dejaria de servir para lo que sirve.
 *
 * Todo lo que escribe cae en la carpeta AISLADA: `aislarDatos` movio `userData`
 * antes de que cualquier modulo resolviera una ruta, asi que `db-config.json` e
 * `install-config.json` son los de la demo. La instalacion normal no se toca.
 */
/**
 * QUE DEMO ESTA ABIERTA AHORA MISMO.
 *
 * Sin esto, "ya hay una ventana" se confundia con "ya esta abierto lo que me
 * piden", y abrir Retail despues de haber abierto Hospitality se limitaba a
 * traer al frente la ventana de Hospitality: el gestor decia Retail y la
 * pantalla ensenaba la otra.
 */
let demoAbierta = null;

async function abrirDemoEnWybix({ base, servidor, perfilId }) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    /* La MISMA demo: traerla al frente. Volver a arrancar abriria una segunda
       ventana principal y dejaria la primera huerfana. */
    if (demoAbierta === base) {
      mainWindow.show();
      mainWindow.focus();
      return { yaAbierta: true };
    }
    /* OTRA demo: la que hay abierta esta conectada a la base anterior y toda
       su pantalla salio de ella. Se cierra antes de arrancar la pedida. */
    console.log(`[DEMO] cerrando ${demoAbierta || 'la ventana anterior'} para abrir ${base}`);
    const anterior = mainWindow;
    mainWindow = null;
    demoAbierta = null;
    anterior.destroy();
    /* Sus servicios tambien: es el mismo cambio de base que el de empresa. */
    await ciclo.detenerTodo();
  }

  const r = await db.setConnectionConfig({ server: servidor, database: base, auth: 'windows' });
  if (!r.success) throw new Error(r.error);

  /* `arranque` exige una instalacion registrada; sin ella abriria el asistente
     y pediria el alta de un negocio que la semilla ya creo. La demo ES una
     instalacion, en su propio espacio, y se registra como tal. */
  saveInstallConfig({
    role: 'principal',
    server: servidor,
    configuredAt: new Date().toISOString(),
    demo: perfilId || true,
  });

  /* LAS MEMORIAS SON DEL PROCESO, NO DE LA BASE.
     `ensureBusinessConfig` memoriza la primera respuesta y no vuelve a
     preguntar. Como el gestor cambia de base sin reiniciar Electron, sin esto
     la demo de Retail arrancaba con el nombre y el `business_profile` que
     quedaron de la de Hospitality: la base era la correcta y la pantalla era
     la de antes. Se olvida TODO lo de la base anterior, no solo el negocio. */
  ciclo.olvidarTodo();

  await bootMainApp();
  demoAbierta = base;
  return { yaAbierta: false };
}

/**
 * Suelta una demo antes de que la destruyan.
 *
 * Restablecer y Eliminar tiran la base. Si esa base es la que Wybix tiene
 * abierta, lo que queda es una ventana conectada a algo que ya no existe, y
 * una configuracion local que sigue apuntando ahi: la proxima demo que se cree
 * heredaria esos restos. Se cierra la ventana y se olvida el cache.
 *
 * No toca nada si la abierta es otra: eliminar Retail no cierra la demo de
 * Hospitality que alguien este ensenando.
 */
function soltarDemo(base) {
  if (demoAbierta !== base) return { cerrada: false };
  if (mainWindow && !mainWindow.isDestroyed()) {
    const anterior = mainWindow;
    mainWindow = null;
    anterior.destroy();
  }
  demoAbierta = null;
  businessConfig = null;
  return { cerrada: true };
}

function arrancarGestorDemo() {
  demo.registrar({
    ipcMain, app, sql,
    setup: setupServer,
    runMigrations,
    abrirApp: abrirDemoEnWybix,
    soltarApp: soltarDemo,
    migrationsDir: isDev
      ? path.join(__dirname, 'migrations')
      : path.join(process.resourcesPath, 'migrations'),
    /* La barra va DUPLICADA. Con una sola, JavaScript se come el escape y el
       nombre queda en `localhostSQLEXPRESS`, que no es ninguna instancia: la
       demo no se podria ni crear. Es el mismo valor por defecto que usa
       `setupServer` para una instalacion normal. */
    servidor: 'localhost\\SQLEXPRESS',
    log: console.log,
  });
  demo.abrirGestor({ BrowserWindow });
}

app.whenReady().then(() => {
  /* Sin configuracion de base todavia: no hay nada que arrancar y el gestor
     es justamente lo que hace falta para crearla. Con configuracion, se
     arranca normal y el gestor se abre igualmente, en su propia ventana. */
  if (demo) {
    arrancarGestorDemo();
    if (!db.hayConfiguracion()) return { destino: 'gestor-demo' };
  }
  return arranque.arrancar({
  cargarInstalacion: () => loadInstallConfig(),

  // Se responde leyendo el disco, sin abrir ninguna conexion.
  hayConfiguracion: () => db.hayConfiguracion(),

  // Arranque de una instalacion que ya existe: la version del motor se
  // reporta, no bloquea. Quien ya opera no puede quedarse sin vender por algo
  // que no puede resolver en ese momento.
  prepararServidor: (install) => setupServer.ensureServerReady({
    role: install.role,
    server: install.server,
    dbName: install.dbName || DB_NAME,
    altaDeHost: false,
  }),

  conectar: () => poolPromise,

  arrancarApp: (pool) => bootMainApp(pool),

  abrirAsistente: () => { setupWindow = createSetupWindow(); },

  /* Un fallo antes de la ventana NO puede quedarse solo en el registro: el
     usuario ve una aplicacion que no abre y no tiene donde mirar. */
  avisarFallo: ({ paso, error }) => {
    if (error?.reinicioPendiente) {
      dialog.showMessageBoxSync({
        type: 'info',
        title: 'Falta reiniciar el equipo',
        message: 'Actualizacion de SQL Server aplicada',
        detail: error.message,
        buttons: ['Entendido'],
      });
      app.quit();
      return;
    }
    dialog.showErrorBox(
      'Wybix no pudo iniciar',
      `Se detuvo en el paso "${paso}".\n\n${error?.message || error}\n\n` +
      'El detalle completo esta en el registro (Configuracion > Diagnostico).');
  },

  log: (m) => console.log(m),
  logError: (m) => console.error(m),
  });
});

/**
 * Guarda bytes generados en el renderer como un archivo de verdad.
 *
 * POR QUE EXISTE
 * --------------
 * jsPDF y xlsx-js-style "guardan" creando un Blob y disparando un
 * <a download>. Eso es del navegador: en la aplicacion empaquetada la pagina
 * se sirve por `file://` y esa descarga no llega a ninguna parte -no hay
 * carpeta de descargas ni gestor que la recoja-, asi que el usuario pulsa
 * Exportar y no pasa nada. Con esto el renderer solo produce los bytes y el
 * proceso principal hace lo unico que sabe hacer bien: preguntar donde y
 * escribir el archivo.
 */
ipcMain.handle('files:save-bytes', async (_e, payload = {}) => {
  try {
    const nombre = String(payload?.suggestedName || 'wybix').replace(/[\\/:*?"<>|]/g, '_');
    const b64 = String(payload?.base64 || '');
    if (!b64) return { success: false, error: 'No se recibio contenido para guardar.' };

    const ext = String(payload?.extension || '').replace(/^\./, '') || 'bin';
    const filtros = Array.isArray(payload?.filters) && payload.filters.length
      ? payload.filters
      : [{ name: ext.toUpperCase(), extensions: [ext] }];

    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: payload?.title || 'Guardar archivo',
      defaultPath: `${nombre}.${ext}`,
      filters: filtros,
    });
    // Cancelar no es un error: no se avisa de nada al usuario.
    if (canceled || !filePath) return { success: true, canceled: true };

    fs.writeFileSync(filePath, Buffer.from(b64, 'base64'));
    return { success: true, path: filePath };
  } catch (err) {
    console.error('files:save-bytes:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('export-database', sesion.proteger('export-database', async () => {
  try {
    const dbName = await getCurrentDbName();

    // Exportar la base es respaldarla: solo el host, y con la conexion de
    // Windows, igual que el respaldo automatico. Ver backupManager.js.
    if (!(await backup.esHost())) {
      return {
        success: false,
        error: 'Esta caja se conecta al SQL Server de otra computadora. La exportacion de la ' +
               'base se hace desde la computadora principal.'
      };
    }

    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];

    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Exportar base de datos',
      defaultPath: `${dbName}_${stamp()}.bak`,
      filters: [{ name: 'SQL Server Backup', extensions: ['bak'] }]
    });

    if (canceled || !filePath) return { success: false, canceled: true };

    const sqlDir = safeSqlBackupDir();
    if (!fs.existsSync(sqlDir)) fs.mkdirSync(sqlDir, { recursive: true });

    const tmpBak = path.join(sqlDir, `${dbName}_${stamp()}_${Math.random().toString(16).slice(2)}.bak`);

    const { server } = await backup.conexionDeLaApp();
    const pool = await backup.conexionPrivilegiadaLocal(server);
    try {
      const query = `
        DECLARE @p NVARCHAR(4000) = N'${escSqlString(tmpBak)}';
        BACKUP DATABASE [${dbName}]
        TO DISK = @p
        WITH INIT, STATS = 5;
      `;
      await pool.request().query(query);
    } finally {
      try { await pool.close(); } catch { /* noop */ }
    }

    fs.copyFileSync(tmpBak, filePath);

    try { fs.unlinkSync(tmpBak); } catch {}

    return { success: true, path: filePath };
  } catch (err) {
    console.error('❌ export-database:', err);
    return {
      success: false,
      error:
        err?.message ||
        'No se pudo exportar. Asegura permisos para SQL Server en C:\\POS_Backups (o SQL_BACKUP_DIR).'
    };
  }
}));

ipcMain.handle('import-database', sesion.proteger('import-database', async () => {
  try {
    const dbName = await getCurrentDbName();
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];

    const pick = await dialog.showOpenDialog(win, {
      title: 'Importar (restaurar) base de datos',
      properties: ['openFile'],
      filters: [{ name: 'SQL Server Backup', extensions: ['bak'] }]
    });

    if (pick.canceled || !pick.filePaths?.length) return { success: false, canceled: true };

    const bakPath = pick.filePaths[0];

    const confirm = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['Cancelar', 'Restaurar'],
      defaultId: 1,
      cancelId: 0,
      title: 'Confirmar restauración',
      message: 'Esto reemplazará la base de datos actual con el respaldo seleccionado.',
      detail: `BD: ${dbName}\nArchivo: ${bakPath}\n\n¿Deseas continuar?`
    });

    if (confirm.response !== 1) return { success: false, canceled: true };

    await runOnMaster(async (masterPool) => {
      const q = `
        DECLARE @p NVARCHAR(4000) = N'${escSqlString(bakPath)}';

        ALTER DATABASE [${dbName}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;

        RESTORE DATABASE [${dbName}]
        FROM DISK = @p
        WITH REPLACE, RECOVERY, STATS = 5;

        ALTER DATABASE [${dbName}] SET MULTI_USER;
      `;
      await masterPool.request().query(q);
    });

    return { success: true, requiresRestart: true };
  } catch (err) {
    console.error('❌ import-database:', err);
    return {
      success: false,
      error:
        err?.message ||
        'No se pudo importar. Revisa que SQL Server pueda acceder a la ruta del .bak.'
    };
  }
}));

function getDeviceConfigPath() {
  return ambito.ruta('device-config.json');
}

/**
 * La caja y el equipo de una operacion de dinero (0049).
 *
 * La caja: la que mande la pantalla o, si no, la de ESTE equipo (su
 * device-config). Nunca `null` "para que SQL escoja": SQL escogia la Caja 1.
 * El equipo: su identidad, para que SQL (sp_resolve_cash_register) valide en
 * MultiCaja que esa caja sea de este equipo.
 */
function cajaDeLaOperacion(payload) {
  const pedida = Number(payload?.register_id ?? payload?.registerId);
  let registerId = Number.isFinite(pedida) && pedida > 0 ? pedida : null;
  if (registerId == null) {
    try { registerId = Number(loadDeviceConfig()?.register?.id) || null; } catch { registerId = null; }
  }
  let ident = {};
  try { ident = cajaArrendada.identidad() || {}; } catch { ident = {}; }
  return { registerId, machineId: ident.machineId || null, machineName: ident.machineName || null };
}

function loadDeviceConfig() {
  const p = getDeviceConfigPath();
  try {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch (e) {
    console.error('Error leyendo device-config.json:', e);
  }
  return {
    // Perfil del DISPOSITIVO: BACKOFFICE | RETAIL_POS | TOUCH_POS.
    // Cambiarlo no reinstala ni toca la base: solo cambia la experiencia
    // que carga esta caja. Las instalaciones sin la clave son RETAIL_POS.
    deviceProfile: 'RETAIL_POS',
    // conexion: 'teclado' (USB automatico) | 'usb' (serial COM) | 'bluetooth' (proximamente)
    scanner: { conexion: 'teclado', enabled: false, path: '', baudRate: 9600 },
    // conexion: 'sistema' (impresora del SO) | 'bluetooth' (proximamente)
    printer: { conexion: 'sistema', name: '', ticketPrinterName: '' },
    // conexion: 'impresora' (cajon conectado a la impresora, lo mas comun) | 'usb' (serial COM) | 'bluetooth' (proximamente)
    drawer: { conexion: 'impresora', enabled: false, path: '', baudRate: 9600, pulseMs: 120, pin: 0, openOnPayment: false },
    // Pantalla de cliente (segundo monitor)
    customerDisplay: { enabled: false, displayId: null }
  };
}

function saveDeviceConfig(cfg) {
  const p = getDeviceConfigPath();
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

// ============================================================
//  PANTALLA DE CLIENTE (segundo monitor)
// ============================================================
let customerWindow = null;
/**
 * La MISMA pantalla de cliente, en una ventana normal del monitor principal.
 *
 * Configurar o probar una dinamica no puede depender de tener un segundo
 * monitor enchufado: quien la configura suele estar en una laptop. Esta
 * ventana carga `customer.html` con su mismo preload, asi que no es una
 * segunda implementacion de nada -es la de siempre, sin pantalla completa-.
 */
let previewWindow = null;
let displayWatchOn = false;

function listMonitors() {
  try {
    const primary = screen.getPrimaryDisplay();
    return screen.getAllDisplays().map((d, i) => ({
      id: d.id,
      label: (d.id === primary.id ? 'Monitor principal' : 'Monitor ' + (i + 1)) +
             ` (${d.size.width}x${d.size.height})`,
      primary: d.id === primary.id,
      bounds: d.bounds
    }));
  } catch (e) {
    return [];
  }
}

function pickDisplay(displayId) {
  const all = screen.getAllDisplays();
  if (displayId != null) {
    const found = all.find(d => d.id === displayId);
    if (found) return found;
  }
  // Por defecto: el primer monitor que NO sea el de la caja
  const caja = monitorDeLaCaja();
  return all.find(d => d.id !== caja.id) || caja;
}

/** El monitor donde esta la ventana del POS (o el principal, si aun no hay). */
function monitorDeLaCaja() {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) return screen.getDisplayMatching(mainWindow.getBounds());
  } catch { /* sin ventana todavia */ }
  return screen.getPrimaryDisplay();
}

/**
 * La pantalla de cliente es para el SEGUNDO monitor. Abierta en el principal
 * tapa la caja a pantalla completa y sin marco: con un solo monitor, o con
 * el monitor guardado desconectado, quien cobra se quedaba frente al video
 * del negocio sin poder llegar al POS (paso en un arranque, antes de la
 * licencia y el acceso). Tampoco donde esta la ventana del POS, aunque
 * Windows no lo marque como principal. Para verla con un solo monitor esta la vista
 * previa, que es una ventana corriente.
 *
 * Las pruebas e2e (WYBIX_E2E=1, sin empaquetar) corren con un monitor y
 * necesitan la ventana real: solo ellas pueden abrirla en el principal.
 */
function esMonitorPrincipal(disp) {
  return !!disp && (disp.id === screen.getPrimaryDisplay().id || disp.id === monitorDeLaCaja().id);
}
const pantallaEnPrincipalPermitida = () => process.env.WYBIX_E2E === '1' && !app.isPackaged
  && process.env.WYBIX_E2E_PANTALLA_PRINCIPAL !== '0';

/**
 * Lo ultimo que se mando. Existe para que una ventana que llega tarde no se
 * pierda lo que esta pasando.
 *
 * EL FALLO QUE ESTO ARREGLA. `probar()` abria la ventana de vista previa y
 * acto seguido empujaba la partida. Pero `loadFile` es asincrono: cuando la
 * ventana terminaba de cargar disparaba `did-finish-load`, que mandaba un
 * `idle` FIJO encima de la partida recien empezada. El resultado era que
 * pulsar "Probar" ensenaba la pantalla de espera con los premios, no el
 * juego; y a veces salia el juego y al acabar reaparecia la espera, que era
 * el mismo desorden visto al reves.
 *
 * Ahora una ventana que acaba de cargar recibe el estado ACTUAL, sea cual
 * sea. Abrir o recargar la pantalla del cliente a mitad de partida deja de
 * ser un caso raro y pasa a estar cubierto por definicion.
 */
let ultimoEstadoCliente = { mode: 'idle' };

function enviarEstado(w, state) {
  try {
    if (w && !w.isDestroyed()) w.webContents.send('customer:state', state);
  } catch { /* una ventana caida no puede frenar a la otra */ }
}

function pushCustomerState(state) {
  if (state && state.mode) ultimoEstadoCliente = state;
  // A las dos: la fisica y la de vista previa. Si solo fuera a una, probar una
  // dinamica con el segundo monitor puesto ensenaria cosas distintas en cada
  // pantalla, que es justo lo que no se quiere comprobar.
  for (const w of [customerWindow, previewWindow]) enviarEstado(w, state);
}

/** Poner al dia a una ventana que acaba de cargar. */
function ponerAlDia(w) { enviarEstado(w, ultimoEstadoCliente); }

function watchDisplays() {
  if (displayWatchOn) return;
  displayWatchOn = true;
  // Si se desconecta el monitor de la pantalla de cliente, avisa al POS.
  screen.on('display-removed', () => {
    if (customerWindow && !customerWindow.isDestroyed()) {
      try { mainWindow && mainWindow.webContents.send('customer-display:disconnected'); } catch { /* noop */ }
    }
  });
}

function openCustomerDisplay(displayId) {
  try {
    watchDisplays();
    const disp = pickDisplay(displayId);
    if (esMonitorPrincipal(disp) && !pantallaEnPrincipalPermitida()) {
      if (customerWindow && !customerWindow.isDestroyed()) customerWindow.close();
      return { ok: false, error: 'Solo hay un monitor. Conecta la pantalla del cliente o usa la vista previa.' };
    }
    if (customerWindow && !customerWindow.isDestroyed()) {
      customerWindow.setBounds(disp.bounds);
      customerWindow.show();
      return { ok: true, displayId: disp.id };
    }
    customerWindow = new BrowserWindow({
      x: disp.bounds.x, y: disp.bounds.y,
      width: disp.bounds.width, height: disp.bounds.height,
      frame: false, fullscreen: true, skipTaskbar: true,
      backgroundColor: '#0b1620',
      webPreferences: {
        preload: path.join(__dirname, 'customer-display', 'customer-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
        // El video de espera arranca solo, tambien con sonido si la caja lo
        // activo: nadie toca esta pantalla para "permitir" el audio.
        autoplayPolicy: 'no-user-gesture-required'
      }
    });
    customerWindow.loadFile(path.join(__dirname, 'customer-display', 'customer.html'));
    customerWindow.webContents.on('did-finish-load', () => ponerAlDia(customerWindow));
    customerWindow.on('closed', () => { customerWindow = null; });
    return { ok: true, displayId: disp.id };
  } catch (e) {
    console.error('openCustomerDisplay:', e);
    return { ok: false, error: e.message };
  }
}

/**
 * Abre la pantalla de cliente en una ventana corriente, sobre el monitor
 * principal, marcada como vista previa.
 *
 * `?preview=1` es lo unico que la distingue: la pagina lee ese parametro y
 * pinta el distintivo. Nada mas cambia, porque si cambiara ya no serviria
 * para comprobar como se va a ver de verdad.
 */
function openCustomerPreview() {
  try {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.show();
      previewWindow.focus();
      return { ok: true, yaEstaba: true };
    }
    const disp = screen.getPrimaryDisplay().workAreaSize;
    const ancho = Math.min(1100, Math.round(disp.width * 0.6));
    const alto = Math.round(ancho * 0.5625);   // 16:9, como un monitor real
    previewWindow = new BrowserWindow({
      width: ancho, height: alto,
      minWidth: 640, minHeight: 360,
      title: 'Vista previa — Pantalla de cliente',
      backgroundColor: '#0b1620',
      // Con marco y cerrable: es una ventana de trabajo, no un kiosco.
      frame: true, fullscreen: false, skipTaskbar: false,
      webPreferences: {
        preload: path.join(__dirname, 'customer-display', 'customer-preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: false,
        // El video de espera arranca solo, tambien con sonido si la caja lo
        // activo: nadie toca esta pantalla para "permitir" el audio.
        autoplayPolicy: 'no-user-gesture-required'
      }
    });
    previewWindow.setMenu(null);
    previewWindow.loadFile(path.join(__dirname, 'customer-display', 'customer.html'),
      { query: { preview: '1' } });
    previewWindow.webContents.on('did-finish-load', () => ponerAlDia(previewWindow));
    previewWindow.on('closed', () => {
      previewWindow = null;
      try { mainWindow && mainWindow.webContents.send('customer-display:preview-closed'); } catch { /* noop */ }
    });
    return { ok: true };
  } catch (e) {
    console.error('openCustomerPreview:', e);
    return { ok: false, error: e.message };
  }
}

function closeCustomerPreview() {
  try {
    if (previewWindow && !previewWindow.isDestroyed()) previewWindow.close();
    previewWindow = null;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function closeCustomerDisplay() {
  try {
    if (customerWindow && !customerWindow.isDestroyed()) customerWindow.close();
    customerWindow = null;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Se llama al arrancar el POS: abre la pantalla si esta habilitada en la config.
function autoOpenCustomerDisplay() {
  try {
    const cfg = loadDeviceConfig();
    const cd = cfg.customerDisplay || {};
    if (!cd.enabled) return;
    // Al arrancar, nunca sobre la caja: sin segundo monitor, no se abre.
    if (esMonitorPrincipal(pickDisplay(cd.displayId ?? null)) && !pantallaEnPrincipalPermitida()) {
      console.log('[pantalla cliente] sin segundo monitor: no se abre al arrancar');
      return;
    }
    openCustomerDisplay(cd.displayId ?? null);
  } catch (e) { console.error('autoOpenCustomerDisplay:', e); }
}

ipcMain.handle('customer-display:list-monitors', async () => listMonitors());
ipcMain.handle('customer-display:open', async (_e, displayId = null) => openCustomerDisplay(displayId));
ipcMain.handle('customer-display:close', async () => closeCustomerDisplay());
/**
 * El cobro de un pedido de mostrador lleva su numero, el nombre del cliente
 * (si la venta tiene) y un QR hacia el tablero general de pedidos. La caja
 * manda lo que su carrito sabe; la direccion del Local Host se lee aqui y a
 * la pantalla del cliente llega el QR ya hecho imagen: esa pantalla no
 * consulta nada. Sin Local Host vigente, va el pedido sin QR.
 * Ver local-host/qr-pantalla-cliente.js.
 */
async function conSeguimiento(state) {
  const p = state?.mode === 'checkout' ? state.pedido : null;
  if (!p) return state;
  const { pedidoParaPantallaCliente, nombreParaPantallaCliente } = require('./local-host/qr-pantalla-cliente');
  try {
    const pedido = await pedidoParaPantallaCliente({ pool: () => poolPromise, sql, QRCode: require('qrcode'), pedido: p });
    return { ...state, pedido };
  } catch (e) {
    console.warn('[pantalla cliente] pedido:', e?.message);
    const n = Number(p.numero);
    return { ...state, pedido: Number.isInteger(n) && n > 0 ? { numero: n, cliente: nombreParaPantallaCliente(p.cliente), qr: null } : null };
  }
}

ipcMain.handle('customer-display:state', async (_e, state) => { pushCustomerState(await conSeguimiento(state)); return { ok: true }; });

/**
 * La marca de la pantalla de cliente (hueco `pantallaCliente` del addon).
 *
 * La manda la ventana principal al arrancar. Se guarda ya limpia y viaja con
 * `customer:get-business`; si la pantalla ya estaba abierta, se le empuja.
 */
const { limpiarMarcaPantalla, baseDeAssets } = require('./customer-display/marca');
let marcaPantallaCliente = null;
ipcMain.handle('customer-display:marca', async (_e, marca) => {
  const { base, baseVideo } = baseDeAssets({
    desdeBundle: !isDev || process.env.WYBIX_UI_DIST === '1',
    dirElectron: __dirname,
    existe: (p) => { try { return fs.existsSync(p); } catch { return false; } },
  });
  marcaPantallaCliente = limpiarMarcaPantalla(marca, base, baseVideo);
  for (const w of [customerWindow, previewWindow]) {
    try { if (w && !w.isDestroyed()) w.webContents.send('customer:marca', marcaPantallaCliente); } catch { /* noop */ }
  }
  return { ok: true, video: !!marcaPantallaCliente?.videoReposo };
});

/**
 * El sonido del video de espera, por caja.
 *
 * Arranca en SILENCIO: un video que suena solo al encender la caja es una
 * sorpresa en el mostrador. Quien cobra lo activa o lo apaga con un boton
 * de la barra (Touch y Retail) y la decision se queda en esta maquina
 * (userData/pantalla-cliente.json), no en la base: es del equipo, no del
 * negocio.
 */
const rutaSonidoCliente = () => path.join(app.getPath('userData'), 'pantalla-cliente.json');
/* Se lee al primer uso, no al cargar el modulo: la carpeta de datos puede
   cambiar con la empresa activa. */
let sonidoLeido = null;
function sonidoCliente() {
  if (sonidoLeido === null) {
    try { sonidoLeido = JSON.parse(fs.readFileSync(rutaSonidoCliente(), 'utf8')).sonido === true; } catch { sonidoLeido = false; }
  }
  return sonidoLeido;
}
ipcMain.handle('customer-display:sonido', async (_e, valor) => {
  if (typeof valor === 'boolean' && valor !== sonidoCliente()) {
    sonidoLeido = valor;
    try { fs.writeFileSync(rutaSonidoCliente(), JSON.stringify({ sonido: valor })); } catch { /* sigue valiendo en memoria */ }
    for (const w of [customerWindow, previewWindow]) {
      try { if (w && !w.isDestroyed()) w.webContents.send('customer:sonido', valor); } catch { /* noop */ }
    }
  }
  // `video`: si la marca trae video de espera. Sin video el boton no sale.
  return { ok: true, sonido: sonidoCliente(), video: !!marcaPantallaCliente?.videoReposo };
});
ipcMain.handle('customer-display:status', async () => ({
  open: !!(customerWindow && !customerWindow.isDestroyed()),
  preview: !!(previewWindow && !previewWindow.isDestroyed()),
}));
// La misma pantalla en una ventana normal: para configurar y probar sin
// depender de que haya un segundo monitor conectado.
/**
 * Lo que el cliente pulso en SU pantalla, de vuelta al POS.
 *
 * La pantalla de cliente no habla con SQL ni sabe de premios: presenta y
 * recoge la intencion. Quien la convierte en una jugada -y quien recibe el
 * veredicto del servidor- es la ventana principal.
 */
ipcMain.handle('customer:action', async (_e, accion = {}) => {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('customer-display:action', accion);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});
ipcMain.handle('customer-display:preview-open', async () => openCustomerPreview());
ipcMain.handle('customer-display:preview-close', async () => closeCustomerPreview());
/**
 * La identidad del NEGOCIO para la pantalla de cliente.
 *
 * Devuelve nombre, logo y mensaje. El logo es el MISMO archivo que encabeza
 * el ticket (`ticketLogoUrl`), no uno aparte: son la misma marca y pedirle al
 * negocio que la suba dos veces garantiza que un dia no coincidan.
 *
 * La pantalla que ve el cliente es el escaparate del comercio, no el nuestro.
 * Antes mostraba el isotipo de Wybix como identidad principal, que es
 * exactamente el error que ya se corrigio en el ticket cuando imprimia la
 * marca de otro cliente.
 */
ipcMain.handle('customer:get-business', async () => {
  try {
    const cfg = await ensureBusinessConfig();
    /* Lo que se puede ganar HOY, para que la pantalla de espera tenga algo
       que ofrecer. Sin esto solo podria saludar, y una pantalla que siempre
       dice lo mismo deja de mirarse. */
    let premios = [];
    let campana = null;
    if (cfg?.loyalty_enabled) {
      try {
        const pool = await poolPromise;
        const r = await pool.request().execute('sp_loyalty_catalog');
        const [campanas = [], recompensas = []] = r.recordsets || [];
        const activas = campanas.filter(c => c.active);
        campana = activas.length ? activas[0].name : null;
        premios = recompensas.filter(x => x.active).slice(0, 4).map(x => x.name);
      } catch { /* la pantalla de espera nunca puede tumbar nada */ }
    }
    return {
      name: cfg?.business_name || cfg?.businessName || '',
      logoUrl: ticketLogoUrl(),
      mensaje: cfg?.ticket_footer || '',
      premios,
      campana,
      marca: marcaPantallaCliente,
      sonido: sonidoCliente(),
    };
  } catch {
    return { name: '', logoUrl: null, mensaje: '', marca: marcaPantallaCliente, sonido: sonidoCliente() };
  }
});

// ============================================================
//  MODULOS OPCIONALES — Pago de servicios / recargas (TAECEL, etc.)
// ============================================================
function getServicesConfigPath() {
  return ambito.ruta('services-config.json');
}
function loadServicesConfig() {
  try {
    const p = getServicesConfigPath();
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { console.error('services-config.json:', e); }
  return { provider: null, enabled: false, credentials: {} };
}
function saveServicesConfig(cfg) {
  fs.writeFileSync(getServicesConfigPath(), JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

// Estado del modulo (sin exponer las credenciales secretas al render)
ipcMain.handle('services:get-config', async () => {
  try {
    const c = loadServicesConfig();
    return {
      success: true,
      data: {
        provider: c.provider || null,
        enabled: !!c.enabled,
        hasCredentials: !!(c.credentials && Object.keys(c.credentials).length)
      }
    };
  } catch (e) { return { success: false, error: e.message }; }
});

// Valida las credenciales contra el proveedor antes de habilitar el modulo.
ipcMain.handle('services:validate', async (_e, payload = {}) => {
  try {
    const provider = payload.provider;
    const credentials = payload.credentials || {};
    if (provider !== 'taecel') return { ok: false, error: 'Proveedor no soportado por ahora.' };

    // ============================================================
    //  PUNTO DE INTEGRACION TAECEL
    //  Aqui va la llamada real a TAECEL (p. ej. "consultar saldo")
    //  para validar las credenciales del alta. Requiere los
    //  endpoints/credenciales reales del portal de TAECEL.
    //  Referencia: taecel.com (WebService).
    // ============================================================
    if (!credentials.key || !credentials.nip) {
      return { ok: false, error: 'Faltan credenciales: Key y NIP de TAECEL.' };
    }
    // Validacion basica de formato hasta conectar el WebService real.
    return { ok: true, saldo: null, pendingApi: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('services:set-config', sesion.proteger('services:set-config', async (_e, cfg = {}) => {
  try {
    const current = loadServicesConfig();
    const merged = {
      ...current, ...cfg,
      credentials: { ...(current.credentials || {}), ...(cfg.credentials || {}) }
    };
    saveServicesConfig(merged);
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('services:clear', sesion.proteger('services:clear', async () => {
  try {
    saveServicesConfig({ provider: null, enabled: false, credentials: {} });
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}));

// Ejecuta una operacion (recarga / pago de servicio). Pendiente de conectar TAECEL.
ipcMain.handle('services:operate', sesion.proteger('services:operate', async (_e, op = {}) => {
  try {
    const c = loadServicesConfig();
    if (!c.enabled || c.provider !== 'taecel') return { ok: false, error: 'El modulo no esta configurado.' };
    // === PUNTO DE INTEGRACION TAECEL: aqui va la recarga/pago real ===
    return { ok: false, pendingApi: true, error: 'Conecta tu cuenta TAECEL para operar (falta la API real).' };
  } catch (e) { return { ok: false, error: e.message }; }
}));

// ============================================================
//  BLINDAJE / SEGURIDAD (anti robo hormiga)
// ============================================================
/**
 * «¿Otra persona autoriza esto?», que no es «¿puede quien está operando?».
 *
 * La primera es presencial: alguien DISTINTO teclea sus credenciales delante
 * de la caja. La segunda es silenciosa y la resuelve la sesión. Las dos
 * comparten la misma definición de quién puede —el mismo paquete— y por eso
 * no hay dos sistemas de permisos conviviendo.
 *
 * SE EXIGE UN PAQUETE, NO UN ROL
 * ------------------------------
 * El procedimiento ya no filtra por `rol IN ('admin','supervisor')`: valida
 * credenciales y devuelve quién es. Quién puede autorizar lo decide aquí el
 * catálogo, así que el día que exista un rol nuevo no hay que tocar SQL.
 *
 * QUEDAN LAS DOS IDENTIDADES
 * --------------------------
 * Una autorización presencial sin el nombre de quien opera no sirve de nada:
 * el registro diría que el encargado hizo la devolución, cuando lo que hizo
 * fue permitirla. `performed_by` sale de la sesión de esta ventana —no del
 * renderer— y `authorized_by` de las credenciales recién tecleadas. Si
 * resultan ser la misma persona se rechaza: eso no es autorización presencial,
 * es alguien saltándose el control con su propia contraseña.
 */
/*
 * AUTORIZAR UNA OPERACIÓN: contraseña o PIN de quien autoriza.
 *
 * Fase 1: además de validar, EMITE un comprobante de un solo uso (ver
 * `seguridad/reautenticacion.js`). La operación o la bitácora lo consumen y de
 * ahí sale `authorized_by`; el número que devolvemos al renderer es solo para
 * pintar el nombre, ya no es autoridad.
 *
 *   { usuario, password, canal }       como siempre
 *   { userId | usuario, pin, canal }   con el PIN personal
 *   { reautenticar: true, pin, canal } el propio actor confirma con SU PIN una
 *                                      operación que su rol ya le permite (p. ej.
 *                                      un encargado cerrando el turno de otro)
 */
ipcMain.handle('security:authorize', async (evento, p = {}) => {
  try {
    const canal = String(p.canal || '');
    const exigido = canales.autorizaPara(canal);

    /* Quién opera sale de la sesión de la ventana. Si nadie inició sesión no
       hay nada que autorizar: la operación ni siquiera debería haber llegado. */
    const actor = sesion.de(evento?.sender?.id);
    if (!actor) return { ok: false, error: sesion.MENSAJES.SIN_SESION };

    const pool = await poolPromise;
    let row = null, via = null;

    if (p.pin != null && String(p.pin) !== '') {
      let uid = p.reautenticar ? actor.userId : Number(p.userId) || null;
      if (!uid && p.usuario) {
        const u = await pool.request().input('u', sql.NVarChar(50), String(p.usuario).trim())
          .query('SELECT id FROM dbo.users WHERE usuario = @u AND active = 1;');
        uid = u.recordset?.[0]?.id ?? null;
      }
      const v = uid ? await pinPos.verificar(uid, String(p.pin)) : { ok: false, error: 'PIN incorrecto.' };
      if (!v.ok) return { ok: false, error: v.error, bloqueado: !!v.bloqueado };
      row = { id: v.usuario.id, usuario: v.usuario.usuario, rol: v.usuario.rol };
      via = p.reautenticar ? 'PIN_PROPIO' : 'PIN';
    } else {
      const r = await pool.request()
        .input('usuario', sql.NVarChar(50), String(p.usuario || '').trim())
        .query('SELECT id, usuario, rol, password_hash FROM dbo.users WHERE usuario = @usuario AND active = 1;');
      const f = r.recordset?.[0];
      const v = f ? contrasenas.verificar(String(p.password || ''), f.password_hash) : { ok: false };
      if (!v.ok) return { ok: false, error: 'Usuario o contraseña incorrectos.' };
      if (v.rehash) await guardarHashNuevo(pool, f.id, String(p.password || ''));
      row = { id: f.id, usuario: f.usuario, rol: f.rol };
      via = 'PASSWORD';
    }

    const esElMismo = Number(row.id) === Number(actor.userId);
    if (esElMismo && !p.reautenticar) {
      return { ok: false, error: 'La autorización tiene que darla otra persona.' };
    }
    if (!permisos.permisosDeUsuario(row.rol, await extrasDe(pool, row.id)).has(exigido)) {
      return { ok: false, error: esElMismo
        ? 'Tu usuario no puede autorizar esta operación.'
        : 'Ese usuario no puede autorizar esta operación.' };
    }

    const comprobante = reautenticacion.emitir({
      webContentsId: evento.sender.id, actorId: actor.userId,
      autorizadorId: row.id, autorizadorUsuario: row.usuario, autorizadorRol: row.rol,
      canal, via,
    });

    return {
      ok: true,
      userId: row.id, name: row.usuario, rol: row.rol,
      rolEtiqueta: permisos.etiquetaDeRol(row.rol),
      performedBy: actor.userId, performedByName: actor.usuario,
      authorizedBy: row.id, authorizedByName: row.usuario,
      /* Lo único que vale como autorización: se gasta al usarse. */
      autorizacion: comprobante.token, expira: comprobante.expira, via,
    };
  } catch (e) { return { ok: false, error: e.message }; }
});

/* Quiénes pueden autorizar una operación con su PIN: solo nombres, para que la
   pantalla ofrezca la lista. No expone nada más. */
ipcMain.handle('security:autorizadores', async (evento, p = {}) => {
  try {
    if (!sesion.de(evento?.sender?.id)) return { ok: false, error: sesion.MENSAJES.SIN_SESION };
    const exigido = canales.autorizaPara(String(p.canal || ''));
    const pool = await poolPromise;
    const r = await pool.request().query(`
      SELECT u.id, u.usuario, u.rol
        FROM dbo.users u
        JOIN dbo.trabajadores_acceso a ON a.user_id = u.id
       WHERE u.active = 1 AND a.pin_hash IS NOT NULL AND a.revocado_en IS NULL
       ORDER BY u.usuario;`);
    const filas = r.recordset || [];
    for (const u of filas) u.extras = await extrasDe(pool, u.id);
    const data = filas
      .filter(u => permisos.permisosDeUsuario(u.rol, u.extras).has(exigido))
      .map(u => ({ id: u.id, usuario: u.usuario, rolEtiqueta: permisos.etiquetaDeRol(u.rol) }));
    return { ok: true, data };
  } catch (e) { return { ok: false, error: e.message }; }
});

/** 0056: los paquetes extra de una persona (user_permissions). Sin la tabla
    (una base que aun no migra) no hay extras: nunca un error de inicio de sesion. */
async function extrasDe(pool, userId) {
  try {
    const r = await pool.request().input('id', sql.Int, userId)
      .query("IF OBJECT_ID('dbo.user_permissions','U') IS NOT NULL SELECT permiso FROM dbo.user_permissions WHERE user_id = @id");
    return (r.recordset || []).map((x) => x.permiso);
  } catch { return []; }
}

/** Guarda el hash scrypt de una contraseña que acaba de verificarse con el formato legado. */
async function guardarHashNuevo(pool, userId, contrasena) {
  try {
    await pool.request().input('id', sql.Int, userId).input('h', sql.NVarChar(255), contrasenas.hashear(contrasena))
      .query('UPDATE dbo.users SET password_hash = @h WHERE id = @id;');
  } catch (e) {
    /* No impide entrar: se reintenta en el siguiente inicio de sesión. */
    console.error('[AUTH] No se pudo migrar el hash de un usuario:', e.message);
  }
}

// Eventos que disparan una alerta EN VIVO (además de quedar en la bitácora)
const CRITICOS_ALERTA = {
  // Roles v2: lo que el Operador hace con autorizacion, y lo vigilado del catalogo.
  CASH_OUT_AUTHORIZED: 'Retiro de efectivo',
  EXPENSE_AUTHORIZED: 'Egreso registrado',
  STOCK_ADJUST_AUTHORIZED: 'Ajuste de existencias',
  PRICE_DROP: 'Precio rebajado',
  PROMO_CHANGED: 'Promoción modificada',
  PROMO_AUTHORIZED: 'Promoción fuera de límite autorizada',
  REFUND: 'Devolución en caja',
  DEVOLUCION: 'Devolución en caja',
  VOID: 'Venta anulada',
  ANULADA: 'Venta anulada',
  DRAWER_NO_SALE: 'Cajón abierto sin venta',
  DELETE: 'Producto eliminado del ticket',
  ELIMINADO: 'Producto eliminado del ticket',
  /* Quien apaga las aprobaciones cambia quien puede sacar dinero: el dueño se entera al momento. */
  APPROVALS_DISABLED: 'Se apagaron las aprobaciones',
  APPROVALS_ENABLED: 'Se encendieron las aprobaciones'
};

/* Roles v2: ¿se piden aprobaciones (PIN o app del dueño) para retiros,
   egresos, devoluciones, ajustes, compras y cajón sin venta?

   Lo decide el NEGOCIO desde el dock (Más > Aprobaciones): un Encargado o el
   Administrador lo enciende o lo apaga, y queda en dbo.business_modules con
   la clave APROBACIONES -la base, para que todas las cajas obedezcan lo
   mismo-. Mientras nadie lo haya tocado manda el addon del cliente
   (custom-addons/<id>/manifest.json -> ajustes.aprobaciones); sin addon, si.

   Las comprobaciones son sincronas, asi que se lee de una copia que se
   refresca sola cada pocos segundos: un cambio hecho en otra caja llega
   aqui en ese plazo. */
const AJUSTES_ADDON = (() => { try { return require('./addon.generated.json').ajustes || {}; } catch { return {}; } })();
const CLAVE_APROBACIONES = 'APROBACIONES';
const TTL_APROBACIONES_MS = 5000;
let politicaAprobaciones = { valor: null, leidoEn: 0, leyendo: null };
ciclo.registrarMemoria('aprobaciones', () => { politicaAprobaciones = { valor: null, leidoEn: 0, leyendo: null }; });

function aprobacionesPorOmision() { return AJUSTES_ADDON.aprobaciones !== false; }

/* Modulos que el addon del cliente pide encendidos DE ARRANQUE (p. ej.
   `ajustes.ventaSuelta: true`). Solo si el negocio nunca lo decidio: sin fila
   en business_modules se enciende una vez; si ya hay fila -lo encendio o lo
   apago alguien en Aplicaciones- manda esa decision y no se toca. */
const MODULOS_DE_ARRANQUE = { ventaSuelta: 'venta-suelta' };

async function encenderModulosDeArranque(pool) {
  const pedidos = Object.entries(MODULOS_DE_ARRANQUE)
    .filter(([ajuste]) => AJUSTES_ADDON[ajuste] === true).map(([, clave]) => clave);
  if (!pedidos.length) return;
  try {
    const r = await pool.request().execute('sp_get_business_modules');
    const decididos = new Set((r.recordset || []).map(f => String(f.module_key)));
    for (const clave of pedidos.filter(c => !decididos.has(c))) {
      await pool.request()
        .input('module_key', sql.NVarChar(40), clave)
        .input('enabled', sql.Bit, 1)
        .input('user_id', sql.Int, null)
        .execute('sp_set_business_module');
      console.log(`[ADDON] modulo ${clave} encendido de arranque.`);
    }
  } catch (e) {
    // Un fallo aqui no impide vender: el modulo se puede encender a mano.
    console.error('[ADDON] modulos de arranque:', e.message);
  }
}

async function leerPoliticaAprobaciones() {
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_get_business_modules');
    const fila = (r.recordset || []).find(f => String(f.module_key) === CLAVE_APROBACIONES);
    politicaAprobaciones = { valor: fila ? (fila.enabled === true || fila.enabled === 1) : null, leidoEn: Date.now(), leyendo: null };
  } catch {
    politicaAprobaciones = { ...politicaAprobaciones, leidoEn: Date.now(), leyendo: null };
  }
  return politicaAprobaciones.valor;
}

function aprobacionesActivas() {
  const p = politicaAprobaciones;
  if (Date.now() - p.leidoEn > TTL_APROBACIONES_MS && !p.leyendo) {
    politicaAprobaciones.leyendo = leerPoliticaAprobaciones();
  }
  return p.valor ?? aprobacionesPorOmision();
}

/** Lo que el dock enseña: si se piden, y si lo decidio el negocio o el addon. */
async function estadoAprobaciones() {
  const valor = await leerPoliticaAprobaciones();
  return { activas: valor ?? aprobacionesPorOmision(), origen: valor == null ? 'PREDETERMINADO' : 'NEGOCIO', predeterminado: aprobacionesPorOmision() };
}

ipcMain.handle('aprobaciones:politica', sesion.proteger('aprobaciones:politica', async () => {
  try { return { success: true, data: await estadoAprobaciones() }; }
  catch (e) { return { success: false, error: e.message }; }
}));

/* Encender o apagar las aprobaciones. Lo hace un Encargado o el
   Administrador (el canal exige VENTAS_SUPERVISAR) y queda en bitácora con
   quién fue: apagarlas cambia quién puede sacar dinero del cajón. */
ipcMain.handle('aprobaciones:politica-cambiar', sesion.proteger('aprobaciones:politica-cambiar', async (_e, p = {}, ses) => {
  try {
    if (typeof p.activas !== 'boolean') return { success: false, error: 'Indica si se piden aprobaciones.' };
    const actor = sesion.actorDe(ses);
    const pool = await poolPromise;
    await pool.request()
      .input('module_key', sql.NVarChar(40), CLAVE_APROBACIONES)
      .input('enabled', sql.Bit, p.activas ? 1 : 0)
      .input('user_id', sql.Int, actor)
      .execute('sp_set_business_module');
    await registrarEventoSeguridad({
      userId: actor, autorizadoPor: actor,
      tipo: p.activas ? 'APPROVALS_ENABLED' : 'APPROVALS_DISABLED',
      detalle: p.activas ? 'Se encendieron las aprobaciones' : 'Se apagaron las aprobaciones',
    });
    return { success: true, data: await estadoAprobaciones() };
  } catch (e) { return { success: false, error: e.message }; }
}));

/** Roles v2: ultimo cobro por ventana, para abrir el cajon "al cobrar" sin pedir PIN. */
const ultimoCobro = new Map();

/**
 * Roles v2 · AUTORIZACION DENTRO DEL CANAL. Para operaciones que la persona SI
 * puede hacer en general, pero que esta vez se pasan de la raya (abrir el
 * cajon sin venta, cambiar existencias desde la ficha, una promocion de mas
 * del 30%). Gasta el comprobante de `payload.autorizacion` o devuelve null.
 */
function autorizacionEnCanal(evento, ses, payload, canal) {
  const token = payload && typeof payload === 'object' ? payload.autorizacion : null;
  if (!token || !ses) return null;
  return reautenticacion.consumir(String(token), { webContentsId: evento.sender.id, actorId: ses.userId, canal });
}

/** La respuesta que hace que la caja pida PIN o la aprobacion del dueno. */
function pideAutorizacion(canal, error, detalle = null) {
  const ap = canales.aprobable(canal);
  return { success: false, ok: false, motivo: 'REQUIERE_AUTORIZACION', requiereAutorizacion: true, aprobable: true,
           canal, accion: ap?.accion, error, detalle };
}

/**
 * ROLES V2 · Bitacora de una operacion aprobable que ya corrio (la llama
 * `sesion.proteger` por `deps.registrar`). Nunca lanza: la bitacora no frena
 * la operacion que ya se hizo.
 */
async function registrarAutorizacion(e) {
  const c = e.autorizador || {};
  const p = e.payload && typeof e.payload === 'object' ? e.payload : {};
  const monto = [p.amount, p.monto, p.total, p.refundAmount].map(Number).find(n => Number.isFinite(n) && n > 0) ?? null;
  const quien = c.via === 'SIN_APROBACION' ? 'sin autorización (aprobaciones apagadas)'
    : c.via === 'APP' ? `aprobado desde la app por ${c.autorizadorUsuario || 'el dueño'}`
    : c.via === 'PROPIO' ? 'sin autorización (tiene el permiso)'
    : `autorizó ${c.autorizadorUsuario || 'un encargado'}${c.via ? ' · ' + c.via : ''}`;
  const nota = p.note || p.nota || p.concepto || p.reason || '';
  const detalle = `${e.canal} · ${quien}${nota ? ' · ' + String(nota).slice(0, 120) : ''}`.slice(0, 400);
  await registrarEventoSeguridad({ userId: e.userId, autorizadoPor: c.via === 'APP' ? null : Number(c.autorizadorId) || null,
    tipo: e.evento, monto, detalle, alertar: c.via !== 'PROPIO' || e.evento === 'DRAWER_NO_SALE' || e.evento === 'REFUND' });
}

/** Una fila de security_events y, si el tipo es critico, el aviso al dueno. */
async function registrarEventoSeguridad({ userId = null, autorizadoPor = null, tipo, monto = null, detalle = null, venta = null, alertar = true }) {
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('user_id', sql.Int, userId)
      .input('authorized_by', sql.Int, autorizadoPor)
      .input('register_id', sql.Int, loadDeviceConfig()?.register?.id ?? null)
      .input('event_type', sql.NVarChar(40), String(tipo || 'OTHER'))
      .input('amount', sql.Decimal(18, 2), monto)
      .input('detail', sql.NVarChar(400), detalle)
      .input('sale_id', sql.Int, venta)
      .execute('sp_log_security_event');
  } catch (err) { console.warn('[SEGURIDAD] no se registro', tipo, err?.message); }
  const titulo = CRITICOS_ALERTA[String(tipo || '').toUpperCase()];
  if (alertar && titulo) {
    const m = monto != null ? ` ($${Number(monto).toFixed(2)})` : '';
    cloudSync.crearAlertaInmediata(String(tipo), titulo, `${titulo}${m}${detalle ? ' — ' + detalle : ''}`).catch(() => {});
  }
}

/*
 * BITÁCORA DE SEGURIDAD.
 *
 * Sigue abierta (registrar no puede fallar por permisos), pero ya no cree lo
 * que dice el renderer sobre QUIÉN:
 *   user_id        la sesión de la ventana;
 *   authorized_by  el comprobante de `security:authorize`, que se gasta aquí.
 *                  Sin comprobante, solo si quien opera ya tiene el paquete de
 *                  la operación (se autorizó a sí mismo con su rol); si no, NULL.
 */
ipcMain.handle('security:log', async (evento, p = {}) => {
  try {
    const s = sesion.de(evento?.sender?.id);
    const actorId = s ? Number(s.userId) : null;
    let autorizadoPor = null;
    if (p.autorizacion && actorId) {
      const c = reautenticacion.consumir(String(p.autorizacion), {
        webContentsId: evento?.sender?.id, actorId, canal: p.canal ? String(p.canal) : undefined,
      });
      autorizadoPor = c ? Number(c.autorizadorId) : null;
    } else if (s && p.canal && s.permisos.has(canales.autorizaPara(String(p.canal)))) {
      autorizadoPor = actorId;
    }
    const pool = await poolPromise;
    await pool.request()
      .input('user_id', sql.Int, actorId)
      .input('authorized_by', sql.Int, autorizadoPor)
      .input('register_id', sql.Int, p.registerId ?? null)
      .input('event_type', sql.NVarChar(40), String(p.eventType || 'OTHER'))
      .input('amount', sql.Decimal(18, 2), p.amount ?? null)
      .input('detail', sql.NVarChar(400), p.detail ?? null)
      .input('sale_id', sql.Int, p.saleId ?? null)
      .execute('sp_log_security_event');

    // Alerta en vivo para eventos críticos (robo hormiga): sin esperar los 5 min.
    const et = String(p.eventType || '').toUpperCase();
    const titulo = CRITICOS_ALERTA[et];
    if (titulo) {
      const monto = (p.amount != null) ? ` ($${Number(p.amount).toFixed(2)})` : '';
      const quien = p.detail ? ` — ${p.detail}` : '';
      cloudSync.crearAlertaInmediata(et, titulo, `${titulo}${monto}${quien}`).catch(() => {});
    }
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});

/* Roles v2 · CIERRE DEL DÍA: ventas, cortes de todas las cajas, salidas,
   promociones por cajero y autorizaciones, de un día (hoy por omisión). */
ipcMain.handle('reportes:cierre-dia', sesion.proteger('reportes:cierre-dia', async (_e, p = {}) => {
  try {
    const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(p.fecha || '')) ? String(p.fecha) : null;
    const pool = await poolPromise;
    const r = await pool.request().input('fecha', sql.Date, fecha).execute('sp_day_close_report');
    const [resumen, pagos, cortes, salidas, promociones, eventos, ventas, produccion = [], mermas = []] = r.recordsets;
    return { success: true, data: { resumen: resumen?.[0] ?? null, pagos, cortes, salidas, promociones, eventos, ventas, produccion, mermas } };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('security:by-cashier', sesion.proteger('security:by-cashier', async (_e, p = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('from', sql.Date, p.from ?? null).input('to', sql.Date, p.to ?? null)
      .execute('sp_security_by_cashier');
    return { success: true, data: r.recordset };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('security:risk', sesion.proteger('security:risk', async (_e, p = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('from', sql.Date, p.from ?? null).input('to', sql.Date, p.to ?? null)
      .execute('sp_cashier_risk');
    return { success: true, data: r.recordset };
  } catch (e) { return { success: false, error: e.message }; }
}));

function setupAutoUpdater(win) {
  if (isDev) {
    console.log('🔧 Modo desarrollo: Auto-updater desactivado');
    return;
  }

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  /* Build de cliente (custom-addons): solo se actualiza desde SU canal, para
     que nunca baje el Wybix general encima y pierda su personalizacion, ni otro
     cliente reciba la suya. Lo escribe scripts/addons.mjs; sin addon no existe. */
  const addon = (() => { try { return require('./addon.generated.json'); } catch { return null; } })();
  if (addon?.canal) {
    autoUpdater.channel = addon.canal;
    // Cambiar de canal activa la degradacion en electron-updater; aqui no.
    autoUpdater.allowDowngrade = false;
    console.log(`Actualizaciones del canal "${addon.canal}" (${addon.id})`);
  }

  setTimeout(() => {
    autoUpdater.checkForUpdates();
  }, 3000);

  updateCheckTimer = setInterval(() => {
    autoUpdater.checkForUpdates();
  }, 4 * 60 * 60 * 1000);

  autoUpdater.on('checking-for-update', () => {
    console.log('🔍 Buscando actualizaciones...');
    win.webContents.send('update-status', {
      type: 'checking',
      message: 'Buscando actualizaciones...'
    });
  });

  autoUpdater.on('update-available', (info) => {
    console.log('Actualización disponible:', info.version);
    win.webContents.send('update-status', {
      type: 'available',
      message: `Nueva versión ${info.version} disponible`,
      version: info.version
    });
  });

  autoUpdater.on('update-not-available', () => {
    console.log('Sistema actualizado');
    win.webContents.send('update-status', {
      type: 'not-available',
      message: 'El sistema está actualizado'
    });
  });

  autoUpdater.on('error', (err) => {
    console.error('Error en auto-updater:', err);
    /* Que el repositorio todavia no tenga versiones (un cliente con addon recien
       instalado, antes de su primera publicacion) o que el ultimo release no
       traiga el archivo de SU canal no es una falla de esta caja: no hay nada
       nuevo para ella. Se dice eso, no «Error al buscar actualizaciones». */
    const sinVersiones = ['ERR_UPDATER_NO_PUBLISHED_VERSIONS', 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND', 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'].includes(err?.code)
      || /No published versions|Cannot find .*\.yml|404/i.test(String(err?.message || ''));
    if (sinVersiones) {
      win.webContents.send('update-status', { type: 'not-available', message: 'El sistema está actualizado' });
      return;
    }
    win.webContents.send('update-status', {
      type: 'error',
      message: 'No se pudo buscar actualizaciones. Revisa la conexión a Internet.',
      error: err.message
    });
  });

  autoUpdater.on('download-progress', (progressObj) => {
    const msg = `Descargando: ${progressObj.percent.toFixed(2)}%`;
    console.log(msg);
    win.webContents.send('update-status', {
      type: 'downloading',
      message: msg,
      percent: progressObj.percent
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    console.log('Actualización descargada');
    win.webContents.send('update-status', {
      type: 'downloaded',
      message: 'Actualización lista para instalar',
      version: info.version
    });
  });
}

ipcMain.handle('download-update', sesion.proteger('download-update', async () => {
  try {
    await autoUpdater.downloadUpdate();
    return { success: true };
  } catch (err) {
    console.error('Error descargando actualización:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('install-update', sesion.proteger('install-update', () => {
  autoUpdater.quitAndInstall(false, true);
  return { success: true };
}));

ipcMain.handle('check-for-updates', async () => {
  try {
    const result = await autoUpdater.checkForUpdates();
    return { success: true, updateInfo: result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

function toDateOrNull(value, endOfDay = false) {
  if (!value) return null;
  const d = (value instanceof Date) ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  if (endOfDay) {
    d.setHours(23, 59, 59, 0);
  } else {
    d.setHours(0, 0, 0, 0);
  }
  return d;
}

/**
 * Carga la interfaz desde su entrada. Se usa al abrir la ventana y al cambiar
 * de empresa: el router de Angular usa rutas con path sobre `file://`, así
 * que `reload()` pediría `.../browser/dashboard/inicio`, un archivo que no
 * existe, y la ventana quedaría en blanco.
 */
function cargarInterfaz(contenido) {
  const desdeBundle = !isDev || process.env.WYBIX_UI_DIST === '1';
  if (desdeBundle) return contenido.loadFile(path.join(__dirname, '../dist/filtros_lubs_rios/browser/index.html'));
  return contenido.loadURL('http://localhost:4200');
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1920,
    height: 1080,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,  
      sandbox: false,       
      enableRemoteModule: false
    }
  });

  /* En desarrollo la interfaz viene del servidor de Angular, que recompila al
     guardar. Empaquetada, del bundle que viaja dentro de la aplicacion.

     `WYBIX_UI_DIST` fuerza el bundle con un proceso principal sin empaquetar.
     Lo usan las pruebas de extremo a extremo: levantar `ng serve` solo para
     ellas anadiria un minuto largo a cada ejecucion y una fuente de fallos
     -el puerto ocupado, la recompilacion a medias- que no tiene nada que ver
     con lo que se esta probando. */
  cargarInterfaz(win.webContents);

  setupAutoUpdater(win);
  startSerialScanner(win, { path: 'COM3', baudRate: 9600 });
  return win;
}


async function ensureBusinessConfig() {
  if (businessConfig) return businessConfig;  
  const pool = await poolPromise;
  const result = await pool.request().execute('sp_get_business_config');
  businessConfig = result.recordset[0] || null;

  return businessConfig;
}

app.on('window-all-closed', () => {
  if (updateCheckTimer) {
    clearInterval(updateCheckTimer);
  }
  if (process.platform !== 'darwin') app.quit();
});

/**
 * Soltar la caja al cerrar Wybix limpiamente.
 *
 * El arriendo caduca solo en cinco minutos, asi que esto no es lo que evita
 * que una caja quede bloqueada -de eso se encarga la caducidad-. Es lo que
 * hace que CAMBIAR de equipo sea inmediato en el caso normal: apago la caja
 * vieja, enciendo la nueva y la caja ya esta libre.
 *
 * `preventDefault` + `app.exit()` porque soltar es una llamada a SQL y
 * `before-quit` no espera promesas. El tiempo maximo se acota: nadie puede
 * quedarse con la ventana cerrada y el proceso vivo porque el servidor no
 * conteste.
 */
let soltandoCaja = false;
/* La voz de Wybix (Piper) corre en su propio proceso: se cierra con la app. */
app.on('will-quit', () => { try { require('./asistente/voz-piper').cerrar(); } catch { /* noop */ } });

app.on('before-quit', (e) => {
  if (soltandoCaja) return;
  const caja = cajaArrendada.instantanea();
  const conCaja = !!(caja.registerId && caja.vigente);
  /* El Local Host tambien suelta su arriendo: si algun dia se cambia la
     computadora principal, la nueva no espera a que caduque. */
  const conHost = localHost.instantanea().fase === 'ACTIVO';
  if (!conCaja && !conHost) return;

  soltandoCaja = true;
  e.preventDefault();
  if (conCaja) cajaArrendada.detener();

  const aTiempo = new Promise(r => setTimeout(r, 3000));
  Promise.race([
    Promise.allSettled([
      conCaja ? cajaArrendada.soltar('EQUIPO') : null,
      conHost ? localHost.detener() : null,
    ]),
    aTiempo,
  ])
    .catch(() => { /* cerrar no puede fallar por esto */ })
    .finally(() => app.exit(0));
});

ipcMain.handle('getConfig', async () => {
  const cfg = await ensureBusinessConfig();
  return cfg;
});

/**
 * Si la base a la que estamos conectados es una demostracion.
 *
 * La senal es de la BASE, no del build: `database_metadata.is_demo` lo escribe
 * la semilla del gestor y el producto normal no lo escribe jamas. Por eso este
 * handler vive aqui y no en electron/demo, que no viaja en el instalador
 * publico: si alguien apunta un Wybix normal a una base de demostracion, la
 * barra tiene que decirlo igual. Confundir una demo con datos reales es
 * exactamente lo que hay que evitar.
 *
 * Es de SOLO LECTURA y no habilita nada: saber que una base es demo no da
 * acceso a crearla, restablecerla ni borrarla.
 */
ipcMain.handle('app:es-demo', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(
      "SELECT clave, valor FROM dbo.database_metadata WHERE clave IN ('is_demo','demo_profile');");
    const m = {};
    for (const f of r.recordset || []) m[f.clave] = f.valor;
    return {
      success: true,
      demo: String(m.is_demo).toLowerCase() === 'true',
      perfil: m.demo_profile || null,
    };
  } catch {
    // Sin la tabla o sin conexion, no es una demo. Nunca lanza: es contexto.
    return { success: true, demo: false, perfil: null };
  }
});

// Guardar datos del negocio (Configuracion > Datos del negocio)
ipcMain.handle('update-business-config', sesion.proteger('update-business-config', async (_e, payload = {}) => {
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('business_name', sql.NVarChar(200), payload.business_name ?? null)
      .input('address',       sql.NVarChar(300), payload.address ?? null)
      .input('phone',         sql.NVarChar(50),  payload.phone ?? null)
      .input('rfc',           sql.NVarChar(50),  payload.rfc ?? null)
      .input('ticket_footer', sql.NVarChar(300), payload.ticket_footer ?? null)
      // Perfil del negocio (RETAIL | HOSPITALITY). NULL conserva el actual.
      .input('business_profile', sql.NVarChar(20), payload.business_profile ?? null)
      // Fidelizacion encendida. NULL -y no 0- cuando no viene: este mismo
      // handler atiende al panel de datos del negocio, que guarda sin
      // mencionarla. Mandar 0 ahi apagaria las campanas al cambiar el telefono.
      .input('loyalty_enabled', sql.Bit,
        payload.loyalty_enabled === undefined || payload.loyalty_enabled === null
          ? null : (payload.loyalty_enabled ? 1 : 0))
      .execute('sp_update_business_config');
    businessConfig = null; // invalida el cache para releer datos frescos
    return { success: true };
  } catch (e) {
    console.error('update-business-config:', e);
    return { success: false, error: e.message };
  }
}));

/* 0099 · Vender sin existencias, para todo el negocio. Cada producto puede
   decir otra cosa desde su ficha (sp-update-product). */
ipcMain.handle('config:vender-sin-existencias', sesion.proteger('config:vender-sin-existencias', async (_e, payload = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('enabled', sql.Bit, payload?.enabled ? 1 : 0)
      .execute('sp_set_sell_without_stock');
    businessConfig = null; // getConfig vuelve a leerlo
    return { success: true, enabled: !!r.recordset?.[0]?.sell_without_stock };
  } catch (e) {
    console.error('config:vender-sin-existencias:', e);
    return { success: false, error: e.message };
  }
}));

/** 0099 · La excepcion del producto: 'NEGOCIO' (NULL), 'SI' (1) o 'NO' (0). */
async function guardarVentaSinExistencias(pool, productId, valor) {
  if (valor === undefined) return;
  const bit = valor === 'SI' ? 1 : valor === 'NO' ? 0 : null;
  await pool.request()
    .input('product_id', sql.Int, productId)
    .input('valor', sql.Bit, bit)
    .execute('sp_set_product_sell_without_stock');
}

// Formas de pago (config local por caja)
function paymentsConfigPath() { return ambito.ruta('payments-config.json'); }
function defaultPayments() { return { efectivo: true, tarjeta: true, transferencia: true, credito: true, terminal_mp: true }; }
function loadPaymentsConfig() {
  try {
    const pp = paymentsConfigPath();
    if (fs.existsSync(pp)) return { ...defaultPayments(), ...JSON.parse(fs.readFileSync(pp, 'utf8')) };
  } catch { /* usa default */ }
  return defaultPayments();
}
ipcMain.handle('payments:get', async () => ({ success: true, data: loadPaymentsConfig() }));
ipcMain.handle('payments:set', sesion.proteger('payments:set', async (_e, cfg = {}) => {
  try {
    const merged = { ...loadPaymentsConfig(), ...cfg };
    fs.writeFileSync(paymentsConfigPath(), JSON.stringify(merged, null, 2), 'utf8');
    return { success: true, data: merged };
  } catch (e) {
    return { success: false, error: e.message };
  }
}));

// Version de la app (Configuracion > Actualizaciones)
ipcMain.handle('app:get-version', async () => {
  try { return { success: true, version: app.getVersion() }; }
  catch (e) { return { success: false, error: e.message }; }
});

/* ============================================================
   FASE CORE 0 — de donde saca la sesion lo que necesita.

   Se inyecta en vez de que `sesion.js` conozca SQL: asi el mecanismo se
   puede ejercitar entero sin Electron ni servidor, que es como estan
   escritas sus pruebas.
   ============================================================ */
/**
 * QUE INTERPRETACION DE LOS ROLES ENTIENDE ESTE BINARIO.
 *
 * Sube solo cuando cambia el SIGNIFICADO de un rol -permisos que entran o
 * salen de un paquete-, no cuando se anade una pantalla.
 *
 * MULTICAJA CON VERSIONES MEZCLADAS
 * ---------------------------------
 * Durante una actualizacion siempre hay un rato con cajas en dos versiones.
 * Lo que se decidio es lo minimo que evita el dano real, y nada mas:
 *
 *   ADMINISTRAR modulos exige una caja al dia. Una caja atrasada interpreta
 *   los paquetes con reglas viejas; si ademas pudiera reescribir la
 *   configuracion, la dejaria como la entiende ella y las demas verian otra
 *   cosa. Se le bloquea eso, y solo eso.
 *
 *   VENDER no se bloquea. Impedir cobrar a media manana porque la caja del
 *   fondo tiene la version de ayer es un dano mucho mayor que el que se
 *   intenta evitar, y ademas es el momento en que menos se puede actualizar.
 *
 *   La caja vieja sigue escribiendo `business_config` como siempre, y
 *   `sp_update_business_config` mantiene el registro al dia por ella. No hay
 *   sincronizacion bidireccional continua: cada procedimiento escribe la copia
 *   del otro y para ahi.
 */
const MODELO_SEGURIDAD = 1;

async function comprobarModeloDeSeguridad() {
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_get_security_state');
    const enBase = Number(r.recordset?.[0]?.security_model_version ?? MODELO_SEGURIDAD);
    if (enBase > MODELO_SEGURIDAD) {
      return {
        ok: false,
        enBase, enBinario: MODELO_SEGURIDAD,
        mensaje: 'Esta caja tiene una versión anterior de Wybix y no puede cambiar los ' +
                 'módulos del negocio. Puede seguir vendiendo con normalidad; para ' +
                 'administrar los módulos, actualízala.',
      };
    }
    return { ok: true, enBase, enBinario: MODELO_SEGURIDAD };
  } catch {
    /* Base anterior a la migracion: no existe el procedimiento todavia. Se
       deja pasar, que es exactamente el comportamiento de hoy. */
    return { ok: true, enBase: null, enBinario: MODELO_SEGURIDAD };
  }
}

ipcMain.handle('security:modelo', async () => comprobarModeloDeSeguridad());

/* La revision de seguridad es de la base: otra empresa empieza a contar de cero. */
ciclo.registrarMemoria('sesiones', () => sesion.invalidarRevision());
sesion.configurar({
  leerRevision: async () => {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_get_security_state');
    return r.recordset?.[0]?.security_revision ?? 1;
  },
  leerUsuario: async (userId) => {
    const pool = await poolPromise;
    const r = await pool.request().input('id', sql.Int, userId)
      .query('SELECT id, usuario, rol, active FROM dbo.users WHERE id = @id');
    const u = r.recordset?.[0] ?? null;
    if (u) u.extras = await extrasDe(pool, u.id);
    return u;
  },
  /* Las capacidades del NEGOCIO, con su propia cache. No viven en la sesion
     a proposito: apagar un modulo desde otra caja tiene que surtir efecto sin
     que nadie cierre sesion. */
  modulosActivos: async () => modulosActivos(),
  /* La licencia firmada (electron/licencia): lo que el negocio tiene derecho
     a usar. Local y sin red; `licencia` se crea mas abajo, antes de que
     llegue cualquier canal. */
  licencia: () => licenciaEmpresas.evaluador(),
  aprobacionesActivas: () => aprobacionesActivas(),
  registrar: (e) => {
    console.warn(`[ACCESO] ${e.tipo ?? ''} ${e.motivo} · canal=${e.canal ?? '-'} · permiso=${e.permiso ?? '-'} · ventana=${e.webContentsId}`);
    /* Un renderer que intenta operar como otro usuario queda en la bitácora:
       el intento ya no tiene efecto, pero alguien tiene que poder verlo. */
    /* Roles v2: una operacion aprobable que corrio. Queda con las DOS
       identidades -quien opero y quien autorizo (PIN, el mismo, o el dueno
       desde la app)- y, si es de las que vigila el dueno, le llega aviso. */
    if (e.tipo === 'AUTORIZADO') { registrarAutorizacion(e).catch(() => {}); return; }
    if (e.tipo === 'ACTOR_IGNORADO') {
      poolPromise.then(pool => pool.request()
        .input('u', sql.Int, e.userId ?? null)
        .input('d', sql.NVarChar(400), `canal ${e.canal}`)
        .query(`INSERT INTO dbo.security_events (datee, user_id, event_type, detail)
                VALUES (SYSDATETIME(), @u, N'ACTOR_IGNORADO', @d);`))
        .catch(() => {});
    }
  },
});

/* PIN personal en caja: la misma fila y el mismo scrypt que Local Host. */
const pinPos = crearPin({ sql, pool: () => poolPromise });
/* Contraseña olvidada: la persona la cambia con su PIN, sin nadie mas. */
const recuperarContrasena = require('./seguridad/recuperar').crearRecuperacion({ sql, pool: () => poolPromise, pin: pinPos, contrasenas });

/* La sesion muere con su ventana. Sin esto, el id de un webContents
   destruido podria reutilizarse y heredar permisos ajenos. */
app.on('web-contents-created', (_e, wc) => {
  wc.on('destroyed', () => sesion.cerrar(wc.id));
});

/* ---------------------------------------------- modulos activos del negocio
   Cache corta y comun. Se relee sola: no hace falta tiempo real para que una
   caja deje de permitir acciones de un modulo que se apago en otra. */
let modulosCache = { valor: null, leidoEn: 0 };
ciclo.registrarMemoria('modulos', () => { modulosCache = { valor: null, leidoEn: 0 }; });
const TTL_MODULOS_MS = 5000;

async function modulosActivos(forzar = false) {
  const ahora = Date.now();
  if (!forzar && modulosCache.valor && (ahora - modulosCache.leidoEn) < TTL_MODULOS_MS) {
    return modulosCache.valor;
  }
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_get_business_modules');
    const activos = new Set();
    for (const f of r.recordset || []) {
      if (f.enabled === true || f.enabled === 1) activos.add(String(f.module_key));
    }
    modulosCache = { valor: activos, leidoEn: ahora };
  } catch (e) {
    /* Sin registro todavia -base anterior a la migracion- no hay modulos
       encendidos por este camino. El dual-write mantiene las columnas
       antiguas al dia, asi que nadie pierde nada mientras tanto. */
    if (!modulosCache.valor) modulosCache = { valor: new Set(), leidoEn: ahora };
    else modulosCache.leidoEn = ahora;
  }
  return modulosCache.valor;
}

/** Quien opera esta ventana. Para que el renderer se repinte tras un F5. */
/**
 * Quien hay dentro de ESTA ventana, con los permisos al dia.
 *
 * `vigente` devuelve `{ sesion, fiable }` y no la sesion a secas, porque quien
 * autoriza necesita distinguir «la base dice que nada cambio» de «no pude
 * preguntarle». Aqui solo se pinta, asi que basta con la sesion —pero hay que
 * sacarla del sobre: pasarle el sobre entero a `retrato` reventaba al
 * recorrer unos permisos que no existian.
 */
ipcMain.handle('auth:sesion', async (event) => {
  const { sesion: s } = await sesion.vigente(event.sender.id);
  return { success: true, data: sesion.retrato(s) };
});

ipcMain.handle('auth:cerrar-sesion', async (event) => {
  sesion.cerrar(event.sender.id);
  return { success: true };
});

/* ------------------------------------------------- modulos del negocio
   Lectura abierta: saber si Fidelizacion esta encendida no es una accion
   sensible, y el menu lo necesita antes de que nadie pulse nada.
   Escritura, no: encender o apagar un modulo es configurar el negocio. */
ipcMain.handle('modules:list', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_get_business_modules');
    return { success: true, data: r.recordset ?? [] };
  } catch (e) { return { success: false, error: e.message, data: [] }; }
});

ipcMain.handle('modules:set', sesion.proteger('modules:set', async (_e, p = {}, s) => {
  try {
    const clave = String(p.moduleKey ?? '').trim();
    if (!clave) return { success: false, error: 'Falta el módulo.' };

    /* Estrategia A: administrar módulos exige una caja al día. Vender no. */
    const modelo = await comprobarModeloDeSeguridad();
    if (!modelo.ok) return { success: false, error: modelo.mensaje, motivo: 'VERSION_ATRASADA' };

    const pool = await poolPromise;
    const r = await pool.request()
      .input('module_key', sql.NVarChar(40), clave)
      .input('enabled', sql.Bit, p.enabled ? 1 : 0)
      .input('user_id', sql.Int, s?.userId ?? null)
      .execute('sp_set_business_module');
    modulosCache = { valor: null, leidoEn: 0 };   // que la proxima lectura sea fresca
    require('./ipc/salud').olvidarFarmacia();      // 0087: apagar Salud deja de pedir receta ya
    businessConfig = null;                        // el perfil pudo cambiar con hospitality
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) { return { success: false, error: e.message }; }
}));

/**
 * El catalogo de paquetes y el mapa de canales protegidos.
 *
 * El renderer lo usa para saber que ofrecer; la autoridad sigue siendo el
 * proceso principal. Sale del mismo sitio que la autorizacion, asi que la
 * interfaz y el backend no pueden contradecirse.
 */
ipcMain.handle('security:catalogo', async () => {
  return { success: true, data: {
    paquetes: permisos.PERMISOS,
    roles: permisos.ETIQUETAS,
    canales: canales.EXIGE,
    /* Que incluye cada rol, de la MISMA tabla con la que se autoriza: la
       pantalla "Usuarios y permisos" lo explica sin poder contradecirlo. */
    paquetesPorRol: Object.fromEntries(Object.keys(permisos.ROLES)
      .map(r => [r, [...permisos.permisosDeRol(r)]])),
  } };
});

ipcMain.handle('sp-iniciar-sesion', async (event, { usuario, contrasena }) => {
  try {
    const pool = await poolPromise;
    /* La contraseña se verifica AQUÍ y no en SQL: scrypt vive en Node. Un hash
       legado (SHA-256) que coincide se migra a scrypt en este mismo momento,
       así nadie tiene que cambiar su contraseña. `sp_login_user` se conserva
       para cajas con versiones anteriores, que no saben verificar scrypt. */
    const result = await pool.request()
      .input('username', sql.NVarChar(50), usuario)
      .query('SELECT id, usuario, rol, active, creation_date, password_hash FROM dbo.users WHERE usuario = @username AND active = 1;');

    const fila = result.recordset[0];
    const v = fila ? contrasenas.verificar(contrasena, fila.password_hash) : { ok: false };

    if (!v.ok) {
      return {
        success: false,
        message: 'Usuario o contraseña incorrectos'
      };
    }
    if (v.rehash) await guardarHashNuevo(pool, fila.id, contrasena);
    const row = { id: fila.id, usuario: fila.usuario, rol: fila.rol, active: fila.active, creation_date: fila.creation_date,
                  extras: await extrasDe(pool, fila.id) };

    /* AQUI, Y SOLO AQUI, NACE UNA SESION.
       Lo que se le pasa es la fila que devolvio SQL, no lo que mando el
       renderer: el identificador y el rol salen de la consulta. No existe
       ningun canal por el que una ventana pueda declarar quien es. */
    const s = await sesion.abrir(event.sender.id, row);

    return {
      success: true,
      data: {
        id: row.id,
        usuario: row.usuario,
        rol: row.rol,
        active: row.active,
        creation_date: row.creation_date,
        /* Para pintar: el renderer esconde lo que no aplica. Ninguna
           decision del proceso principal consulta esta copia. */
        acceso: sesion.retrato(s),
      }
    };
  } catch (err) {
    console.error('❌ Error login:', err);
    return {
      success: false,
      message: err.message
    };
  }
});

/* Antes del login, como el login: no hay sesion que exigir. La persona se
   identifica con su PIN (ver seguridad/recuperar.js). */
ipcMain.handle('auth:recuperar-contrasena', async (_event, p = {}) => {
  try {
    const r = await recuperarContrasena(p);
    return r.ok ? { success: true } : { success: false, error: r.error, bloqueado: !!r.bloqueado };
  } catch (e) {
    console.error('[ACCESO] recuperar contraseña:', e.message);
    return { success: false, error: 'No se pudo cambiar la contraseña. Intenta de nuevo.' };
  }
});


/** 0077 · «Costos: ocultos». El costo de un producto no llega a quien no puede verlo. */
function catalogoParaVentana(evento, filas) {
  const ses = sesion.de(evento?.sender?.id);
  if (ses && ses.permisos.has(permisos.BUNDLES.VER_COSTOS)) return filas;
  return (filas || []).map(({ cost, last_cost, costo, ...resto }) => resto);
}
ipcMain.handle('sp-get-products', async (event) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_active_products');

        return catalogoParaVentana(event, result.recordset); 

    } catch (err) {
        console.error('❌ Error al ejecutar sp_get_active_products:', err);
        throw err; 
    }
});

ipcMain.handle('sp-Consultar-Detalle-Productos', async (event, CategoryID) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .input('CategoryID', sql.Int, CategoryID)
            .execute('sp_Consultar_Detalle_Productos');
        return {
        brand: result.recordsets[0],
        categorys: result.recordsets[1],
        subcategorys: result.recordsets[2]

    
    };
    } catch (err) {
        console.error('❌ Error al ejecutar sp_Consultar_Detalles_Producto:', err);
        throw err; 
    }
});

ipcMain.handle('sp-add-product', sesion.proteger('sp-add-product', async (event, brand, category, partNumber, name, price, stock,
                                        claveProdServ, claveUnidad, objetoImpuesto, tasaIva, barCode,
                                        control = null) => {
    try {
        const pool = await poolPromise;
        /* MultiSucursal: si la empresa no permite productos propios en las
           sucursales, el catalogo lo da de alta la matriz. */
        if (!(await ipcMulti.puedeCrearProductos(pool))) {
            return { success: false, error: 'En esta empresa los productos se dan de alta en la matriz y llegan solos a las sucursales.' };
        }
        const result = await pool.request()
            .input('brand', sql.Int, brand)
            .input('category', sql.Int, category)
            .input('part_number', sql.NVarChar(100), partNumber)
            .input('name', sql.NVarChar(100), name)
            .input('price', sql.Decimal(10, 2), price)
            // Decimal, no entero: un ingrediente se mide en gramos o mililitros.
            .input('stock', sql.Decimal(12, 2), stock)
            .input('bar_code', sql.NVarChar(100), (barCode ?? null) === '' ? null : (barCode ?? null))
            .input('clave_prod_serv', sql.NVarChar(8), claveProdServ ?? null)
            .input('clave_unidad', sql.NVarChar(5), claveUnidad ?? null)
            .input('objeto_impuesto', sql.NVarChar(2), objetoImpuesto ?? '02')
            .input('tasa_iva', sql.Decimal(5, 4), tasaIva ?? 0.16)
            // 0088: exento viaja en `control` para no mover los argumentos del canal.
            .input('iva_exento', sql.Bit, control?.iva_exento ? 1 : 0)
            // Sin `control` van en NULL y el procedimiento aplica sus defaults
            // (DIRECT / vendible / pza / sin decimales): el Retail de siempre.
            .input('inventory_mode', sql.NVarChar(10), control?.inventory_mode ?? null)
            .input('sellable', sql.Bit, control?.sellable == null ? null : (control.sellable ? 1 : 0))
            .input('base_uom', sql.NVarChar(10), control?.base_uom ?? null)
            .input('allow_decimal_qty', sql.Bit, control?.allow_decimal_qty == null ? null : (control.allow_decimal_qty ? 1 : 0))
            .input('cost', sql.Decimal(14, 4), control?.cost ?? null)
            .execute('sp_add_product');
        const nuevoId = Number(result.recordset?.[0]?.id ?? 0);
        if (nuevoId > 0) await guardarVentaSinExistencias(pool, nuevoId, control?.sell_without_stock);
 
        return {
            success: true,
            data: result.recordset
        };
    } catch (err) {
        console.error('Error al ejecutar sp_add_product:', err);
        return {
            success: false,
            error: err.message
        };
    }
 
}));
 
ipcMain.handle('sp-delete-product', sesion.proteger('sp-delete-product', async (_event, productId) => {
  try {
    const id = Number(productId);
    if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'product_id invalido.' };

    const pool = await poolPromise;
    const r = await pool.request()
      .input('product_id', sql.Int, id)
      .execute('sp_delete_product');

    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (err) {
    console.error('sp-delete-product:', err);

    // El procedimiento ya nombra lo que bloquea, pero por el canal de ERRORES:
    // el driver degrada ese texto a un byte por caracter y "QA Frappe" con
    // acento llegaba como "QA Frapp?". Las filas de datos NO se degradan, asi
    // que los nombres se vuelven a pedir por una consulta normal y el mensaje
    // se arma aqui. Si esa consulta fallara, se conserva el mensaje del
    // procedimiento: peor acentuado, pero nunca vacio.
    try {
      const pool = await poolPromise;
      const dep = await pool.request()
        .input('product_id', sql.Int, Number(productId))
        .execute('sp_get_product_dependencies');
      const filas = dep.recordset || [];
      const recetas = filas.filter(f => f.tipo === 'RECIPE').map(f => f.nombre);
      const mods    = filas.filter(f => f.tipo === 'MODIFIER').map(f => f.nombre);

      if (recetas.length || mods.length) {
        const partes = [];
        if (recetas.length) {
          partes.push(`se usa como ingrediente en: ${recetas.join(', ')}. ` +
                      'Quitalo de esas recetas antes de darlo de baja.');
        }
        if (mods.length) {
          partes.push(`se usa en los modificadores: ${mods.join(', ')}. ` +
                      'Cambialos antes de darlo de baja.');
        }
        return {
          success: false,
          error: partes.join(' '),
          bloqueos: { recetas, modificadores: mods },
        };
      }
    } catch (e2) {
      console.error('sp-delete-product (dependencias):', e2);
    }

    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-update-product', sesion.proteger('sp-update-product', async (event, payload = {}, ses) => {
  try {
    const productId = Number(payload?.product_id ?? payload?.productId ?? 0);
    const nombre = String(payload?.nombre ?? payload?.name ?? '').trim();
    const precio = Number(payload?.precio ?? payload?.price ?? 0);
    let stock = Number(payload?.stock ?? 0);
    const numeroParte = String(payload?.numero_parte ?? payload?.partNumber ?? '').trim();
    const barCode = payload?.bar_code ?? payload?.barCode ?? null;
 
    const claveProdServ = payload?.clave_prod_serv ?? null;
    const claveUnidad = payload?.clave_unidad ?? null;
    const objetoImpuesto = payload?.objeto_impuesto ?? null;
    const tasaIva = payload?.tasa_iva ?? null;
    const ivaExento = payload?.iva_exento == null ? null : (payload.iva_exento ? 1 : 0);
 
    if (!Number.isFinite(productId) || productId <= 0) return { success: false, error: 'product_id invalido.' };
    if (!nombre) return { success: false, error: 'El nombre es obligatorio.' };
    if (!Number.isFinite(precio) || precio < 0) return { success: false, error: 'Precio invalido.' };
    if (!Number.isFinite(stock)) return { success: false, error: 'Stock invalido.' };
 
    const pool = await poolPromise;
    /* ROLES V2. La ficha la edita quien mantiene el catalogo (el Operador
       incluido), pero:
         - cambiar la EXISTENCIA desde aqui es un ajuste sin movimiento: sin el
           paquete de inventario, lo autoriza un Encargado (PIN o app);
         - todo cambio de PRECIO queda en bitacora, y una BAJA de mas de $7
           hecha por alguien que no es Encargado ni Administrador avisa al
           dueno. No se bloquea: se vigila. */
    const antes = (await pool.request().input('id', sql.Int, productId)
      .query('SELECT nombre, price, stock, inventory_mode FROM dbo.products WHERE id = @id;')).recordset?.[0];
    if (antes && payload?.stock == null) stock = Number(antes.stock) || 0;   // sin dato: se respeta la existencia
    /* 0099 · Vendido sin existencias, el stock puede estar en negativo. Se
       guarda tal cual si nadie lo cambió; escribir un negativo a mano, no. */
    if (stock < 0 && !(antes && Math.abs(Number(antes.stock || 0) - stock) < 0.0001)) {
      return { success: false, error: 'La existencia no puede capturarse en negativo.' };
    }
    let ajusteAutorizado = null;
    const cambiaExistencia = antes && String(antes.inventory_mode || '').toUpperCase() !== 'RECIPE'
      && Math.abs(Number(antes.stock || 0) - stock) > 0.0001;
    /* 0077 · Cambiar el precio es «Cambiar precios»: sin la casilla, lo autoriza un encargado. */
    const cambiaPrecio = antes && Math.abs(Number(antes.price || 0) - precio) > 0.004;
    if (cambiaPrecio && !ses.permisos.has(permisos.BUNDLES.PRECIOS)) {
      ajusteAutorizado = aprobacionesActivas() ? autorizacionEnCanal(event, ses, payload, 'sp-update-product') : null;
      if (!ajusteAutorizado) {
        if (!aprobacionesActivas()) return { success: false, error: 'No tienes permiso para cambiar precios.' };
        return pideAutorizacion('sp-update-product', 'Cambiar el precio lo autoriza un encargado.',
          { Producto: antes.nombre, Precio: `${Number(antes.price).toFixed(2)} → ${precio.toFixed(2)}` });
      }
    }
    if (cambiaExistencia && !ajusteAutorizado && !ses.permisos.has(permisos.BUNDLES.INVENTARIO_OPERAR) && aprobacionesActivas()) {
      ajusteAutorizado = autorizacionEnCanal(event, ses, payload, 'sp-update-product');
      if (!ajusteAutorizado) {
        return pideAutorizacion('sp-update-product', 'Cambiar la existencia es un ajuste de inventario: lo autoriza un encargado.',
          { Producto: antes.nombre, Existencia: `${Number(antes.stock)} → ${stock}` });
      }
    }
    /* MultiSucursal: un producto de la matriz no se cambia en la sucursal
       (existencia y costo si; el precio, si la empresa lo permite). */
    const candado = await ipcMulti.motivoCandado(pool, sql, productId, {
      nombre, part_number: numeroParte, price: precio, bar_code: barCode,
      clave_prod_serv: claveProdServ, tasa_iva: tasaIva, inventory_mode: payload?.inventory_mode,
      sellable: payload?.sellable, base_uom: payload?.base_uom,
    });
    if (candado) return { success: false, error: candado };
    const req = pool.request()
      .input('product_id', sql.Int, productId)
      .input('nombre', sql.NVarChar(100), nombre)
      .input('precio', sql.Decimal(10, 2), precio)
      .input('stock', sql.Decimal(10, 2), stock)
      .input('numero_parte', sql.NVarChar(100), numeroParte);
 
    req.input('bar_code', sql.NVarChar(100), barCode === undefined ? null : barCode);
 
    req.input('clave_prod_serv', sql.NVarChar(8), claveProdServ);
    req.input('clave_unidad', sql.NVarChar(5), claveUnidad);
    req.input('objeto_impuesto', sql.NVarChar(2), objetoImpuesto);
    req.input('tasa_iva', sql.Decimal(5, 4), tasaIva);
    req.input('iva_exento', sql.Bit, ivaExento);

    // NULL = no lo tocan. El procedimiento resuelve cada campo con ISNULL
    // contra su valor actual, asi que un formulario Retail que no envie nada
    // de esto deja el producto exactamente como estaba.
    req.input('inventory_mode', sql.NVarChar(10), payload?.inventory_mode ?? null);
    req.input('sellable', sql.Bit, payload?.sellable == null ? null : (payload.sellable ? 1 : 0));
    req.input('base_uom', sql.NVarChar(10), payload?.base_uom ?? null);
    req.input('allow_decimal_qty', sql.Bit, payload?.allow_decimal_qty == null ? null : (payload.allow_decimal_qty ? 1 : 0));
    /* El costo lo cambia quien lo ve (VER_COSTOS): sin el paquete, se conserva. */
    const costo = payload?.cost == null || payload.cost === '' ? null : Number(payload.cost);
    if (costo != null && (!Number.isFinite(costo) || costo < 0)) return { success: false, error: 'Costo invalido.' };
    const costoPermitido = costo != null && ses.permisos.has(permisos.BUNDLES.VER_COSTOS) ? costo : null;
    const costoAntes = costoPermitido != null
      ? Number((await pool.request().input('id', sql.Int, productId).query('SELECT cost FROM dbo.products WHERE id = @id;')).recordset?.[0]?.cost ?? 0)
      : null;
    req.input('cost', sql.Decimal(14, 4), costoPermitido);

    await req.execute('sp_update_product');
    await guardarVentaSinExistencias(pool, productId, payload?.sell_without_stock);

    if (antes) {
      if (ajusteAutorizado) {
        const c = ajusteAutorizado;
        registrarEventoSeguridad({ userId: ses.userId, autorizadoPor: c.via === 'APP' ? null : Number(c.autorizadorId) || null,
          tipo: 'STOCK_ADJUST_AUTHORIZED',
          detalle: `${antes.nombre}: existencia ${Number(antes.stock)} → ${stock} · ${c.via === 'APP' ? 'aprobado desde la app por ' : 'autorizó '}${c.autorizadorUsuario}` }).catch(() => {});
      }
      if (costoPermitido != null && Math.abs((costoAntes ?? 0) - costoPermitido) > 0.00005) {
        registrarEventoSeguridad({ userId: ses.userId, tipo: 'PRICE_CHANGE', monto: 0, alertar: false,
          detalle: `${antes.nombre}: costo $${(costoAntes ?? 0).toFixed(2)} → $${costoPermitido.toFixed(2)} · ${ses.usuario}` }).catch(() => {});
      }
      const precioAntes = Number(antes.price || 0);
      if (Math.abs(precioAntes - precio) > 0.004) {
        const vigilado = !ses.permisos.has(permisos.BUNDLES.PRECIOS) && (precioAntes - precio) > 7;
        registrarEventoSeguridad({ userId: ses.userId, tipo: vigilado ? 'PRICE_DROP' : 'PRICE_CHANGE',
          monto: Math.round((precioAntes - precio) * 100) / 100,
          detalle: `${antes.nombre}: $${precioAntes.toFixed(2)} → $${precio.toFixed(2)} · ${ses.usuario}`, alertar: vigilado }).catch(() => {});
      }
    }
    return { success: true };
  } catch (err) {
    console.error('sp-update-product:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-get-categories', async (event, data) => {
    try {   
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_categories');

        return result.recordset; 

    } catch (err) {
        console.error('Error al ejecutar sp_get_categories:', err);
        throw err; 
    }
});

ipcMain.handle('sp-get-brands', async (event, data) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_brands');

        return result.recordset; 

    } catch (err) {
        console.error('❌ Error al ejecutar sp_get_brands:', err);
        throw err; 
    }
});

ipcMain.handle('sp-get-active-products', async (event, data) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_active_products');

        return catalogoParaVentana(event, result.recordset); 

    } catch (err) {
        console.error('❌ Error al ejecutar sp_get_active_products:', err);
        throw err; 
    }
});

/**
 * Registro de venta. UNICA ruta: Retail y Touch entran por aqui.
 *
 * Acepta las dos formas de llamada, para no romper a ningun consumidor:
 *   antigua  (userId, paymentMethod, items, customerId, dueDate, registerId)
 *   nueva    ({ userId, paymentMethod, lines, customerId, dueDate,
 *               registerId, serviceMode })
 * donde cada linea puede traer `options` (modificadores) y `note`.
 *
 * La APP declara la intencion; sp_register_sale decide el inventario.
 */
function construirTvpsVenta(lines) {
  // v1 vacio: el procedure une los dos tipos. Se sigue enviando para que la
  // firma no cambie y una instalacion a medio migrar no falle.
  const d1 = new sql.Table('dbo.SaleDetailType');
  d1.columns.add('product_id', sql.Int, { nullable: true });
  d1.columns.add('quantity',   sql.Decimal(12, 2), { nullable: true });
  d1.columns.add('unit_price', sql.Decimal(10, 2), { nullable: true });

  const d2 = new sql.Table('dbo.SaleDetailType2');
  d2.columns.add('line_no',    sql.Int, { nullable: false });
  d2.columns.add('product_id', sql.Int, { nullable: false });
  d2.columns.add('quantity',   sql.Decimal(12, 2), { nullable: false });
  d2.columns.add('unit_price', sql.Decimal(10, 2), { nullable: false });
  d2.columns.add('note',       sql.NVarChar(200), { nullable: true });

  const mo = new sql.Table('dbo.SaleModifierType');
  mo.columns.add('line_no',            sql.Int, { nullable: false });
  mo.columns.add('modifier_option_id', sql.Int, { nullable: false });
  mo.columns.add('quantity',           sql.Int, { nullable: false });

  lines.forEach((l, i) => {
    const lineNo = i + 1;
    d2.rows.add(lineNo, l.productId, l.qty, l.unitPrice, l.note ?? null);
    for (const o of (l.options || [])) {
      mo.rows.add(lineNo, o.optionId ?? o.modifierOptionId, Number(o.quantity ?? 1));
    }
  });

  return { d1, d2, mo };
}

/** ¿Es un aborto por deadlock? El SP re-lanza el 1205 con su marca. */
function esDeadlock(err) {
  return err && (err.number === 1205 || /\[1205\]|deadlock|interbloqueo/i.test(String(err.message || '')));
}

ipcMain.handle('sp-register-sale', sesion.proteger('sp-register-sale', async (event, a, b, c, d, e, f) => {
  // Normaliza las dos formas de llamada.
  const p = (a && typeof a === 'object' && !Array.isArray(a))
    ? a
    : { userId: a, paymentMethod: b, lines: c, customerId: d, dueDate: e, registerId: f };

  const lines = (p.lines || []).map(l => ({
    productId: l.productId ?? l.product_id,
    qty: l.qty ?? l.quantity,
    unitPrice: l.unitPrice ?? l.unit_price,
    note: l.note ?? null,
    options: l.options || [],
  }));

  if (!lines.length) return { success: false, error: 'La venta no tiene partidas.' };

  /* El precio con que la caja armó cada línea, contra el de la base. La caja
     cobra desde su copia del catálogo; si el precio cambió después (en
     Inventario, en otra caja, desde la nube), se detiene y le dice cuál
     cambió, en vez de cobrar el viejo. Con cotización comercial no hace
     falta: la cotización ya leyó los precios de la base. Una línea sin
     `catalogPrice` (precio a mano, cuenta u orden ya guardada) no se compara. */
  if (!p.commercialQuote) {
    const dichos = (p.lines || []).map(l => ({ productId: Number(l.productId ?? l.product_id), catalogPrice: l.catalogPrice }))
      .filter(x => Number.isInteger(x.productId) && x.catalogPrice != null && Number.isFinite(Number(x.catalogPrice)));
    if (dichos.length) {
      const pool = await poolPromise;
      const ids = [...new Set(dichos.map(x => x.productId))];
      const base = (await pool.request().input('ids', sql.NVarChar(sql.MAX), JSON.stringify(ids))
        .query('SELECT p.id, p.nombre, p.price FROM dbo.products p WHERE p.id IN (SELECT CAST([value] AS INT) FROM OPENJSON(@ids));')).recordset;
      const cambios = [];
      for (const x of dichos) {
        const b = base.find(r => Number(r.id) === x.productId);
        if (!b || b.price == null || cambios.some(c => c.productId === x.productId)) continue;
        if (Math.abs(Number(b.price) - Number(x.catalogPrice)) > 0.004) cambios.push({ productId: x.productId, nombre: b.nombre, antes: Number(x.catalogPrice), ahora: Number(b.price) });
      }
      if (cambios.length) {
        const $ = (n) => '$' + n.toFixed(2);
        return { success: false, motivo: 'PRECIO_CAMBIO', cambios,
          error: `Cambió el precio: ${cambios.map(c => `${c.nombre} ${$(c.antes)} → ${$(c.ahora)}`).join(', ')}. La cuenta ya tiene el precio nuevo: revisa el total y cobra de nuevo.` };
      }
    }
  }

  /* 0071: con la regla de Asistencia «hay que checar entrada antes de vender»,
     quien no ha checado no cobra. Sin la aplicacion activada no frena nada. */
  const frenoAsistencia = await require('./ipc/asistencia').frenaLaVenta(await poolPromise, sql, p.userId);
  if (frenoAsistencia) return { success: false, error: frenoAsistencia, motivo: 'ASISTENCIA_SIN_ENTRADA' };

  /* 0087: con farmacia encendida, un medicamento que exige receta no se
     cobra sin ella. La caja pide los datos y vuelve a cobrar. */
  const frenoSalud = await require('./ipc/salud').frenaLaVenta(await poolPromise, sql, p);
  if (frenoSalud) return { success: false, error: frenoSalud.error, motivo: frenoSalud.motivo, productos: frenoSalud.productos };

  /**
   * Reintento SOLO ante deadlock (1205).
   *
   * Es seguro porque un 1205 aborta la transaccion entera: no quedo venta,
   * ni inventario, ni movimiento de caja, asi que reenviar la MISMA intencion
   * no puede duplicar nada. Cualquier otro error (falta stock, no hay turno)
   * se devuelve tal cual: no se reintenta a ciegas. El cobro externo
   * (terminal) queda fuera de esto por completo.
   */
  const MAX_INTENTOS = 3;
  for (let intento = 1; intento <= MAX_INTENTOS; intento++) {
    try {
      const pool = await poolPromise;
      const { d1, d2, mo } = construirTvpsVenta(lines);
      const ident = cajaArrendada.identidad();

      const request = pool.request()
        .input('user_id',        sql.Int,           p.userId)
        .input('payment_method', sql.NVarChar(50),  p.paymentMethod)
        .input('SaleDetails',    d1)
        .input('customer_id',    sql.Int,           p.customerId ?? null)
        .input('due_date',       sql.Date,          p.dueDate ? new Date(p.dueDate) : null)
        .input('register_id',    sql.Int,           p.registerId ?? null)
        .input('SaleDetails2',   d2)
        .input('SaleModifiers',  mo)
        .input('service_mode',   sql.NVarChar(10),  p.serviceMode ?? null)
        // Quien es esta maquina. El procedimiento rechaza la venta si la caja
        // la tiene otro equipo -dos equipos en la misma caja comparten turno y
        // corte- y de paso RENUEVA el arriendo: vender es la senal de vida mas
        // fuerte que hay, y no puede depender de un temporizador de interfaz.
        .input('machine_id',     sql.NVarChar(64),  ident.machineId)
        .input('machine_name',   sql.NVarChar(120), ident.machineName)
        // Modo Venta Esencial: lo decide la LICENCIA FIRMADA, aqui, no la pantalla.
        // Se vende igual; el inventario no se valida ni se descuenta.
        .input('venta_esencial', sql.Bit,           licencia.evaluador().ventaEsencial ? 1 : 0);

      if (p.payments) request.input('payments_json',sql.NVarChar(sql.MAX),JSON.stringify(p.payments));
      if (p.clientSaleKey) {
        request.input('client_sale_key',sql.UniqueIdentifier,p.clientSaleKey);
        const hash=require('node:crypto').createHash('sha256').update(JSON.stringify({actor:p.userId,register:p.registerId,customer:p.customerId,method:p.paymentMethod,payments:p.payments,lines,service:p.serviceMode})).digest('hex');
        request.input('client_sale_hash',sql.VarChar(64),hash);
      }
      if (p.commercialQuote) request.input('commercial_quote',sql.UniqueIdentifier,p.commercialQuote);
      if(p.mpOrderId&&p.commercialQuote){
        const bound=(await pool.request().input('quote',sql.UniqueIdentifier,p.commercialQuote).input('actor',sql.Int,p.userId).input('reference',sql.NVarChar(100),String(p.mpOrderId)).query('SELECT payload FROM dbo.commercial_quotes WHERE id=@quote AND actor_id=@actor AND payment_reference=@reference AND sale_id IS NULL')).recordset[0];
        if(!bound||p.paymentMethod!=='TERMINAL_MP')return {success:false,error:'El pago no pertenece a esta cotización.'};
        const verified=await mpPoint.getOrder(p.mpOrderId);
        const amount=Number(verified?.order?.transactions?.payments?.[0]?.amount);
        if(!verified?.success||verified.state!=='approved'||!Number.isFinite(amount)||Math.abs(amount-Number(JSON.parse(bound.payload).total))>.001)return {success:false,error:'No se confirmó el importe aprobado de esta cotización.'};
        request.input('commercial_payment_reference',sql.NVarChar(100),String(p.mpOrderId));
      }
      const result = await request.execute('sp_register_sale');

      const fila = result.recordset?.[0] ?? null;
      // Roles v2: el cajon se abre "al cobrar" solo si de verdad hubo un cobro aqui.
      ultimoCobro.set(event.sender.id, Date.now());
      asistente.pronto();
      const saleId = fila?.sale_id ?? fila?.id ?? null;
      /* 0079: ya con la venta registrada, su reparto entre socios y su
         propina. Nunca tumban la venta: lo que falle se dice en `propina`. */
      const despues = await require('./ipc/socios').despuesDeVender(pool, sql, { saleId, userId: p.userId, tip: p.tip });
      /* 0087: la receta que respaldó la venta y la salida por lote (FEFO). */
      const salud = await require('./ipc/salud').despuesDeVender(pool, sql, { saleId, receta: p.receta, userId: p.userId });
      return {
        success: true,
        saleId,
        total: fila?.total ?? null,
        data: result.recordset ?? [],
        propina: despues.propina,
        saludError: salud.ok ? null : salud.error,
      };
    } catch (err) {
      if (esDeadlock(err) && intento < MAX_INTENTOS) {
        // Espera creciente y corta: deja que la otra transaccion termine.
        await new Promise(r => setTimeout(r, 60 * intento));
        console.warn(`[VENTA] deadlock, reintento ${intento + 1}/${MAX_INTENTOS}`);
        continue;
      }
      console.error('❌ Error en sp_register_sale:', err);
      return { success: false, error: err.message };
    }
  }
}));


    
ipcMain.handle('sp-get-suppliers', async (event, data) => {
    try {   
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_suppliers');

        return result.recordset; 

    } catch (err) {
        console.error('❌ Error al ejecutar sp_get_suppliers:', err);
        throw err; 
    }
});

ipcMain.handle('get-next-purchase-folio', async () => {
  try {
    const pool = await poolPromise;
    const result = await pool.request().execute('sp_get_next_purchase_folio');
    return { success: true, folio: result.recordset[0].next_folio };
  } catch (err) {
    console.error('Error get-next-purchase-folio:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('sp-register-purchase', sesion.proteger('sp-register-purchase', async (event, { user_id, supplier_id, tax_rate, tax_amount, subtotal, total, detalles, payment_method, register_id, apply_payment_id, socio_pago_id }) => {
  try {
    const pool = await poolPromise;

    // Una compra = un proveedor: el proveedor va a nivel compra, no por linea
    // El nombre del tipo (dbo.PurchaseDetailType) es OBLIGATORIO para msnodesqlv8;
    // sin el sale "Catalog or schema name of XML schema collection...".
    const tvp = new sql.Table('dbo.PurchaseDetailType');
    tvp.columns.add('product_id',     sql.Int,            { nullable: false });
    tvp.columns.add('quantity',       sql.Decimal(12, 2), { nullable: false });
    tvp.columns.add('unit_price',     sql.Decimal(10, 2), { nullable: false });
    tvp.columns.add('profit_percent', sql.Decimal(5, 2),  { nullable: true  });

    // Version 2: la misma linea mas la PRESENTACION en que se compro. El
    // procedimiento la usa para convertir a unidad base -5 cajas de 1 L suben
    // 5000 ml-, y lo hacia desde el principio: lo que faltaba era mandarsela.
    // Sin presentacion el comportamiento es identico al de siempre.
    //
    // La v1 se declara vacia porque el parametro es obligatorio, no porque
    // sobre: el procedimiento une las dos tablas y llenar ambas duplicaria.
    const tvp2 = new sql.Table('dbo.PurchaseDetailType2');
    tvp2.columns.add('product_id',      sql.Int,            { nullable: false });
    tvp2.columns.add('quantity',        sql.Decimal(12, 2), { nullable: false });
    tvp2.columns.add('unit_price',      sql.Decimal(10, 2), { nullable: false });
    tvp2.columns.add('profit_percent',  sql.Decimal(5, 2),  { nullable: true  });
    tvp2.columns.add('presentation_id', sql.Int,            { nullable: true  });

    detalles.forEach(d => {
      const qty = d.cantidad ?? d.quantity ?? 0;
      const unitPrice = d.precio_unitario ?? d.unit_price ?? 0;
      const profit = d.profit_percent ?? d.profitPercent ?? 0;
      const presentacion = d.presentation_id ?? d.presentationId ?? null;

      // SOLO la v2. El procedimiento hace UNION ALL de las dos tablas, asi
      // que mandar la misma linea en ambas duplicaria la compra entera.
      // Es "una u otra", igual que @SaleDetails / @SaleDetails2 en la venta.
      tvp2.rows.add(d.product_id, qty, unitPrice, profit, presentacion);
    });

    const request = pool.request();
    request.input('user_id', sql.Int, user_id);
    request.input('supplier_id', sql.Int, supplier_id);
    request.input('tax_rate', sql.Decimal(5, 2), tax_rate);
    request.input('tax_amount', sql.Decimal(10, 2), tax_amount);
    request.input('subtotal', sql.Decimal(10, 2), subtotal);
    request.input('total', sql.Decimal(10, 2), total);

    request.input('PurchaseDetails', tvp);
    request.input('PurchaseDetails2', tvp2);

    // Como se pago. A credito -el valor de siempre- la compra no toca la
    // caja; en efectivo el procedimiento exige turno abierto y cuelga la
    // salida de ese turno para que salga en el corte.
    request.input('payment_method', sql.NVarChar(20), payment_method || 'CREDITO');
    request.input('register_id', sql.Int, Number(register_id) || null);
    // Pago a proveedor que ya salió de la caja: se aplica a esta compra (0078).
    request.input('apply_payment_id', sql.Int, Number(apply_payment_id) || null);

    const result = await request.execute('sp_register_purchase');
    const fila = result.recordset?.[0] ?? {};
    /* 0079: la pago un socio de su bolsa (no es anticipo). */
    const socios = await require('./ipc/socios').despuesDeCompra(pool, sql, fila.purchase_id, socio_pago_id);

    return {
      success: true,
      socios,
      purchase_id: fila.purchase_id,
      payment_method: fila.payment_method ?? null,
      balance: fila.balance ?? null,
      cash_movement_id: fila.cash_movement_id ?? null,
      closure_id: fila.closure_id ?? null,
    };
  } catch (err) {
    console.error('❌ Error sp_register_purchase:', err);
    return { success: false, error: err.message };
  }
}));


ipcMain.handle('sp-get-top-selling-products', sesion.proteger('sp-get-top-selling-products', async (event, data) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_top_selling_product');

        return { success: true, data: result.recordset };
    } catch (err) {
        console.error('❌ Error en sp_get_top_selling_product:', err);
        return { success: false, error: err.message };
    }
}));

ipcMain.handle('sp-get-total-sales-month', sesion.proteger('sp-get-total-sales-month', async (event, data) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_total_sales_month');

        return { success: true, data: result.recordset };
    } catch (err) {
        console.error('❌ Error en sp_get_total_sales_month:', err);
        return { success: false, error: err.message };
    }
}));

ipcMain.handle('sp-get-total-sales-today', sesion.proteger('sp-get-total-sales-today', async (event, data) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_total_sales_today');

        return { success: true, data: result.recordset };
    } catch (err) {
        console.error('❌ Error en sp_get_total_sales_today:', err);
        return { success: false, error: err.message };
    }
}));

ipcMain.handle('sp-get-total-orders', sesion.proteger('sp-get-total-orders', async (event, data) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_total_orders');
        return { success: true, data: result.recordset };
    } catch (err) {
        console.error('❌ Error en sp_get_total_orders:', err);
        return { success: false, error: err.message };
    }
}));

// main.js
ipcMain.handle('sp-get-cash-movements', async (_event, payload = {}) => {
  const {
    start_date = null,   // 'YYYY-MM-DD' o null
    end_date   = null,   // 'YYYY-MM-DD' o null
    user_id    = null,   // number o null
    typee      = null,   // string o null
    only_open  = 0,      // 0/1
    closure_id = null,   // number o null
    register_id = null   // number o null (modo dia: la caja elegida)
  } = payload;

  try {
    const pool = await poolPromise;

    const req = pool.request()
      .input('start_date', sql.Date, start_date)         
      .input('end_date',   sql.Date, end_date)
      .input('user_id',    sql.Int, user_id)
      .input('typee',      sql.NVarChar(20), typee)
      .input('only_open',  sql.Bit, only_open ? 1 : 0)
      .input('closure_id', sql.Int, closure_id)
      .input('register_id', sql.Int, Number(register_id) || null);

    const result = await req.execute('sp_get_cash_movements');

    const rows = Array.isArray(result.recordsets?.[0]) ? result.recordsets[0] : [];
    const summary = (Array.isArray(result.recordsets?.[1]) && result.recordsets[1][0])
      ? result.recordsets[1][0]
      : { total_entradas: 0, total_salidas: 0, neto: 0 };

    /* 0049: el desglose lo arma SQL con el catalogo de tipos; la pantalla ya
       no clasifica tipos por su cuenta. */
    const desglose = Array.isArray(result.recordsets?.[2]) ? result.recordsets[2] : [];
    /* 0065: las devoluciones del periodo, para su apartado en el corte. */
    const devoluciones = Array.isArray(result.recordsets?.[3]) ? result.recordsets[3] : [];

    return { success: true, data: { rows, summary, desglose, devoluciones } };
  } catch (err) {
    console.error('❌ sp-get-cash-movements:', err);
    return { success: false, error: err.message };
  }
});

//CUSTOMER

// CREATE
ipcMain.handle(
  'sp-create-customer', sesion.proteger('sp-create-customer',
  async (event, code, customerName, taxId, email, phone, creditLimit, termsDays, active, regimenFiscal, usoCfdi, razonSocial, graceDays, lateFeePct, lateFeeFixed, riskLevel, ...resto) => {
    /* El alta ignoraba gracia, mora y riesgo: se capturaban en el formulario y
       se perdian. `proteger` anexa la sesion al final de los argumentos; si un
       llamador viejo manda menos, lo que cae aqui no es un numero y vale 0. */
    const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : 0));
    /* 0077 · Dar crédito al dar de alta también es «Crédito y cupones». */
    const sesAlta = [creditLimit, termsDays, active, regimenFiscal, usoCfdi, razonSocial, graceDays, lateFeePct, lateFeeFixed, riskLevel, ...resto]
      .find(x => x && typeof x === 'object' && x.permisos instanceof Set);
    if (sesAlta && !sesAlta.permisos.has(permisos.BUNDLES.CREDITO_CUPONES) && (n(creditLimit) > 0 || n(lateFeePct) > 0 || n(lateFeeFixed) > 0)) {
      return { success: false, error: 'No tienes permiso para dar crédito a un cliente. Guárdalo sin límite de crédito y pide a un encargado que lo asigne.' };
    }
    try {
      const pool = await poolPromise;
      const request = pool.request();

      request
        .input('code',           sql.NVarChar(30),  code || null)
        .input('customerName',   sql.NVarChar(120), customerName)
        .input('tax_id',         sql.NVarChar(20),  taxId ?? null)
        .input('email',          sql.NVarChar(120), email)
        .input('phone',          sql.NVarChar(30),  phone)
        .input('credit_limit',   sql.Decimal(12, 2), creditLimit)
        .input('terms_days',     sql.Int,           termsDays)
        .input('active',         sql.Bit,           active)
        .input('regimen_fiscal', sql.NVarChar(5),   regimenFiscal ?? null)
        .input('uso_cfdi',       sql.NVarChar(5),   usoCfdi ?? null)
        .input('razon_social',   sql.NVarChar(255), razonSocial ?? null)
        .input('grace_days',     sql.Int,           n(graceDays))
        .input('late_fee_pct',   sql.Decimal(5, 2), n(lateFeePct))
        .input('late_fee_fixed', sql.Decimal(12, 2), n(lateFeeFixed))
        .input('risk_level',     sql.TinyInt,       Math.min(3, Math.max(0, Math.round(n(riskLevel)))));

      request.output('NewId', sql.Int);

      const result = await request.execute('sp_create_customer');

      return {
        success: true,
        id: result.output.NewId
      };
    } catch (err) {
      console.error('Error al ejecutar sp_create_customer:', err);
      return { success: false, error: err.message };
    }
  }
));



ipcMain.handle('sp-get-customer', async (event, { id, code }) => {
  try {
    const pool = await poolPromise;
    const request = pool.request();

    request.input('id',   sql.Int,          id   ?? null);
    request.input('code', sql.NVarChar(30), code ?? null);

    const result = await request.execute('sp_get_customer');
    const rows = result.recordset || [];

    return { success: true, data: rows };
  } catch (err) {
    console.error('❌ Error sp-get-customer:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('sp-get-customers', async (event) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_customers');
        return { success: true, data: result.recordset };
    } catch (err) {
        console.error('❌ Error en get-customers:', err);
        return { success: false, error: err.message };
    }
});

ipcMain.handle('sp-get-credit-customers', async () => {
  try {
    const pool = await poolPromise;
    const request = pool.request();

    const result = await request.execute('sp_get_customers_with_credit_available');

    console.log('sp_get_customers_with_credit_available result:', result.recordset); 

    return {
      success: true,
      data: result.recordset ?? []
    };
  } catch (err) {
    console.error('❌ Error en sp_get_customers_with_credit_available:', err);
    return {
      success: false,
      error: err.message
    };
  }
});

ipcMain.handle('sp-get-customers-summary', async () => {
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .execute('sp_get_customers_credit_summary');

    return { success: true, data: result.recordset ?? [] };
  } catch (err) {
    console.error('❌ Error sp_get_customers_credit_summary:', err);
    return { success: false, error: err.message };
  }
});



ipcMain.handle(
  'sp-update-customer', sesion.proteger('sp-update-customer', 
  async (event, id, code, customerName, taxId, email, phone, creditLimit, termsDays, active, regimenFiscal, usoCfdi, razonSocial, graceDays, lateFeePct, lateFeeFixed, riskLevel, ...resto) => {
    try {
      const pool = await poolPromise;
      /* 0077 · Límite, días, gracia y recargos son «Crédito y cupones». Sin la
         casilla se respetan los que ya tiene: los demás datos sí se guardan. */
      const ses = resto.length ? resto[resto.length - 1] : null;
      if (!ses?.permisos?.has?.(permisos.BUNDLES.CREDITO_CUPONES)) {
        const a = (await pool.request().input('id', sql.Int, id)
          .query('SELECT credit_limit, terms_days, grace_days, late_fee_pct, late_fee_fixed FROM dbo.customers WHERE id = @id;')).recordset?.[0];
        if (a) {
          const cambia = (x, y) => Math.abs(Number(x || 0) - Number(y || 0)) > 0.004;
          if (cambia(a.credit_limit, creditLimit) || cambia(a.terms_days, termsDays) || cambia(a.grace_days, graceDays)
            || cambia(a.late_fee_pct, lateFeePct) || cambia(a.late_fee_fixed, lateFeeFixed)) {
            return { success: false, error: 'No tienes permiso para cambiar el crédito del cliente (límite, días o recargos).' };
          }
        }
      }
      const request = pool.request();

      request
        .input('id',             sql.Int,           id)
        /* '' no es "sin codigo": UX_customers_code es unico sobre NOT NULL, y
           el segundo cliente editado con codigo vacio chocaba con el primero. */
        .input('code',           sql.NVarChar(30),  (typeof code === 'string' && code.trim()) ? code.trim() : null)
        .input('customerName',   sql.NVarChar(120), customerName)
        .input('tax_id',         sql.NVarChar(20),  taxId ?? null)
        .input('email',          sql.NVarChar(120), email ?? null)
        .input('phone',          sql.NVarChar(30),  phone ?? null)
        .input('credit_limit',   sql.Decimal(12, 2), creditLimit)
        .input('terms_days',     sql.Int,           termsDays)
        .input('active',         sql.Bit,           active)
        .input('regimen_fiscal', sql.NVarChar(5),   regimenFiscal ?? null)
        .input('uso_cfdi',       sql.NVarChar(5),   usoCfdi ?? null)
        .input('razon_social',   sql.NVarChar(255), razonSocial ?? null)
        .input('grace_days',     sql.Int,           graceDays ?? 0)
        .input('late_fee_pct',   sql.Decimal(5, 2), lateFeePct ?? 0)
        .input('late_fee_fixed', sql.Decimal(12, 2), lateFeeFixed ?? 0)
        .input('risk_level',     sql.TinyInt,       riskLevel ?? 0);

      const result = await request.execute('sp_update_customer');

      return {
        success: true,
        rowsAffected: result.rowsAffected?.[0] ?? 0
      };
    } catch (err) {
      console.error('Error al ejecutar sp_update_customer:', err);
      return { success: false, error: err.message };
    }
  }
));

ipcMain.handle('sp-get-customer-open-sales', async (event, customerId) => {
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('customer_id', sql.Int, customerId)
      .execute('sp_get_customer_open_credit_sales');

    return {
      success: true,
      data: result.recordset ?? []
    };
  } catch (err) {
    console.error('❌ Error sp_get_customer_open_credit_sales:', err);
    return {
      success: false,
      error: err.message
    };
  }
});

ipcMain.handle(
  'sp-register-customer-payment', sesion.proteger('sp-register-customer-payment',
  async (event, customerId, saleId, amount, userId, paymentMethod, note, ...resto) => {
    /* Quien cobra es quien tiene la sesion. La pantalla mandaba `1` fijo: todos
       los abonos quedaban a nombre del primer usuario, cobrara quien cobrara. */
    const ses = resto.length ? resto[resto.length - 1] : null;
    const quien = Number(ses?.userId) || Number(userId) || null;
    const opAbono = cajaDeLaOperacion(null);
    try {
      const pool = await poolPromise;
      const result = await pool.request()
        .input('customer_id',    sql.Int,          customerId)
        .input('sale_id',        sql.Int,          saleId)
        .input('amount',         sql.Decimal(10,2), amount)
        .input('user_id',        sql.Int,          quien)
        .input('payment_method', sql.NVarChar(50), paymentMethod)
        .input('note',           sql.NVarChar(255), note ?? null)
        /* Solo si es EFECTIVO entra al cajon, y al de ESTA caja (0049). */
        .input('register_id',    sql.Int,          opAbono.registerId)
        .input('machine_id',     sql.NVarChar(64), opAbono.machineId)
        .input('machine_name',   sql.NVarChar(120), opAbono.machineName)
        .execute('sp_register_customer_payment');

      return {
        success: true,
        data: result.recordset ?? []
      };
    } catch (err) {
      console.error('❌ Error sp_register_customer_payment:', err);
      return {
        success: false,
        error: err.message
      };
    }
  }
));

/* LIQUIDAR DEUDAS CON UN ABONO. Un solo monto se reparte entre las ventas a
   crédito del cliente, de la más vencida a la más nueva: liquida las que
   alcanza y la siguiente queda con su faltante (electron/lib/repartir-abono).
   Cada parte es un sp_register_customer_payment, todas en UNA transacción:
   o se aplica el reparto completo o no se aplica nada. El reparto se calcula
   aquí con los saldos de la base, no con los que mandó la pantalla. */
ipcMain.handle('sp-settle-customer-debts', sesion.proteger('sp-settle-customer-debts', async (_e, p = {}, ses) => {
  try {
    const pool = await poolPromise;
    const r = await liquidarDeudas({ pool, sql }, {
      customerId: p.customer_id, monto: p.amount, metodo: p.payment_method, nota: p.note,
      quien: Number(ses?.userId) || Number(p.user_id) || null,
      op: cajaDeLaOperacion(p),
    });
    if (!r.success) console.error('❌ sp-settle-customer-debts:', r.error);
    return r;
  } catch (err) {
    console.error('❌ Error sp-settle-customer-debts:', err);
    return { success: false, error: err.message };
  }
}));

// Envia bytes crudos (ESC/POS) directamente a una impresora de Windows via el spooler.
// Se usa para el pulso de apertura del cajon conectado a la impresora de tickets (RJ11).
// No requiere dependencias npm: usa PowerShell + Win32 (winspool.drv).
function printRawToPrinter(printerName, buffer) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      return reject(new Error('La impresion cruda solo esta disponible en Windows.'));
    }
    const { spawn } = require('child_process');
    const stamp = Date.now() + '_' + Math.floor(Math.random() * 1e6);
    const binFile = path.join(os.tmpdir(), `wybix_drawer_${stamp}.bin`);
    const psFile  = path.join(os.tmpdir(), `wybix_drawer_${stamp}.ps1`);
    const pName = String(printerName).replace(/'/g, "''");
    const script = `
$ErrorActionPreference='Stop'
$src=[System.IO.File]::ReadAllBytes('${binFile.replace(/'/g, "''")}')
$code=@"
using System;
using System.Runtime.InteropServices;
public class WybixRaw {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct DOCINFO { [MarshalAs(UnmanagedType.LPWStr)] public string pDocName; [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile; [MarshalAs(UnmanagedType.LPWStr)] public string pDataType; }
  [DllImport("winspool.drv", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool OpenPrinter(string s, out IntPtr h, IntPtr p);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.drv", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool StartDocPrinter(IntPtr h, int l, ref DOCINFO di);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.drv", SetLastError=true)] public static extern bool WritePrinter(IntPtr h, byte[] b, int c, out int w);
  public static bool Send(string name, byte[] data){
    IntPtr h; if(!OpenPrinter(name, out h, IntPtr.Zero)) return false;
    DOCINFO di=new DOCINFO(); di.pDocName="Wybix Drawer"; di.pDataType="RAW"; bool ok=false;
    if(StartDocPrinter(h,1,ref di)){ if(StartPagePrinter(h)){ int w; ok=WritePrinter(h,data,data.Length,out w); EndPagePrinter(h);} EndDocPrinter(h);}
    ClosePrinter(h); return ok; }
}
"@
Add-Type -TypeDefinition $code -Language CSharp
if([WybixRaw]::Send('${pName}', $src)){ 'OK' } else { throw 'WritePrinter fallo' }
`;
    try {
      fs.writeFileSync(binFile, buffer);
      fs.writeFileSync(psFile, script, 'utf8');
    } catch (e) { return reject(e); }
    const cleanup = () => { try { fs.unlinkSync(binFile); } catch {} try { fs.unlinkSync(psFile); } catch {} };
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psFile], { windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', (x) => out += x.toString());
    child.stderr.on('data', (x) => err += x.toString());
    child.on('error', (e) => { cleanup(); reject(e); });
    child.on('close', (code) => {
      cleanup();
      if (code === 0 && /OK/.test(out)) resolve(true);
      else reject(new Error((err || out || ('powershell salio con codigo ' + code)).trim()));
    });
  });
}

/**
 * EL PULSO AL CAJÓN, sin decidir si se puede: eso lo decide quien llama.
 * `open-cash-drawer` (con su autorización) y las operaciones de efectivo que
 * ya pasaron la suya (entrada, retiro, pago a proveedor, gasto).
 */
async function patearCajon(payload = {}, dcfg = loadDeviceConfig()) {
    const d = (dcfg && dcfg.drawer) || {};
    const conexion = String(payload?.conexion || d.conexion || 'usb');
    const pulseMs  = Number(payload?.pulseMs || d.pulseMs || 120);
    const pin      = Number(payload?.pin ?? d.pin ?? 0); // 0 default, 1 alternativo
    const cmd = buildDrawerKickCmd({ pulseMs, pin });

    // --- Modo: cajon conectado a la impresora de tickets (lo mas comun) ---
    if (conexion === 'impresora') {
      const printerName = String(
        payload?.printerName ||
        (dcfg && dcfg.printer && (dcfg.printer.ticketPrinterName || dcfg.printer.name)) || ''
      ).trim();
      if (!printerName) {
        return { success: false, error: 'Elige primero la impresora en Configuracion > Impresora de tickets.' };
      }
      try {
        await printRawToPrinter(printerName, cmd);
        return { success: true };
      } catch (e) {
        return { success: false, error: 'No se pudo enviar el pulso a la impresora: ' + (e?.message || String(e)) };
      }
    }

    // --- Modo: cajon por cable / serial (COM) ---
    const portPath = String(payload?.portPath || payload?.path || d.path || '').trim();
    const baudRate = Number(payload?.baudRate || d.baudRate || 9600);
    if (!portPath) {
      return { success: false, error: 'Configura el puerto del cajon en Configuracion > Cajon de dinero.' };
    }
    if (!Number.isFinite(baudRate) || baudRate <= 0) {
      return { success: false, error: 'baudRate invalido.' };
    }

    const result = await new Promise((resolve) => {
      const sp = new SerialPort({ path: portPath, baudRate, autoOpen: false });
      sp.open((openErr) => {
        if (openErr) return resolve({ ok: false, error: openErr.message });
        sp.write(cmd, (writeErr) => {
          if (writeErr) {
            try { sp.close(); } catch {}
            return resolve({ ok: false, error: writeErr.message });
          }
          sp.drain(() => {
            try { sp.close(); } catch {}
            resolve({ ok: true });
          });
        });
      });
    });

    if (!result.ok) {
      return { success: false, error: result.error || 'No se pudo abrir el cajon.' };
    }
    return { success: true };
}

/**
 * Entra o sale efectivo del cajón (entrada, retiro, pago a proveedor o gasto
 * en efectivo): se abre solo, como al cobrar. La operación ya pasó su propio
 * permiso y queda en el corte con su concepto, así que no es una «apertura sin
 * venta» ni pide otra autorización. Sin cajón habilitado no hace nada; si el
 * cajón falla, el movimiento ya quedó registrado y solo se avisa en el log.
 */
async function abrirCajonPorEfectivo(motivo) {
  const d = loadDeviceConfig()?.drawer || {};
  if (!d.enabled) return { abierto: false, motivo: 'sin-cajon' };
  try {
    const r = await patearCajon({});
    if (!r.success) console.warn(`[CAJON] ${motivo}: ${r.error}`);
    return { abierto: !!r.success, error: r.success ? null : r.error };
  } catch (e) {
    console.warn(`[CAJON] ${motivo}: ${e.message}`);
    return { abierto: false, error: e.message };
  }
}

ipcMain.handle('open-cash-drawer', sesion.proteger('open-cash-drawer', async (_event, payload = {}, ses) => {
  try {
    const dcfg = loadDeviceConfig();
    const d = (dcfg && dcfg.drawer) || {};
    const conexion = String(payload?.conexion || d.conexion || 'usb');

    // Disparo automatico al cobrar: respetar "Habilitar" y "Abrir al cobrar".
    if (payload?.reason === 'payment' && (!d.enabled || !d.openOnPayment)) {
      return { success: true, skipped: true };
    }
    /* Guardar el voucher de una venta con tarjeta: lo PIDE quien cobra, así
       que no depende de «Abrir al cobrar»; solo de que haya cajón. */
    if (payload?.reason === 'voucher' && !d.enabled) {
      return { success: true, skipped: true };
    }

    /* ROLES V2. Abrir al COBRAR es de quien vende -antes un Operador no podia,
       y el cajon no se abria tras su cobro-, pero solo si en esta caja acaba de
       haber un cobro. Abrir SIN venta (o "al cobrar" sin cobro) es el gesto del
       robo hormiga: lo autoriza un Encargado o el dueno, y queda en bitacora. */
    /* El voucher cuenta como apertura «al cobrar»: es de la venta que se acaba
       de registrar en esta caja, no una apertura sin venta. */
    const trasCobro = (payload?.reason === 'payment' || payload?.reason === 'voucher')
      && (Date.now() - (ultimoCobro.get(_event.sender.id) || 0)) < 120000;
    if (trasCobro) ultimoCobro.delete(_event.sender.id);
    else {
      const propio = ses.permisos.has(permisos.BUNDLES.CAJON_SIN_VENTA) || !aprobacionesActivas();
      const c = propio ? null : autorizacionEnCanal(_event, ses, payload, 'open-cash-drawer');
      if (!propio && !c) return pideAutorizacion('open-cash-drawer', 'Abrir el cajón sin una venta tiene que autorizarlo un encargado.');
      registrarEventoSeguridad({ userId: ses.userId, autorizadoPor: c ? (c.via === 'APP' ? null : Number(c.autorizadorId) || null) : ses.userId,
        tipo: 'DRAWER_NO_SALE', detalle: c ? (c.via === 'APP' ? `aprobado desde la app por ${c.autorizadorUsuario}` : `autorizó ${c.autorizadorUsuario}`) : 'apertura manual',
      }).catch(() => {});
    }

    return await patearCajon(payload, dcfg);
  } catch (err) {
    console.error('open-cash-drawer:', err);
    return { success: false, error: err?.message || String(err) };
  }
}));

ipcMain.handle('sp-get-daily-sales-last-7-days', sesion.proteger('sp-get-daily-sales-last-7-days', async () => {
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .execute('sp_get_daily_sales_last_7_days');

    console.log('▶ sp_get_daily_sales_last_7_days result:', result.recordset);

    return {
      success: true,
      data: result.recordset || []
    };
  } catch (err) {
    console.error('❌ Error sp_get_daily_sales_last_7_days:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-get-daily-sales-current-month', sesion.proteger('sp-get-daily-sales-current-month', async () => {
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .execute('sp_get_daily_sales_current_month');

    return {
      success: true,
      data: result.recordset || []
    };
  } catch (err) {
    console.error('❌ Error sp_get_daily_sales_current_month:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-get-profit-overview', sesion.proteger('sp-get-profit-overview', async (event, { fromDate, toDate }) => {
  try {
    const pool = await poolPromise;
    const request = pool.request();

    if (fromDate) {
      request.input('from_date', sql.Date, fromDate);
    }
    if (toDate) {
      request.input('to_date', sql.Date, toDate);
    }

    const result = await request.execute('sp_get_profit_overview');

    return {
      success: true,
      data: result.recordset ?? []
    };
  } catch (err) {
    console.error('❌ Error en sp_get_profit_overview:', err);
    return {
      success: false,
      error: err.message
    };
  }
}));

//CIERRE DE CAJA

/** 0061: lo registra electron/ipc/corte-correo.js (más abajo, con los comprobantes). */
let corteCorreo = null;
/** 0068: lo crea el bloque de WhatsApp (más abajo); las comandas lo despiertan. */
let avisosWhatsapp = null;

/*
 * CERRAR UN TURNO (Fase 1).
 *
 *   - Quien cierra es la SESIÓN: `sesion.proteger` sustituye el `user_id` del
 *     payload (canales.ACTOR) y aquí se lee de la sesión directamente.
 *   - El turno se identifica SIEMPRE por `closure_id`: ya no existe «si no
 *     mandaron cuál, cierro el abierto que encuentre».
 *   - Cerrar un turno ajeno exige un comprobante de `security:authorize` para
 *     este canal (PIN de un encargado, o el del propio encargado). Quién
 *     autorizó lo dice el comprobante, no la pantalla.
 *   - `blind`: la pantalla capturó el efectivo sin mostrar el esperado.
 */
ipcMain.handle('sp-close-shift', sesion.proteger('sp-close-shift', async (event, payload, ses) => {
  try {
    const userId = sesion.actorDe(ses);
    const cashDelivered = Number(payload?.cash_delivered ?? payload?.cashDelivered);
    const closureId = Number(payload?.closure_id ?? payload?.closureId);
    /* La caja de ESTE equipo como respaldo, nunca `null`.
       Un `null` aqui hacia que el procedimiento cayera a "la primera caja de
       la tabla" -la Caja 1- y validara el arriendo de una caja ajena. La
       identidad de caja de esta maquina vive en un solo sitio: su
       `device-config`, que es el mismo que se usa al abrir turno y al vender. */
    const registerId = payload?.register_id ?? payload?.registerId
      ?? loadDeviceConfig()?.register?.id ?? null;


    if (!Number.isFinite(userId) || !userId) {
      return { success: false, error: sesion.MENSAJES.SIN_SESION };
    }
    if (!Number.isFinite(cashDelivered)) {
      return { success: false, error: `cash_delivered inválido: ${payload?.cash_delivered ?? payload?.cashDelivered}` };
    }

    const pool = await poolPromise;
    const identCorte = cajaArrendada.identidad();
    const req = pool.request()
      .input('user_id', sql.Int, userId)
      .input('cash_delivered', sql.Decimal(12, 2), cashDelivered)
      .input('register_id', sql.Int, registerId)
      // Nadie cierra el corte de la caja de otro equipo por detras.
      .input('machine_id', sql.NVarChar(64), identCorte.machineId)
      .input('machine_name', sql.NVarChar(120), identCorte.machineName);

    if (!(Number.isFinite(closureId) && closureId > 0)) {
      return { success: false, error: 'Indica el turno que se va a cerrar.' };
    }
    req.input('closure_id', sql.Int, closureId);

    let autorizador = null;
    if (payload?.autorizacion) {
      autorizador = reautenticacion.consumir(String(payload.autorizacion), {
        webContentsId: event.sender.id, actorId: userId, canal: 'sp-close-shift',
      });
      if (!autorizador) return { success: false, error: 'La autorización ya no es válida. Pídela de nuevo.', requiereAutorizacion: true };
    } else if (!aprobacionesActivas() && ses.permisos.has(permisos.BUNDLES.CAJA_CORTES)) {
      /* Aprobaciones apagadas por el cliente (ajustes del addon): quien tiene
         «Cortes de caja» cierra un turno ajeno sin PIN. Se autoriza a si mismo
         y el procedimiento lo deja en bitacora (SHIFT_CLOSED_BY_OTHER). Su
         propio turno no necesita autorizador: el procedimiento lo descarta. */
      autorizador = { autorizadorId: userId };
    }
    req.input('authorized_by', sql.Int, autorizador ? Number(autorizador.autorizadorId) : null);
    req.input('blind_count', sql.Bit, payload?.blind ? 1 : 0);
    /* 0056: lo que se queda en la caja y las notas del cierre. Las notas ya
       venian de la pantalla y aqui se descartaban. */
    const dejaEnCaja = payload?.cash_left == null || payload?.cash_left === '' ? null : Number(payload.cash_left);
    if (dejaEnCaja != null && (!Number.isFinite(dejaEnCaja) || dejaEnCaja < 0)) {
      return { success: false, error: 'Lo que se queda en caja no es válido.' };
    }
    req.input('cash_left', sql.Decimal(12, 2), dejaEnCaja);
    req.input('closing_note', sql.NVarChar(500), payload?.note ? String(payload.note).slice(0, 500) : null);

    const result = await req.execute('sp_close_shift');

    /* El corte ya está cerrado: la nube se entera en el siguiente ciclo, y
       aquí solo se adelanta la captura. Si la nube falla, el corte no. */
    cloudSync.hechosAhora?.();

    /* 0061: el correo del corte a los dueños. Sin esperarlo: el corte ya
       está cerrado y un correo que falla queda pendiente para reenviarse
       desde "Correos de cortes"; nunca deshace ni retrasa el cierre. */
    const cerrado = result.recordset?.[0]?.closure_id;
    if (cerrado && corteCorreo) {
      corteCorreo.enviarCorte(Number(cerrado), userId)
        .then((r) => { if (!r.ok && r.estado !== 'SIN_NUBE') console.warn('[corte-correo]', cerrado, r.error); })
        .catch(() => {});
    }

    return {
      success: true,
      data: result.recordset && result.recordset[0] ? result.recordset[0] : null
    };
  } catch (err) {
    const msg = String(err?.message || '');
    if (msg.includes('REQUIERE_AUTORIZACION')) {
      return { success: false, requiereAutorizacion: true,
        error: 'Este turno es de otra persona. Para cerrarlo, un encargado tiene que autorizarlo con su PIN.' };
    }
    console.error('Error en sp_close_shift:', msg);
    return { success: false, error: msg };
  }
}));

ipcMain.handle('sp-get-actual-folio', async () => {
  try {
    const pool = await poolPromise;
    const result = await pool.request().execute('sp_get_actual_folio');
    const row = result.recordset?.[0] ?? null;
    return { success: true, data: row };
  } catch (err) {
    console.error('Error en sp_get_actual_folio:', err);
    return { success: false, error: err.message };
  }
});



ipcMain.handle('sp-get-active-users', async () => {
  try {
    const pool = await poolPromise;
    const result = await pool.request().query(`
      SELECT id, usuario, rol
      FROM users
      WHERE active = 1
      ORDER BY usuario
    `);
    return { success: true, data: result.recordset };
  } catch (err) {
    console.error('Error sp-get-active-users:', err);
    return { success: false, error: err.message };
  }
});

// ===== Usuarios y permisos =====
/**
 * Los roles que se pueden guardar en `users.rol`.
 *
 * Sale del catálogo y no de una lista escrita aquí a mano: dos listas de roles
 * en dos archivos distintos se separan en la primera prisa, y la que decide los
 * permisos es la del catálogo. Si alguna vez hubiera un rol más, esta pantalla
 * lo ofrecería sola.
 */
const ROLES_VALIDOS = Object.keys(permisos.ROLES);

/**
 * EL ÚLTIMO ADMINISTRADOR NO SE QUEDA SIN SER NADIE.
 *
 * No hay un usuario raíz intocable —eso sería una puerta trasera con otro
 * nombre—, pero sí un invariante: el negocio nunca puede quedarse sin ningún
 * administrador activo. Se comprueba antes de degradar y antes de desactivar,
 * porque las dos cosas dejan el mismo agujero.
 *
 * Y NO, RESTAURAR UN RESPALDO NO ES LA SALIDA
 * -------------------------------------------
 * Es tentador decir «si se quedan fuera, que restauren». No sirve: un respaldo
 * de la semana pasada trae exactamente las mismas credenciales olvidadas, y
 * además tira la semana de ventas. Por eso el agujero se impide, no se repara.
 */
async function quedaOtroAdministrador(pool, idExcluido) {
  const r = await pool.request()
    .input('id', sql.Int, idExcluido)
    .query("SELECT COUNT(*) c FROM users WHERE active = 1 AND rol = 'admin' AND id <> @id");
  return Number(r.recordset[0]?.c ?? 0) > 0;
}

// ===== Alertas: productos agotados (stock 0) =====
ipcMain.handle('alerts:out-of-stock', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(`
      -- Solo los que SE CUENTAN. Un producto por receta tiene stock 0 por
      -- diseno -su disponibilidad sale de los ingredientes- y uno sin
      -- inventario no tiene existencias: los dos aparecian aqui como
      -- "agotados" para siempre, y una alerta que siempre esta encendida deja
      -- de leerse.
      SELECT id, nombre, part_number, stock
      FROM products
      WHERE active = 1 AND inventory_mode = 'DIRECT' AND stock <= 0
      ORDER BY nombre
    `);
    return { success: true, data: r.recordset || [] };
  } catch (e) { console.error('alerts:out-of-stock:', e); return { success: false, error: e.message }; }
});

// ===== Alertas: ventas en $0 (posible anomalia) =====
ipcMain.handle('alerts:zero-sales', async (_e, p = {}) => {
  try {
    const dias = Number(p.dias) || 30;
    const pool = await poolPromise;
    const r = await pool.request()
      .input('dias', sql.Int, dias)
      .query(`
        SELECT TOP 200 s.id, s.datee, s.total, u.usuario
        FROM sales s
        LEFT JOIN users u ON u.id = s.useer_id
        WHERE s.total = 0
          AND s.datee >= DATEADD(DAY, -@dias, CAST(GETDATE() AS DATE))
        ORDER BY s.datee DESC
      `);
    return { success: true, data: r.recordset || [] };
  } catch (e) { console.error('alerts:zero-sales:', e); return { success: false, error: e.message }; }
});

// ===== Alertas: descuadre en corte de caja (robo hormiga) =====
ipcMain.handle('alerts:cash-closures', async (_e, p = {}) => {
  try {
    const dias = Number(p.dias) || 30;
    const start = new Date(Date.now() - dias * 86400000);
    const end = new Date();
    const pool = await poolPromise;
    const r = await pool.request()
      .input('start_date', sql.Date, start)
      .input('end_date', sql.Date, end)
      .execute('sp_get_cash_closures');
    return { success: true, data: r.recordset || [] };
  } catch (e) { console.error('alerts:cash-closures:', e); return { success: false, error: e.message }; }
});

// ===== Alertas: devoluciones por cajero (robo hormiga) =====
ipcMain.handle('alerts:refunds-by-cashier', sesion.proteger('alerts:refunds-by-cashier', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(`
      SELECT sr.user_id, u.usuario, COUNT(*) AS num_devoluciones, SUM(sr.refund_total) AS monto
      FROM sale_refunds sr
      LEFT JOIN users u ON u.id = sr.user_id
      GROUP BY sr.user_id, u.usuario
      ORDER BY num_devoluciones DESC
    `);
    return { success: true, data: r.recordset || [] };
  } catch (e) { console.error('alerts:refunds-by-cashier:', e); return { success: false, error: e.message }; }
}));

// ===== Alertas: credito vencido (cobranza) =====
ipcMain.handle('alerts:overdue-credit', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(`
      /* Vencida = vencimiento + dias de gracia del cliente (misma regla que
         sp_get_customers). */
      SELECT s.customer_id,
             MAX(c.customerName) AS customerName,
             SUM(s.balance) AS deuda_vencida,
             MIN(s.due_date) AS vence,
             MAX(DATEDIFF(DAY, DATEADD(DAY, c.grace_days, s.due_date), CAST(GETDATE() AS DATE))) AS dias_vencido,
             COUNT(*) AS facturas
      FROM sales s
      JOIN customers c ON c.id = s.customer_id
      WHERE UPPER(s.payment_method) = 'CREDITO'
        AND s.balance > 0
        AND s.due_date IS NOT NULL
        AND DATEADD(DAY, c.grace_days, s.due_date) < CAST(GETDATE() AS DATE)
      GROUP BY s.customer_id
      ORDER BY deuda_vencida DESC
    `);
    return { success: true, data: r.recordset || [] };
  } catch (e) { console.error('alerts:overdue-credit:', e); return { success: false, error: e.message }; }
});

// ===== Alertas: stock bajo (punto de reorden fijo) =====
ipcMain.handle('alerts:low-stock', async (_e, p = {}) => {
  try {
    const min = Number(p.min) || 3;
    const pool = await poolPromise;
    const r = await pool.request().input('min', sql.Int, min).query(`
      SELECT id, nombre, part_number, stock
      FROM products
      WHERE active = 1 AND inventory_mode = 'DIRECT' AND stock > 0 AND stock <= @min
      ORDER BY stock ASC, nombre
    `);
    return { success: true, data: r.recordset || [] };
  } catch (e) { console.error('alerts:low-stock:', e); return { success: false, error: e.message }; }
});

// ===== Alertas: conteo total (para el badge del menu) =====
ipcMain.handle('alerts:counts', async (_e, p = {}) => {
  try {
    const min = Number(p.min) || 3;
    const pool = await poolPromise;
    const one = async (text, inputs) => {
      const req = pool.request();
      (inputs || []).forEach(([n, t, v]) => req.input(n, t, v));
      const r = await req.query(text);
      return Number(r.recordset[0]?.c || 0);
    };
    // Mismo criterio que las listas: si el contador y la lista no cuentan lo
    // mismo, la cabecera dice 3 y el detalle ensena 1.
    const agotados   = await one(`SELECT COUNT(*) c FROM products WHERE active=1 AND inventory_mode='DIRECT' AND stock<=0`);
    const lowstock   = await one(`SELECT COUNT(*) c FROM products WHERE active=1 AND inventory_mode='DIRECT' AND stock>0 AND stock<=@min`, [['min', sql.Int, min]]);
    const cero       = await one(`SELECT COUNT(*) c FROM sales WHERE total=0 AND datee>=DATEADD(DAY,-30,CAST(GETDATE() AS DATE))`);
    const vencidos   = await one(`SELECT COUNT(DISTINCT s.customer_id) c FROM sales s JOIN customers cu ON cu.id = s.customer_id WHERE UPPER(s.payment_method)='CREDITO' AND s.balance>0 AND s.due_date IS NOT NULL AND DATEADD(DAY, cu.grace_days, s.due_date)<CAST(GETDATE() AS DATE)`);
    const descuadres = await one(`SELECT COUNT(*) c FROM cash_closures WHERE difference<>0 AND CAST(create_date AS DATE)>=DATEADD(DAY,-30,CAST(GETDATE() AS DATE))`);
    let reorden = 0;
    try {
      const rr = await pool.request()
        .input('dias_ventana', sql.Int, 30).input('dias_alerta', sql.Int, 7).input('dias_objetivo', sql.Int, 30)
        .execute('sp_reorder_suggestions');
      reorden = (rr.recordset || []).length;
    } catch { /* si el SP no existe aun */ }
    /* Cuantos productos hay, sin mas. Inicio lo necesita para saber si
       ofrecer QuickStart, y no merece un canal propio: esta consulta ya
       existe y ya viaja. NO entra en `total`: un catalogo vacio no es una
       alerta de inventario, es una instalacion recien nacida. */
    const productos = await one(`SELECT COUNT(*) c FROM products WHERE active=1`);
    const total = agotados + lowstock + cero + vencidos + descuadres + reorden;
    return { success: true, data: { agotados, lowstock, cero, vencidos, descuadres, reorden, productos, total } };
  } catch (e) { console.error('alerts:counts:', e); return { success: false, error: e.message }; }
});

/**
 * EL KARDEX DE UN PRODUCTO.
 *
 * De donde salio cada pieza. Hacia falta para poder ENSEÑAR la trazabilidad
 * de la existencia inicial: sin esto, que la carga deje un movimiento con su
 * fecha, su responsable y su numero de carga es un dato que existe y que
 * nadie puede ver, y lo que no se puede ver no se puede auditar.
 */
/* 1.5.8 · La ganancia que se puso en la última compra del producto (y su
   costo), para el desglose de Editar producto. Es costo: pide VER_COSTOS. */
ipcMain.handle('inventory:ultima-compra', sesion.proteger('inventory:ultima-compra', async (_e, p = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('product_id', sql.Int, Number(p.productId) || 0)
      .query(`SELECT TOP 1 d.profit_percent, d.unitary_price, d.factor_to_base, c.datee
                FROM dbo.purchase_detail d
                JOIN dbo.purchase c ON c.id = d.puchase_id
               WHERE d.product_id = @product_id AND d.unitary_price > 0
               ORDER BY c.datee DESC, d.id DESC`);
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) {
    console.error('inventory:ultima-compra:', e.message);
    return { success: false, error: e.message };
  }
}));

ipcMain.handle('inventory:movements', sesion.proteger('inventory:movements', async (_e, p = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('product_id', sql.Int, Number(p.productId) || 0)
      .input('tope', sql.Int, Number(p.tope) || 100)
      .query(`SELECT TOP (@tope) m.id, m.product_id, m.typee, m.reference, m.quantity,
                     m.datee, m.descriptionn, m.source, m.unit_cost
                FROM dbo.inventory_movements m
               WHERE m.product_id = @product_id
               ORDER BY m.datee DESC, m.id DESC`);
    return { success: true, data: r.recordset ?? [] };
  } catch (e) {
    console.error('inventory:movements:', e);
    return { success: false, error: e.message };
  }
}));

// ===== Conteo fisico: aplicar ajustes de inventario =====
ipcMain.handle('inventory:apply-count', sesion.proteger('inventory:apply-count', async (_e, p = {}, s) => {
  try {
    const items = Array.isArray(p.items) ? p.items : [];
    if (!items.length) return { success: false, error: 'No hay conteos para aplicar.' };
    const pool = await poolPromise;
    let ajustados = 0;
    /* El ajuste vive en sp_inventory_count_apply (0045): atomico, con la fila
       bloqueada, y el mismo que usan los reportes de las Pantallas de
       inventario. Antes era SQL suelto aqui. */
    for (const it of items) {
      const pid = Number(it.product_id);
      const fisico = Number(it.fisico);
      if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(fisico) || fisico < 0) continue;
      const r = await pool.request()
        .input('product_id', sql.Int, pid)
        .input('fisico', sql.Decimal(12, 2), fisico)
        .input('user_id', sql.Int, s?.userId ?? null)
        .execute('sp_inventory_count_apply');
      if (Number(r.recordset?.[0]?.diferencia ?? 0) !== 0) ajustados++;
    }
    return { success: true, ajustados };
  } catch (e) { console.error('inventory:apply-count:', e); return { success: false, error: e.message }; }
}));

// ===== Alertas: reorden inteligente =====
ipcMain.handle('alerts:reorder', async (_e, p = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('dias_ventana',  sql.Int, Number(p.dias_ventana)  || 30)
      .input('dias_alerta',   sql.Int, Number(p.dias_alerta)   || 7)
      .input('dias_objetivo', sql.Int, Number(p.dias_objetivo) || 30)
      .execute('sp_reorder_suggestions');
    return { success: true, data: r.recordset || [] };
  } catch (e) {
    console.error('alerts:reorder:', e);
    return { success: false, error: e.message };
  }
});

// ===== 0090: el pedido sugerido, por proveedor =====
// Lo que se acaba (mismas reglas que el reorden) con su proveedor, cuanto pedir
// redondeado a la presentacion de compra y el ultimo costo. Solo lee: la compra
// la registra la persona en Compras.
ipcMain.handle('compras:pedido-sugerido', sesion.proteger('compras:pedido-sugerido', async (_e, p = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('dias_alerta',   sql.Int, Number(p.dias_alerta)   || 7)
      .input('dias_objetivo', sql.Int, Number(p.dias_objetivo) || 7)
      .execute('sp_purchase_order_suggestions');
    return { success: true, data: r.recordset || [] };
  } catch (e) {
    console.error('compras:pedido-sugerido:', e);
    return { success: false, error: 'No se pudo armar el pedido sugerido.' };
  }
}));

// ===== 0092: compras que aprenden =====
// Lo que se le compro a cada proveedor (presentacion, precio, ganancia,
// cantidades) para llenar la compra y avisar de una captura fuera de lo normal.
ipcMain.handle('compras:memoria', sesion.proteger('compras:memoria', async (_e, p = {}) => {
  try {
    const supplierId = Number(p.supplier_id) || 0;
    if (!supplierId) return { success: true, data: [] };
    const pool = await poolPromise;
    const r = await pool.request().input('supplier_id', sql.Int, supplierId).execute('sp_compra_memoria');
    return { success: true, data: r.recordset || [] };
  } catch (e) {
    console.error('compras:memoria:', e);
    return { success: false, error: 'No se pudo leer lo comprado antes a este proveedor.' };
  }
}));

// Costos que subieron y precios (pieza o paquete) que ya no cubren el costo.
ipcMain.handle('alertas:costos', sesion.proteger('alertas:costos', async (_e, p = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('dias', sql.Int, Number(p.dias) || 60)
      .input('subida_pct', sql.Decimal(6, 2), Number(p.subida_pct) || 5)
      .execute('sp_alertas_costos');
    return { success: true, data: r.recordset || [] };
  } catch (e) {
    console.error('alertas:costos:', e);
    return { success: false, error: 'No se pudieron revisar los costos.' };
  }
}));

// El pedido sugerido se mando (WhatsApp) o se copio: con la compra que llega
// despues se mide cuanto tarda el proveedor en surtir.
ipcMain.handle('compras:pedido-enviado', sesion.proteger('compras:pedido-enviado', async (_e, p = {}, ses) => {
  try {
    const supplierId = Number(p.supplier_id) || 0;
    if (!supplierId) return { success: false, error: 'Falta el proveedor.' };
    const via = ['WHATSAPP', 'COPIA'].includes(String(p.via || '').toUpperCase()) ? String(p.via).toUpperCase() : 'COPIA';
    const pool = await poolPromise;
    /* Copiar y luego mandar el mismo pedido no son dos pedidos: uno por proveedor cada 2 horas. */
    await pool.request()
      .input('s', sql.Int, supplierId).input('v', sql.VarChar(12), via)
      .input('n', sql.Int, Math.max(0, Number(p.lineas) || 0)).input('u', sql.Int, sesion.actorDe(ses))
      .query(`IF NOT EXISTS (SELECT 1 FROM dbo.purchase_order_sent WHERE supplier_id = @s AND sent_at >= DATEADD(HOUR, -2, SYSDATETIME()))
                INSERT INTO dbo.purchase_order_sent (supplier_id, via, lineas, user_id) VALUES (@s, @v, @n, @u);`);
    return { success: true };
  } catch (e) {
    console.error('compras:pedido-enviado:', e);
    return { success: false, error: 'No se pudo anotar el pedido.' };
  }
}));

ipcMain.handle('users:list', sesion.proteger('users:list', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(`
      SELECT id, usuario, rol, active, creation_date
      FROM users
      ORDER BY active DESC, usuario
    `);
    return { success: true, data: r.recordset };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('users:create', sesion.proteger('users:create', async (_e, p = {}) => {
  try {
    const usuario = String(p.usuario ?? '').trim();
    const password = String(p.password ?? '');
    const rol = String(p.rol ?? 'cajero').trim().toLowerCase();
    if (usuario.length < 3) return { success: false, error: 'El usuario debe tener al menos 3 caracteres.' };
    if (password.length < 6) return { success: false, error: 'La contrasena debe tener al menos 6 caracteres.' };
    if (!ROLES_VALIDOS.includes(rol)) return { success: false, error: 'Rol invalido.' };

    const pool = await poolPromise;
    const dup = await pool.request().input('u', sql.NVarChar(50), usuario).query('SELECT 1 FROM users WHERE usuario = @u');
    if (dup.recordset.length) return { success: false, error: 'Ese usuario ya existe.' };

    await pool.request()
      .input('usuario', sql.NVarChar(50), usuario)
      .input('hash', sql.NVarChar(255), contrasenas.hashear(password))
      .input('rol', sql.NVarChar(20), rol)
      .query(`INSERT INTO users (usuario, password_hash, rol, active, creation_date)
              VALUES (@usuario, @hash, @rol, 1, GETDATE())`);
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('users:update-role', sesion.proteger('users:update-role', async (_e, p = {}) => {
  try {
    const id = Number(p.id);
    const rol = String(p.rol ?? '').trim().toLowerCase();
    if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'id invalido.' };
    if (!ROLES_VALIDOS.includes(rol)) return { success: false, error: 'Rol invalido.' };
    const pool = await poolPromise;
    if (rol !== 'admin') {
      const t = await pool.request().input('id', sql.Int, id)
        .query('SELECT rol, active FROM users WHERE id = @id');
      const antes = t.recordset[0];
      if (antes?.rol === 'admin' && antes?.active && !(await quedaOtroAdministrador(pool, id))) {
        return { success: false, error: 'Debe quedar al menos un administrador.' };
      }
    }
    await pool.request().input('id', sql.Int, id).input('rol', sql.NVarChar(20), rol)
      .query('UPDATE users SET rol = @rol WHERE id = @id');
    /* Sube la revision: las sesiones abiertas en otras cajas recalculan sus
       permisos en segundos, sin que nadie cierre sesion. Y esta caja no espera
       ni esos segundos, porque el cambio lo acaba de hacer ella. */
    await pool.request().execute('sp_bump_security_revision');
    sesion.invalidarRevision();
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('users:reset-password', sesion.proteger('users:reset-password', async (_e, p = {}) => {
  try {
    const id = Number(p.id);
    const password = String(p.password ?? '');
    if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'id invalido.' };
    if (password.length < 6) return { success: false, error: 'La contrasena debe tener al menos 6 caracteres.' };
    const pool = await poolPromise;
    await pool.request().input('id', sql.Int, id).input('hash', sql.NVarChar(255), contrasenas.hashear(password))
      .query(`UPDATE users SET password_hash = @hash WHERE id = @id`);
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}));

/* Permisos adicionales por persona (0056). Solo SUMAN a los de su rol y solo
   los de OTORGABLES: el catalogo lo decide el binario, no la base. Devuelve,
   por usuario, sus extras y lo que su rol ya trae (la pantalla no ofrece lo
   que ya tiene). */
ipcMain.handle('users:permissions', sesion.proteger('users:permissions', async () => {
  try {
    const pool = await poolPromise;
    const u = await pool.request().query('SELECT id, rol FROM users');
    const extras = {};
    try {
      const r = await pool.request().query(`IF OBJECT_ID(N'dbo.user_permissions','U') IS NOT NULL
        SELECT user_id, permiso FROM dbo.user_permissions;`);
      for (const x of r.recordset || []) (extras[x.user_id] ||= []).push(x.permiso);
    } catch { /* base sin 0056: nadie tiene extras */ }
    const catalogo = permisos.OTORGABLES.map(clave => ({
      clave, nombre: permisos.DESCRIPCIONES[clave]?.[0] || clave, descripcion: permisos.DESCRIPCIONES[clave]?.[1] || '',
    }));
    /* 0077 · Lo que la pantalla ofrece: casillas de «qué puede hacer» y
       opciones de «qué puede ver». Sale de permisos.js, igual que la autorización. */
    const ajustes = { hacer: permisos.HACER, ver: permisos.VER, ajustables: permisos.AJUSTABLES };
    const usuarios = (u.recordset || []).map(x => {
      const deRol = permisos.permisosDeRol(x.rol);
      const propios = extras[x.id] || [];
      const efectivos = permisos.permisosDeUsuario(x.rol, propios);
      return {
        id: x.id,
        extras: propios.filter(p => permisos.OTORGABLES.includes(p) && !deRol.has(p)),
        deRol: permisos.OTORGABLES.filter(p => deRol.has(p)),
        /* De lo ajustable: lo que trae su puesto y lo que tiene de verdad. */
        puesto: permisos.AJUSTABLES.filter(p => deRol.has(p)),
        tiene: permisos.AJUSTABLES.filter(p => efectivos.has(p)),
        todos: permisos.normalizarRol(x.rol) === 'admin',
      };
    });
    return { success: true, data: { catalogo, usuarios, ajustes } };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('users:set-permissions', sesion.proteger('users:set-permissions', async (_e, p = {}, ses) => {
  try {
    const id = Number(p.id);
    if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'id invalido.' };
    const pool = await poolPromise;
    const t = await pool.request().input('id', sql.Int, id).query('SELECT rol FROM users WHERE id = @id');
    if (!t.recordset[0]) return { success: false, error: 'Ese usuario no existe.' };
    const deRol = permisos.permisosDeRol(t.recordset[0].rol);
    let guardar;
    if (Array.isArray(p.tiene)) {
      /* 0077 · La pantalla manda lo que la persona DEBE tener de lo ajustable.
         Se guarda solo la diferencia con su puesto: lo que se le da (PERMISO)
         y lo que se le quita (-PERMISO). Lo que no es ajustable se conserva. */
      const tiene = new Set(p.tiene.map(String));
      const raros = [...tiene].filter(x => !permisos.AJUSTABLES.includes(x));
      if (raros.length) return { success: false, error: `Permiso no ajustable: ${raros.join(', ')}` };
      if (tiene.has(permisos.BUNDLES.REPORTES_VER)) tiene.add(permisos.BUNDLES.VER_NUMEROS_DIA);
      const previos = (await pool.request().input('id', sql.Int, id).query(`IF OBJECT_ID(N'dbo.user_permissions','U') IS NOT NULL
        SELECT permiso FROM dbo.user_permissions WHERE user_id = @id;`)).recordset?.map(r => r.permiso) || [];
      const fuera = previos.filter(x => !permisos.AJUSTABLES.includes(x.replace(/^-/, '')) && permisos.OTORGABLES.includes(x) && !deRol.has(x));
      /* La base es su puesto MÁS lo no ajustable que ya tenía (un «Supervisar
         ventas» viejo trae devoluciones, retiros...): contra eso se calcula. */
      const base = permisos.permisosDeUsuario(t.recordset[0].rol, fuera);
      guardar = [...fuera];
      for (const x of permisos.AJUSTABLES) {
        if (tiene.has(x) && !base.has(x)) guardar.push(x);
        if (!tiene.has(x) && base.has(x)) guardar.push('-' + x);
      }
    } else {
      const pedidos = [...new Set((Array.isArray(p.permisos) ? p.permisos : []).map(String))];
      const raros = pedidos.filter(x => !permisos.OTORGABLES.includes(x));
      if (raros.length) return { success: false, error: `Permiso no otorgable: ${raros.join(', ')}` };
      guardar = pedidos.filter(x => !deRol.has(x));
    }
    const actor = sesion.actorDe(ses);
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      await new sql.Request(tx).input('id', sql.Int, id).query('DELETE FROM dbo.user_permissions WHERE user_id = @id');
      for (const permiso of guardar) {
        await new sql.Request(tx).input('id', sql.Int, id).input('p', sql.VarChar(40), permiso).input('por', sql.Int, actor)
          .query('INSERT INTO dbo.user_permissions (user_id, permiso, granted_by) VALUES (@id, @p, @por)');
      }
      await tx.commit();
    } catch (e) { await tx.rollback().catch(() => {}); throw e; }
    // Igual que un cambio de rol: las sesiones abiertas recalculan en segundos.
    await pool.request().execute('sp_bump_security_revision');
    sesion.invalidarRevision();
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}));

/* PIN personal de un usuario (el mismo que usa Local Host). Lo fija un
   administrador; el PIN nunca vuelve al renderer ni se escribe en logs. */
ipcMain.handle('users:set-pin', sesion.proteger('users:set-pin', async (_e, p = {}, ses) => {
  try {
    const id = Number(p.id);
    if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'id invalido.' };
    const r = await pinPos.fijar(id, String(p.pin ?? ''), sesion.actorDe(ses));
    return r.ok ? { success: true } : { success: false, error: r.error };
  } catch (e) { return { success: false, error: e.message }; }
}));

/* Quién tiene PIN: solo sí/no por usuario. */
ipcMain.handle('users:pin-status', sesion.proteger('users:pin-status', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(`
      SELECT a.user_id AS id FROM dbo.trabajadores_acceso a
       WHERE a.user_id IS NOT NULL AND a.pin_hash IS NOT NULL AND a.revocado_en IS NULL;`);
    return { success: true, data: (r.recordset || []).map(x => x.id) };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('users:set-active', sesion.proteger('users:set-active', async (_e, p = {}) => {
  try {
    const id = Number(p.id);
    const active = p.active ? 1 : 0;
    if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'id invalido.' };
    const pool = await poolPromise;
    if (!active) {
      const t = await pool.request().input('id', sql.Int, id).query('SELECT rol FROM users WHERE id = @id');
      if (t.recordset[0]?.rol === 'admin' && !(await quedaOtroAdministrador(pool, id))) {
        return { success: false, error: 'No puedes desactivar al único administrador.' };
      }
    }
    await pool.request().input('id', sql.Int, id).input('a', sql.Bit, active)
      .query('UPDATE users SET active = @a WHERE id = @id');
    /* Desactivar a alguien tiene que cortarle las acciones AHORA, no cuando
       cierre sesión. La revisión hace que su propia sesión se descarte en la
       siguiente comprobación. */
    await pool.request().execute('sp_bump_security_revision');
    sesion.invalidarRevision();
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}));

// Pago a Proveedores

/* LA PUERTA UNICA para pagar a un proveedor (Proveedores, Compras y la
   "salida de efectivo" de Venta). Antes Venta hacia un WITHDRAW y un INSERT
   directo (`sp-pay-supplier`), fuera de toda transaccion: se retiro. */
ipcMain.handle('sp-register-supplier-payment', sesion.proteger('sp-register-supplier-payment', async (event, payload, ...resto) => {
  try {
    const ses = resto.length ? resto[resto.length - 1] : null;
    const op = cajaDeLaOperacion(payload);
    const pool = await poolPromise;
    const result = await pool.request()
      .input('user_id',        sql.Int,          sesion.actorDe(ses))
      .input('supplier_id',    sql.Int,          payload.supplier_id)
      .input('purchase_id',    sql.Int,          payload.purchase_id ?? null)
      .input('amount',         sql.Decimal(10,2),payload.amount)
      .input('payment_method', sql.NVarChar(50), payload.payment_method)
      .input('note',           sql.NVarChar(255),payload.note || null)
      .input('register_id',    sql.Int,          op.registerId)
      .input('machine_id',     sql.NVarChar(64), op.machineId)
      .input('machine_name',   sql.NVarChar(120),op.machineName)
      .execute('sp_register_supplier_payment');

    /* Solo si sale del cajón: una transferencia al proveedor no lo abre. */
    const cajon = String(payload.payment_method || '').toUpperCase() === 'EFECTIVO'
      ? await abrirCajonPorEfectivo('pago a proveedor') : null;
    return { success: true, data: result.recordset[0] ?? null, cajon };
  } catch (err) {
    console.error('sp_register_supplier_payment:', err);
    return { success: false, error: err.message };
  }
}));

/* RETIRO DE CAJA (dinero que cambia de lugar). Un gasto va por
   `egresos:registrar` y un pago a proveedor por `sp-register-supplier-payment`. */
ipcMain.handle('sp-register-cash-out', sesion.proteger('sp-register-cash-out', async (event, payload, ...resto) => {
  try {
    const ses = resto.length ? resto[resto.length - 1] : null;
    const op = cajaDeLaOperacion(payload);
    const pool = await poolPromise;

    const result = await pool.request()
      .input('user_id', sql.Int, sesion.actorDe(ses))
      .input('amount', sql.Decimal(10,2), payload.amount)
      .input('note', sql.NVarChar(255), payload.note || null)
      .input('register_id', sql.Int, op.registerId)
      .input('machine_id', sql.NVarChar(64), op.machineId)
      .input('machine_name', sql.NVarChar(120), op.machineName)
      .execute('sp_register_cash_out');

    const cajon = await abrirCajonPorEfectivo('retiro');
    return { success: true, data: result.recordset?.[0] ?? null, cajon };
  } catch (err) {
    console.error('sp_register_cash_out:', err);
    return { success: false, error: err.message };
  }
}));

/* ENTRADA DE EFECTIVO (0076): cambio del banco, dinero del dueno, un prestamo.
   Espejo del retiro: DEPOSIT, y el corte lo suma en «Otras entradas». */
ipcMain.handle('sp-register-cash-in', sesion.proteger('sp-register-cash-in', async (event, payload, ...resto) => {
  try {
    const ses = resto.length ? resto[resto.length - 1] : null;
    const op = cajaDeLaOperacion(payload);
    const pool = await poolPromise;

    const result = await pool.request()
      .input('user_id', sql.Int, sesion.actorDe(ses))
      .input('amount', sql.Decimal(10,2), payload.amount)
      .input('concept', sql.NVarChar(60), payload.concept || null)
      .input('note', sql.NVarChar(255), payload.note || null)
      .input('register_id', sql.Int, op.registerId)
      .input('machine_id', sql.NVarChar(64), op.machineId)
      .input('machine_name', sql.NVarChar(120), op.machineName)
      .execute('sp_register_cash_in');

    const cajon = await abrirCajonPorEfectivo('entrada de efectivo');
    return { success: true, data: result.recordset?.[0] ?? null, cajon };
  } catch (err) {
    console.error('sp_register_cash_in:', err);
    return { success: false, error: err.message };
  }
}));


async function loadSaleFromDbWithSp(saleId) {
  const pool = await poolPromise;

  const result = await pool
    .request()
    .input('sale_id', sql.Int, saleId)
    .execute('sp_get_sale_ticket');

  const headerSet = result.recordsets[0] || [];
  const linesSet  = result.recordsets[1] || [];

  if (!headerSet.length) {
    throw new Error(`No se encontró la venta ${saleId}`);
  }

  return {
    header: headerSet[0],
    lines: linesSet,
  };
}

function ensureTicketsDir() {
  const baseDir = path.join(app.getPath('documents'), 'TicketsPOS');
  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  return baseDir;
}

function formatDateTimeEsMX(d) {
  if (!d) return "";
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("es-MX", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function money(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0.00";
  return n.toFixed(2);
}

async function generateSaleTicketPdf(header, lines, extras = {}) {
  await ensureBusinessConfig();

  // MISMO constructor que la impresion. Antes habia dos copias con el mismo
  // error de IVA y el mismo logo ajeno: arreglar una dejaba la otra rota.
  const profile=receiptProfile('sale');
  const paperWidthMm=profile.width;
  const fecha = (typeof formatDateTimeEsMX === "function")
    ? formatDateTimeEsMX(header?.datee) : String(header?.datee ?? "");

  const filledHtml = buildTicketHtmlFromTemplate(header,lines,extras);

  const pdfPath = path.join(ensureTicketsDir(), `ticket_${header.id}.pdf`);
  await htmlToPdf(filledHtml, {
    outPath: pdfPath,
    // El alto lo decide el contenido; el ancho, el papel configurado.
    pageSize: { widthMm: paperWidthMm, heightMm: profile.height || 279.4 },
    printBackground: true,
  });
  return pdfPath;
}

ipcMain.handle("generate-sale-pdf", sesion.proteger("generate-sale-pdf", async (event, payload) => {
  try {
    const { saleId, pagado, cambio } =
      typeof payload === "object"
        ? payload
        : { saleId: payload, pagado: null, cambio: null };

    if (!saleId) {
      throw new Error("ID de venta no proporcionado");
    }

    const { header, lines } = await loadSaleFromDbWithSp(saleId);

    const pdfPath = await generateSaleTicketPdf(header, lines, {
      pagado,
      cambio,
    });

    await shell.openPath(pdfPath);
    return { success: true, path: pdfPath };
  } catch (err) {
    console.error("❌ Error generate-sale-pdf:", err);
    return { success: false, error: err.message || "Error al generar PDF" };
  }
}));

ipcMain.handle('sp-get-sales', async (_event, payload = {}) => {
  try {
    const { start_date = null, end_date = null } = payload;
    const pool = await poolPromise;

    const result = await pool.request()
      .input('start_date', sql.Date, start_date)
      .input('end_date',   sql.Date, end_date)
      .execute('sp_get_sales_filtered');

    /* 0077 · «Qué puede ver · Ventas: solo las suyas». Sin VER_VENTAS_TODOS
       la lista trae únicamente lo que vendió esta persona. Sin sesión, nada. */
    const ses = sesion.de(_event.sender.id);
    let filas = result.recordset ?? [];
    if (!ses) filas = [];
    else if (!ses.permisos.has(permisos.BUNDLES.VER_VENTAS_TODOS)) filas = filas.filter(v => Number(v.useer_id) === Number(ses.userId));
    return { success: true, data: filas };
  } catch (err) {
    console.error('❌ sp-get-sales:', err);
    return { success: false, error: err.message };
  }
});


ipcMain.handle('export-sales-pdf', sesion.proteger('export-sales-pdf', async (_event, payload = {}) => {
  try {
    const { start_date = null, end_date = null } = payload;

    const pool = await poolPromise;
    const result = await pool.request()
      .input('start_date', sql.Date, start_date)
      .input('end_date',   sql.Date, end_date)
      .execute('sp_get_sales_filtered');

    const sales = result.recordset ?? [];
    if (!sales.length) {
      return { success: false, error: 'No hay ventas en ese rango.' };
    }

    const cfg = await ensureBusinessConfig();

    const docs = [];
    for (const s of sales) {
      const { header, lines } = await loadSaleFromDbWithSp(s.id);
      docs.push({ header, lines });
    }

    const pdfPath = await generateSalesBatchA4Pdf(docs, { businessConfig: cfg, start_date, end_date });
    await shell.openPath(pdfPath); 
    return { success: true, count: 1, paths: [pdfPath] };

  } catch (err) {
    console.error('export-sales-pdf:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-get-open-shift', async (event, payload = {}) => {
  try {
    payload = payload ?? {};
    const pool = await poolPromise;
    const result = await pool.request()
      .input('user_id', sql.Int, payload.user_id)
      .input('date', sql.Date, payload.date || null) 
      .input('register_id', sql.Int, payload.register_id ?? null)
      .execute('sp_get_open_shift');

    return { success: true, data: result.recordset?.[0] ?? null };
  } catch (err) {
    console.error('❌ sp_get_open_shift:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('sp-open-shift', sesion.proteger('sp-open-shift', async (event, payload, ses) => {
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      /* Fase 1: quien abre es la sesión (el payload ya llega corregido por
         canales.ACTOR; aquí se lee de la fuente directamente). */
      .input('user_id', sql.Int, sesion.actorDe(ses))
      .input('opening_cash', sql.Decimal(12,2), Number(payload.opening_cash ?? 0))
      // El servicio manda `opening_note`, con el mismo nombre que el
      // parametro del procedimiento. Este handler solo leia `note`, asi que la
      // nota que escribe el cajero al abrir el turno se perdia en silencio.
      .input('opening_note', sql.NVarChar(255), payload.opening_note ?? payload.note ?? null)
      .input('opening_user_id', sql.Int, sesion.actorDe(ses))
      .input('register_id', sql.Int, payload.register_id ?? null)
      // Abrir turno en una caja ajena crearia un turno compartido entre dos
      // equipos. Lo rechaza el procedimiento, no la pantalla.
      .input('machine_id', sql.NVarChar(64), cajaArrendada.identidad().machineId)
      .input('machine_name', sql.NVarChar(120), cajaArrendada.identidad().machineName)
      .execute('sp_open_shift');

    return { success: true, data: result.recordset?.[0] ?? null };
  } catch (err) {
    console.error('sp_open_shift:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-update-sale', sesion.proteger('sp-update-sale', async (event, payload) => {
  try {
    const saleId = Number(payload?.sale_id ?? payload?.saleId ?? 0);
    const userId = Number(payload?.user_id ?? payload?.userId ?? 0);
    const items = payload?.items ?? [];
    const note = payload?.note ?? null;

    if (!Number.isFinite(saleId) || saleId <= 0) throw new Error('sale_id inválido.');
    if (!Number.isFinite(userId) || userId <= 0) throw new Error('user_id inválido.');
    if (!Array.isArray(items) || items.length === 0) throw new Error('La venta no tiene partidas.');

    const pool = await poolPromise;

    // TVP (mismo tipo que usas en register sale)
    // El nombre del tipo es OBLIGATORIO para msnodesqlv8: sin el, la llamada
    // falla con "Catalog or schema name of XML schema collection...", un
    // mensaje que no menciona el problema real.
    const tvp = new sql.Table('dbo.SaleDetailType');
    tvp.columns.add('product_id', sql.Int, { nullable: false });
    tvp.columns.add('quantity',   sql.Decimal(12, 2), { nullable: false });
    tvp.columns.add('unit_price', sql.Decimal(10, 2), { nullable: false });

    for (const it of items) {
      const pid = Number(it.productId ?? it.product_id);
      const qty = Number(it.qty ?? it.quantity);
      const up  = Number(it.unitPrice ?? it.unit_price);

      if (!Number.isFinite(pid) || pid <= 0) throw new Error('Producto inválido en detalle.');
      if (!Number.isFinite(qty) || qty <= 0) throw new Error('Cantidad inválida en detalle.');
      if (!Number.isFinite(up)  || up < 0)   throw new Error('Precio inválido en detalle.');

      tvp.rows.add(pid, qty, up);
    }

    /* La diferencia se cobra o se devuelve en ESTA caja (0049): el turno se
       busca por caja, no por quien lo abrio. */
    const op = cajaDeLaOperacion(payload);
    const req = pool.request()
      .input('sale_id',     sql.Int, saleId)
      .input('user_id',     sql.Int, userId)
      .input('SaleDetails', tvp)
      .input('note',        sql.NVarChar(250), note)
      .input('register_id', sql.Int, op.registerId)
      .input('machine_id',  sql.NVarChar(64), op.machineId)
      .input('machine_name', sql.NVarChar(120), op.machineName);

    const result = await req.execute('sp_update_sale');

    return {
      success: true,
      data: result.recordset ?? []
    };
  } catch (err) {
    console.error('❌ Error en sp_update_sale:', err);
    return { success: false, error: err?.message || String(err) };
  }
}));

ipcMain.handle('sp-get-sale-by-folio', async (event, payload) => {
  try {
    const saleId =
      typeof payload === 'number' ? payload :
      typeof payload === 'string' ? Number(payload) :
      Number(payload?.sale_id ?? payload?.saleId ?? payload?.id ?? 0);

    if (!Number.isFinite(saleId) || saleId <= 0) {
      throw new Error('Folio inválido.');
    }

    const pool = await poolPromise;

    const req = pool.request()
      .input('sale_id', sql.Int, saleId);

    const result = await req.execute('sp_get_sale_by_folio');

    const header = result.recordsets?.[0]?.[0] ?? null;
    const details = result.recordsets?.[1] ?? [];

    return {
      success: true,
      data: { header, details }
    };
  } catch (err) {
    console.error('❌ Error en sp_get_sale_by_folio:', err);
    return { success: false, error: err?.message || String(err) };
  }
});

ipcMain.handle('sp-refund-sale', sesion.proteger('sp-refund-sale', async (event, payload) => {
  try {
    const saleId = Number(payload?.sale_id ?? payload?.saleId ?? 0);
    const userId = Number(payload?.user_id ?? payload?.userId ?? 0);
    const paymentMethod = String(payload?.payment_method ?? payload?.paymentMethod ?? 'EFECTIVO');
    const items = payload?.items ?? [];
    const note = payload?.note ?? null;
    /* 0065: el motivo es obligatorio; SQL lo vuelve a exigir. */
    const motivo = String(payload?.motivo ?? '').trim().slice(0, 40);
    if (!motivo) throw new Error('Elige el motivo de la devolución.');
    const applyNetUpdate = payload?.apply_net_update ? 1 : 0;
    const opDev = cajaDeLaOperacion(payload);

    if (!Number.isFinite(saleId) || saleId <= 0) throw new Error('sale_id inválido.');
    if (!Number.isFinite(userId) || userId <= 0) throw new Error('user_id inválido.');
    if (!Array.isArray(items) || items.length === 0) throw new Error('El reembolso no tiene partidas.');

    const pool = await poolPromise;

    // El nombre del tipo es OBLIGATORIO para msnodesqlv8: sin el, la llamada
    // falla con "Catalog or schema name of XML schema collection...", un
    // mensaje que no menciona el problema real.
    const tvp = new sql.Table('dbo.SaleDetailType');
    tvp.columns.add('product_id', sql.Int, { nullable: false });
    tvp.columns.add('quantity',   sql.Decimal(12, 2), { nullable: false });
    tvp.columns.add('unit_price', sql.Decimal(10, 2), { nullable: false });

    for (const it of items) {
      const pid = Number(it.productId ?? it.product_id);
      const qty = Number(it.qty ?? it.quantity);
      const up  = Number(it.unitPrice ?? it.unit_price ?? 0);

      if (!Number.isFinite(pid) || pid <= 0) throw new Error('Producto inválido en reembolso.');
      if (!Number.isFinite(qty) || qty <= 0) throw new Error('Cantidad inválida en reembolso.');
      if (!Number.isFinite(up)  || up < 0)   throw new Error('Precio inválido en reembolso.');

      tvp.rows.add(pid, qty, up);
    }

    const req = pool.request()
      .input('sale_id',        sql.Int, saleId)
      .input('user_id',        sql.Int, userId)
      .input('payment_method', sql.NVarChar(50), paymentMethod)
      .input('RefundDetails',  tvp)
      .input('note',           sql.NVarChar(250), note)
      .input('apply_net_update', sql.Bit, applyNetUpdate ? 1 : 0)
      /* El efectivo sale de ESTA caja (0049), no del turno de quien lo abrio. */
      .input('register_id',    sql.Int, opDev.registerId)
      .input('machine_id',     sql.NVarChar(64), opDev.machineId)
      .input('machine_name',   sql.NVarChar(120), opDev.machineName)
      .input('reason',         sql.NVarChar(40), motivo);

    const result = await req.execute('sp_refund_sale');

    return {
      success: true,
      data: result.recordset ?? []
    };
  } catch (err) {
    console.error('❌ Error en sp_refund_sale:', err);
    return { success: false, error: err?.message || String(err) };
  }
}));

/* 0065: las ventas que se pueden devolver, para elegirlas sin teclear el
   folio. Las de hoy de esta caja, las de un cliente o una por folio. */
ipcMain.handle('devoluciones:ventas', sesion.proteger('devoluciones:ventas', async (_e, p = {}) => {
  try {
    const pool = await poolPromise;
    const op = cajaDeLaOperacion(p);
    const r = await pool.request()
      .input('register_id', sql.Int, Number(op.registerId) || null)
      .input('customer_id', sql.Int, Number(p.customerId) || null)
      .input('folio', sql.Int, Number(p.folio) || null)
      .execute('sp_refund_candidates');
    return { success: true, data: r.recordset ?? [] };
  } catch (err) {
    return { success: false, error: err?.message || String(err) };
  }
}));

/* 0065: un CAMBIO (devuelve unas piezas y se lleva otras) en una sola
   transacción: sp_exchange_sale. Precio de lo que se lleva: el de lista. */
ipcMain.handle('devoluciones:cambio', sesion.proteger('devoluciones:cambio', async (_e, p = {}) => {
  try {
    const saleId = Number(p.sale_id), userId = Number(p.user_id);
    const motivo = String(p.motivo ?? '').trim().slice(0, 40);
    if (!Number.isSafeInteger(saleId) || saleId <= 0) throw new Error('Venta inválida.');
    if (!motivo) throw new Error('Elige el motivo de la devolución.');
    const items = Array.isArray(p.items) ? p.items : [];
    const lleva = (Array.isArray(p.lleva) ? p.lleva : [])
      .map((x) => ({ productId: Number(x.productId), qty: Number(x.qty) }))
      .filter((x) => Number.isSafeInteger(x.productId) && x.productId > 0 && x.qty > 0).slice(0, 100);
    if (!items.length) throw new Error('Elige qué devuelve.');
    if (!lleva.length) throw new Error('Elige qué se lleva a cambio.');
    const tvp = new sql.Table('dbo.SaleDetailType');
    tvp.columns.add('product_id', sql.Int, { nullable: false });
    tvp.columns.add('quantity',   sql.Decimal(12, 2), { nullable: false });
    tvp.columns.add('unit_price', sql.Decimal(10, 2), { nullable: false });
    for (const it of items) {
      const pid = Number(it.productId), qty = Number(it.qty), up = Number(it.unitPrice ?? 0);
      if (!(pid > 0) || !(qty > 0) || !(up >= 0)) throw new Error('Partida inválida en el cambio.');
      tvp.rows.add(pid, qty, up);
    }
    const metodo = ['EFECTIVO', 'TARJETA', 'TRANSFERENCIA'].includes(p.diff_method) ? p.diff_method : null;
    const op = cajaDeLaOperacion(p);
    const pool = await poolPromise;
    const r = await pool.request()
      .input('sale_id', sql.Int, saleId)
      .input('user_id', sql.Int, userId)
      .input('RefundDetails', tvp)
      .input('new_lines_json', sql.NVarChar(sql.MAX), JSON.stringify(lleva))
      .input('reason', sql.NVarChar(40), motivo)
      .input('note', sql.NVarChar(400), p.note ? String(p.note).slice(0, 400) : null)
      .input('diff_method', sql.NVarChar(20), metodo)
      .input('received', sql.Decimal(12, 2), Number(p.received) > 0 ? Number(p.received) : null)
      .input('register_id', sql.Int, op.registerId)
      .input('machine_id', sql.NVarChar(64), op.machineId)
      .input('machine_name', sql.NVarChar(120), op.machineName)
      .execute('sp_exchange_sale');
    const fin = r.recordsets?.[r.recordsets.length - 1]?.[0] ?? null;
    return { success: true, data: fin };
  } catch (err) {
    return { success: false, error: err?.message || String(err) };
  }
}));

async function loadSaleByFolioFromDb(saleId) {
  const pool = await poolPromise;

  const result = await pool
    .request()
    .input('sale_id', sql.Int, saleId)
    .execute('sp_get_sale_by_folio');

  const header = result.recordsets?.[0]?.[0] ?? null;
  const details = result.recordsets?.[1] ?? [];

  if (!header) throw new Error(`No se encontró la venta ${saleId}`);
  return { header, details };
}

/**
 * El numero de pedido del dia de una venta de mostrador, para el ticket.
 *
 * Al cobrar, la caja lo manda (la cuenta se enlaza a la venta DESPUES de
 * imprimir); en una reimpresion se lee de la cuenta ya enlazada. Si
 * Hospitality no esta instalado, simplemente no hay.
 */
async function pedidoDelTicket(saleId, enviado) {
  const n = Number(enviado);
  if (Number.isInteger(n) && n > 0 && n < 100000) return n;
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('sale_id', sql.Int, saleId).query(`
      IF COL_LENGTH(N'dbo.hosp_cuentas', N'numero_dia') IS NOT NULL
        EXEC sp_executesql N'SELECT TOP 1 numero_dia FROM dbo.hosp_cuentas WHERE sale_id = @s AND numero_dia IS NOT NULL',
                           N'@s INT', @s = @sale_id;`);
    const v = Number(r.recordset?.[0]?.numero_dia);
    return Number.isInteger(v) && v > 0 ? v : null;
  } catch { return null; }
}

function escHtmlTicket(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function moneyTicket(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : "0.00";
}

/**
 * Ruta de la imagen del ticket, si el negocio configuro una.
 *
 * Antes iba fija `assets/LogoHidromec.jpg`: CUALQUIER negocio imprimia la
 * marca de otro cliente en su ticket. Ahora se busca un archivo que el
 * negocio pone en su propia carpeta de datos; si no hay, el ticket se
 * encabeza con el nombre del negocio, que es lo correcto.
 */
function ticketLogoUrl() {
  try {
    for (const nombre of ['ticket-logo.png', 'ticket-logo.jpg', 'ticket-logo.jpeg']) {
      const p = ambito.ruta(nombre);
      if (fs.existsSync(p)) return 'file://' + p.split(path.sep).join('/');
    }
  } catch { /* sin carpeta de datos accesible */ }
  return null;
}

/* ============================================================
   EL LOGO DEL NEGOCIO
   ------------------------------------------------------------
   Se leia desde siempre (`ticketLogoUrl`) pero no habia forma de SUBIRLO: el
   archivo tenia que aparecer a mano en la carpeta de datos, cosa que ningun
   cliente iba a hacer. Estos dos canales cierran eso.

   EL REDIMENSIONADO NO SE HACE AQUI. La pantalla tiene `canvas` y el proceso
   principal no tiene ninguna libreria de imagen; meter una entera para
   encoger un PNG seria pagar megabytes por algo que el navegador ya sabe
   hacer. Aqui se valida y se escribe, que es lo que no se puede hacer alla.

   LOS LIMITES, Y POR QUE ESTOS. Un ticket termico imprime a 384-576 px de
   ancho, pero el mismo archivo encabeza los PDF y la pantalla del cliente, que
   son mucho mas grandes. Guardar a 384 px se ve bien en papel y pixelado en
   todo lo demas. 1024 px por el lado mayor cubre los tres usos sin que el
   archivo pese: es el limite que aplica la pantalla antes de mandar, y aqui
   solo se comprueba que lo que llega no sea absurdo.
   ============================================================ */

/** Tope de lo que se acepta escribir. Un PNG de 1024 px ronda 1-2 MB. */
const LOGO_MAX_BYTES = 4 * 1024 * 1024;

/** Los tres formatos que el ticket sabe dibujar. */
const LOGO_NOMBRES = ['ticket-logo.png', 'ticket-logo.jpg', 'ticket-logo.jpeg'];

ipcMain.handle('ticket:guardar-logo', sesion.proteger('ticket:guardar-logo', async (_e, p = {}) => {
  try {
    const b64 = String(p?.base64 || '');
    if (!b64) return { success: false, error: 'No llego ninguna imagen.' };

    /* Se acepta con o sin prefijo `data:`; lo que se guarda son los bytes. */
    const limpio = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64;
    const bytes = Buffer.from(limpio, 'base64');

    if (!bytes.length) return { success: false, error: 'La imagen llego vacia.' };
    if (bytes.length > LOGO_MAX_BYTES) {
      return { success: false, error: 'La imagen pesa demasiado. Prueba con una mas pequena.' };
    }

    /* Que sea DE VERDAD un PNG. La pantalla siempre convierte a PNG antes de
       mandar, asi que cualquier otra cosa aqui significa que alguien llamo al
       canal a mano: no se escribe un archivo arbitrario en la carpeta de datos
       porque lo pida un renderer. */
    const esPng = bytes.length > 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47;
    if (!esPng) return { success: false, error: 'El formato no es valido.' };

    /* Los otros nombres se borran: si quedara un .jpg viejo, `ticketLogoUrl`
       podria seguir sirviendolo segun el orden de la lista. El logo es de la
       EMPRESA activa (electron/empresas/ambito.js). */
    for (const n of LOGO_NOMBRES) {
      const ruta = ambito.ruta(n);
      try { if (fs.existsSync(ruta)) fs.unlinkSync(ruta); } catch { /* se sobrescribe */ }
    }
    fs.writeFileSync(ambito.ruta('ticket-logo.png'), bytes);

    return { success: true, logoUrl: ticketLogoUrl() };
  } catch (e) {
    console.error('ticket:guardar-logo:', e);
    return { success: false, error: e.message };
  }
}));

ipcMain.handle('ticket:borrar-logo', sesion.proteger('ticket:borrar-logo', async () => {
  try {
    for (const n of LOGO_NOMBRES) {
      const ruta = ambito.ruta(n);
      try { if (fs.existsSync(ruta)) fs.unlinkSync(ruta); } catch { /* ya no estaba */ }
    }
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
}));

/* Solo lectura: lo usa la pantalla para ensenar lo que ya hay. */
ipcMain.handle('ticket:logo', async () => {
  try { return { success: true, logoUrl: ticketLogoUrl() }; }
  catch (e) { return { success: false, error: e.message }; }
});

/** Plantilla + datos del negocio, comunes al PDF y a la impresion. */
function ticketExtrasComunes(paperWidthMm) {
  return {
    plantilla: fs.readFileSync(path.join(__dirname, 'templates', 'ticket.html'), 'utf8'),
    paperWidthMm,
    logoUrl: ticketLogoUrl(),
    negocio: {
      business_name: businessConfig?.business_name || '',
      address: businessConfig?.address || '',
      phone: businessConfig?.phone || '',
      rfc: businessConfig?.rfc || '',
      ticket_footer: businessConfig?.ticket_footer || '',
    },
  };
}

function receiptProfile(doc='sale', override) {
  return require('./lib/comprobante').perfil(override ?? loadDeviceConfig()?.printer?.documents?.[doc],doc);
}
function buildTicketHtmlFromTemplate(header, details, extras={}) {
 const profile=receiptProfile('sale',extras.profile);
 return require('./lib/comprobante').venta(header,details,{...ticketExtrasComunes(profile.width),...extras,fecha:formatDateTimeEsMX(header?.datee)},profile);
}
// Roles v2: pedirle autorizacion al dueno desde la caja (Owner).
require('./ipc/aprobaciones').registrar({ ipcMain, sesion, canales, reautenticacion, cloudSync, loadDeviceConfig, permisos });
require('./ipc/comprobantes').registrar({ipcMain,sql,poolPromise,receiptProfile,ensureBusinessConfig,loadDeviceConfig,buildTicketHtmlFromTemplate,loadSaleFromDbWithSp,generateSaleTicketPdf,cloudSync,imprimirHtml});
/* 0061: el corte de caja por correo a los dueños (se dispara al cerrar el turno). */
corteCorreo = require('./ipc/corte-correo').registrar({ ipcMain, sql, poolPromise, cloudSync });
/* 0063: el Club (membresías). */
require('./ipc/club').registrar({ ipcMain, sql, poolPromise, cloudSync });
/* 0067: menú en línea. Aceptar un pedido usa el MISMO envío a preparación que
   Touch (hospitalityDominio.enviarOrden); los nuevos se avisan a la ventana. */
require('./ipc/menu-en-linea').registrar({ ipcMain, sql, poolPromise, cloudSync, hospitality: hospitalityDominio,
  cajaDeEsteEquipo: () => loadDeviceConfig()?.register?.id ?? null });
cloudSync.alPedidosEnLinea((nuevos) => {
  for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('menu-linea:nuevos', nuevos); } catch { /* noop */ } }
});
/* 0068: avisos por WhatsApp al cliente final. «Pedido listo» lo barre la
   caja principal; las membresías las avisa la nube sola (cron). */
{
  const nubeLista = () => { const c = cloudSync.getCloudConfig?.() || {}; return !!(c.enabled && c.equipo?.registrado); };
  const { urlDeSeguimiento } = require('./local-host/seguimiento');
  avisosWhatsapp = require('./nube/whatsapp-avisos').crearAvisosWhatsapp({
    pool: () => poolPromise, sql,
    llamar: (cuerpo) => cloudSync.llamarFiscal('whatsapp-avisos', cuerpo),
    disponible: async () => nubeLista() && (loadInstallConfig()?.role ?? 'principal') === 'principal',
    urlDeSeguimiento: (cuentaId) => urlDeSeguimiento({ pool: () => poolPromise, sql, cuentaId }),
    log: (m) => console.warn('[whatsapp]', m),
  });
  require('./ipc/whatsapp').registrar({ ipcMain, avisos: avisosWhatsapp, nubeLista, abrirExterno: (u) => shell.openExternal(u) });
  /* Barre los pedidos listos de la base ACTIVA: es un servicio de la empresa. */
  ciclo.registrarServicio('avisos-whatsapp', {
    iniciar: () => avisosWhatsapp.iniciar(),
    detener: () => avisosWhatsapp.detener(),
  });
}
/* 0064: puntos y sellos. */
require('./ipc/puntos').registrar({ ipcMain, sql, poolPromise, cloudSync });
/* 0062: estado de resultados. */
require('./ipc/reportes').registrar({ ipcMain, sql, poolPromise });
/* 0095: carne por rendimiento (taquería sin recetas). */
require('./ipc/rendimiento').registrar({ ipcMain, sql, poolPromise });
/* 0069: liquidaciones de plataforma (Uber Eats, Didi Food, Rappi). */
require('./ipc/plataformas').registrar({ ipcMain, sql, poolPromise });
/* 0071: Asistencia (entradas, descansos y salidas; horas trabajadas y extra). */
require('./ipc/asistencia').registrar({ ipcMain, sql, poolPromise });
/* 0073: Venta suelta (el cigarro de la cajetilla). */
require('./ipc/venta-suelta').registrar({ ipcMain, sql, poolPromise });
/* 0083: IEPS y demás impuestos además del IVA. */
require('./ipc/impuestos').registrar({ ipcMain, sql, poolPromise });
/* 0079: Socios (reparto de ganancias entre duenos) y Propinas. */
require('./ipc/socios').registrar({ ipcMain, sql, poolPromise,
  cajaDeEsteEquipo: () => loadDeviceConfig()?.register?.id ?? null });

/* 0080: MultiEmpresa (docs/multiempresa.md). Las reglas viven en
   electron/empresas/; aquí solo se le entrega lo que ya existe. */
const empresas = require('./empresas').crearEmpresas({
  sql, db, poolPromise, ciclo, sesion, permisos, ambito, setupServer, cloudSync,
  servidorEsLocal: require('./lib/host').servidorEsLocal,
  migrar: (pool) => runMigrations({ pool, sql, migrationsDir }),
  prepararBase,
  carpetaDeRespaldos: () => backup.loadBackupConfig().folder || 'C:\\POS_Backups',
  recargarVentana: (id) => {
    /* La licencia de cada empresa local ya se calculó al arrancar; esto solo
       la pone al día y no tiene por qué retrasar la ventana. */
    void licenciaEmpresas.refrescar();
    const wc = webContents.fromId(id); if (wc && !wc.isDestroyed()) cargarInterfaz(wc);
  },
  licenciaDe: (base) => licenciaEmpresas.estado(base),
  alDarDeAlta: () => licenciaEmpresas.refrescar(),
});
empresas.registrarIpc(ipcMain);
/* Los respaldos y la cuenta de red de las secundarias cubren todas las
   empresas de esta computadora, no solo la activa. */
{
  const basesDeEstaComputadora = async () => (await empresas.locales.listar()).map(e => e.base);
  backup.configurar({ bases: basesDeEstaComputadora });
  redMulticaja.configurar({ bases: basesDeEstaComputadora });
}

ipcMain.handle('print-sale-ticket', sesion.proteger('print-sale-ticket', async (_event, payload = {}) => {
  try {
    const saleId = Number(payload?.saleId ?? payload?.sale_id ?? 0);
    if (!Number.isFinite(saleId) || saleId <= 0) {
      return { success: false, error: 'saleId inválido' };
    }

    await ensureBusinessConfig();

    const { header, lines:details } = await loadSaleFromDbWithSp(saleId);

    const profile=receiptProfile('sale');
    const paperWidthMm=profile.width;

    const html = buildTicketHtmlFromTemplate(header, details, {
      pagado: payload?.pagado ?? payload?.paid ?? null,
      cambio: payload?.cambio ?? payload?.change ?? null,
      payment_method: payload?.paymentMethod ?? payload?.payment_method ?? null,
      pedido: await pedidoDelTicket(saleId, payload?.pedido),
      paperWidthMm
    });

    /* La impresion en si es la misma para el ticket y para las comandas de
       cocina: una sola implementacion en `lib/imprimir-html.js`. */
    const ok = await imprimirHtml(html, {
      paperWidthMm,
      silent: payload?.silent !== false,
      paperHeightMm: profile.height, format: profile.format,
      printerName: payload?.printerName || loadDeviceConfig()?.printer?.ticketPrinterName || undefined,
    });

    if (!ok) {
      return { success: false, error: 'No se pudo imprimir (revisa impresora predeterminada / driver / deviceName).' };
    }

    return { success: true };
  } catch (err) {
    console.error('❌ print-sale-ticket:', err);
    return { success: false, error: err?.message || String(err) };
  }
}));

ipcMain.handle('devices:list-serial-ports', async () => {
  try {
    const ports = await listSerialPorts();
    const data = ports.map(p => ({
      path: p.path,
      manufacturer: p.manufacturer || '',
      serialNumber: p.serialNumber || '',
      vendorId: p.vendorId || '',
      productId: p.productId || ''
    }));
    return { success: true, data };
  } catch (err) {
    console.error('devices:list-serial-ports:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('devices:list-printers', async () => {
  try {
    if (!mainWindow) throw new Error('Ventana principal no disponible');
    const printers = await mainWindow.webContents.getPrintersAsync();
    const data = printers.map(p => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: !!p.isDefault,
      status: p.status || 0,
      description: p.description || ''
    }));
    return { success: true, data };
  } catch (err) {
    console.error('devices:list-printers:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('devices:get-config', async () => {
  try {
    return { success: true, data: loadDeviceConfig() };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('devices:set-config', sesion.proteger('devices:set-config', async (_event, partialCfg = {}) => {
  try {
    if(partialCfg.printer?.documents){for(const doc of ['sale','closure'])if(partialCfg.printer.documents[doc])require('./lib/comprobante').perfil(partialCfg.printer.documents[doc],doc);}
    const current = loadDeviceConfig();
    const merged = {
      ...current,
      ...partialCfg,
      scanner: { ...(current.scanner || {}), ...(partialCfg.scanner || {}) },
      printer: { ...(current.printer || {}), ...(partialCfg.printer || {}) },
      drawer: { ...(current.drawer || {}), ...(partialCfg.drawer || {}) },
      customerDisplay: { ...(current.customerDisplay || {}), ...(partialCfg.customerDisplay || {}) }
    };

    saveDeviceConfig(merged);

    // Solo se arranca el lector serial cuando la conexion del scanner es 'usb' (serial COM)
    const scannerSerial = merged.scanner?.conexion === 'usb' && merged.scanner?.path;
    if (scannerSerial) {
      startSerialScanner(mainWindow, {
        path: merged.scanner.path,
        baudRate: merged.scanner.baudRate || 9600
      });
    } else {
      stopSerialScanner();
    }

    return { success: true, data: merged };
  } catch (err) {
    console.error('devices:set-config:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-get-purchases', async (event) => {
    try {
        const pool = await poolPromise;
        const result = await pool.request()
            .execute('sp_get_purchases');
        return { success: true, data: result.recordset };
    } catch (err) {
        console.error('❌ Error en get-purchases:', err);
        return { success: false, error: err.message };
    }
});

ipcMain.handle('sp-get-user-by-id', async (event, userId) => { 
    try {
        const pool = await poolPromise;
        const result = await pool.request()
        .input('userID', sql.Int, userId)
        .execute('sp_get_user_by_id');
    
        if (result.recordset.length > 0) {
        return { success: true, user: result.recordset[0] };
        } else {
        return { success: false, message: 'Usuario no encontrado' };
        }
    } catch (err) {
        console.error('❌ Error en get-user-by-id:', err);
        return { success: false, error: err.message };
    }
});

// PRODUCT SUPPLIERS (proveedores por producto)

// Lista proveedores vinculados a un producto
ipcMain.handle('sp-get-product-suppliers', async (_event, payload) => {
  try {
    const product_id = Number(payload?.product_id ?? payload?.productId ?? 0);
    const only_active = payload?.only_active ?? payload?.onlyActive ?? 1;

    if (!Number.isFinite(product_id) || product_id <= 0) {
      return { success: false, error: 'product_id inválido' };
    }

    const pool = await poolPromise;
    const result = await pool.request()
      .input('product_id', sql.Int, product_id)
      .input('only_active', sql.Bit, only_active ? 1 : 0)
      .execute('sp_get_product_suppliers');

    return { success: true, data: result.recordset ?? [] };
  } catch (err) {
    console.error('❌ sp-get-product-suppliers:', err);
    return { success: false, error: err.message };
  }
});

// Agrega/actualiza vínculo producto-proveedor
ipcMain.handle('sp-upsert-product-supplier', sesion.proteger('sp-upsert-product-supplier', async (_event, payload) => {
  try {
    const product_id  = Number(payload?.product_id ?? payload?.productId ?? 0);
    const supplier_id = Number(payload?.supplier_id ?? payload?.supplierId ?? 0);

    const is_default  = payload?.is_default ?? payload?.isDefault ?? 0;
    const active      = payload?.active ?? 1;

    // last_cost puede venir null
    const last_cost_raw = payload?.last_cost ?? payload?.lastCost ?? null;
    const last_cost = (last_cost_raw === null || last_cost_raw === '' || last_cost_raw === undefined)
      ? null
      : Number(last_cost_raw);

    if (!Number.isFinite(product_id) || product_id <= 0) return { success: false, error: 'product_id inválido' };
    if (!Number.isFinite(supplier_id) || supplier_id <= 0) return { success: false, error: 'supplier_id inválido' };
    if (last_cost !== null && !Number.isFinite(last_cost)) return { success: false, error: 'last_cost inválido' };

    const pool = await poolPromise;
    const req = pool.request()
      .input('product_id',  sql.Int, product_id)
      .input('supplier_id', sql.Int, supplier_id)
      .input('is_default',  sql.Bit, is_default ? 1 : 0)
      .input('active',      sql.Bit, active ? 1 : 0);

    req.input('last_cost', sql.Decimal(10,2), last_cost);

    const result = await req.execute('sp_upsert_product_supplier');
    return { success: true, data: result.recordset ?? [] };
  } catch (err) {
    console.error('❌ sp-upsert-product-supplier:', err);
    return { success: false, error: err.message };
  }
}));

// Poner proveedor default
ipcMain.handle('sp-set-product-default-supplier', sesion.proteger('sp-set-product-default-supplier', async (_event, payload) => {
  try {
    const product_id  = Number(payload?.product_id ?? payload?.productId ?? 0);
    const supplier_id = Number(payload?.supplier_id ?? payload?.supplierId ?? 0);

    if (!Number.isFinite(product_id) || product_id <= 0) return { success: false, error: 'product_id inválido' };
    if (!Number.isFinite(supplier_id) || supplier_id <= 0) return { success: false, error: 'supplier_id inválido' };

    const pool = await poolPromise;
    const result = await pool.request()
      .input('product_id',  sql.Int, product_id)
      .input('supplier_id', sql.Int, supplier_id)
      .execute('sp_set_product_default_supplier');

    return { success: true, data: result.recordset ?? [] };
  } catch (err) {
    console.error('❌ sp-set-product-default-supplier:', err);
    return { success: false, error: err.message };
  }
}));

// Quitar (desactivar) proveedor de producto
ipcMain.handle('sp-remove-product-supplier', sesion.proteger('sp-remove-product-supplier', async (_event, payload) => {
  try {
    const product_id  = Number(payload?.product_id ?? payload?.productId ?? 0);
    const supplier_id = Number(payload?.supplier_id ?? payload?.supplierId ?? 0);

    if (!Number.isFinite(product_id) || product_id <= 0) return { success: false, error: 'product_id inválido' };
    if (!Number.isFinite(supplier_id) || supplier_id <= 0) return { success: false, error: 'supplier_id inválido' };

    const pool = await poolPromise;
    const result = await pool.request()
      .input('product_id',  sql.Int, product_id)
      .input('supplier_id', sql.Int, supplier_id)
      .execute('sp_remove_product_supplier');

    return { success: true, data: result.recordset ?? [] };
  } catch (err) {
    console.error('❌ sp-remove-product-supplier:', err);
    return { success: false, error: err.message };
  }
}));

// Obtener default (rápido)
ipcMain.handle('sp-get-product-default-supplier', async (_event, payload) => {
  try {
    const product_id = Number(payload?.product_id ?? payload?.productId ?? 0);
    if (!Number.isFinite(product_id) || product_id <= 0) {
      return { success: false, error: 'product_id inválido' };
    }

    const pool = await poolPromise;
    const result = await pool.request()
      .input('product_id', sql.Int, product_id)
      .execute('sp_get_product_default_supplier');

    return { success: true, data: result.recordset?.[0] ?? null };
  } catch (err) {
    console.error('❌ sp-get-product-default-supplier:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('sp-add-supplier', sesion.proteger('sp-add-supplier', async (_event, payload) => {
  try {
    const nombre = String(payload?.nombre ?? payload?.name ?? '').trim();
    if (!nombre) return { success: false, error: 'nombre requerido' };

    const pool = await poolPromise;
    const result = await pool.request()
      .input('nombre', sql.NVarChar(150), nombre)
      .execute('sp_add_supplier');

    const newId = result.recordset?.[0]?.id ?? null;
    return { success: true, data: { id: newId } };
  } catch (err) {
    console.error('❌ sp-add-supplier:', err);
    return { success: false, error: err.message };
  }
}));

function pickName(payload) {
  if (typeof payload === 'string') return payload.trim();

  const v = payload?.nombre ?? payload?.name ?? payload?.namee ?? '';
  if (typeof v !== 'string') return '';
  return v.trim();
}

ipcMain.handle('sp-add-brand', sesion.proteger('sp-add-brand', async (_event, payload) => {
  try {
    const nombre = pickName(payload);
    if (!nombre) return { success: false, error: 'nombre requerido' };

    const pool = await poolPromise;
    const result = await pool.request()
      .input('namee', sql.NVarChar(150), nombre)
      .execute('sp_add_brand');

    const newId = result.recordset?.[0]?.id ?? null;
    return { success: true, data: { id: newId } };
  } catch (err) {
    console.error('sp-add-brand:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-add-category', sesion.proteger('sp-add-category', async (_event, payload) => {
  try {
    const nombre = pickName(payload);
    if (!nombre) return { success: false, error: 'nombre requerido' };

    const pool = await poolPromise;
    const result = await pool.request()
      .input('namee', sql.NVarChar(150), nombre)
      .execute('sp_add_categories');

    const newId = result.recordset?.[0]?.id ?? null;
    return { success: true, data: { id: newId } };
  } catch (err) {
    console.error('sp-add-categories:', err);
    return { success: false, error: err.message };
  }

}));

// Importacion masiva de productos desde Excel (catalogo por giro / migracion)
ipcMain.handle('sp-import-products', sesion.proteger('sp-import-products', async (_event, payload = {}) => {
  try {
    const rows = Array.isArray(payload?.rows) ? payload.rows : [];
    if (!rows.length) return { success: false, error: 'No hay filas para importar.' };

    const pool = await poolPromise;
    if (!(await ipcMulti.puedeCrearProductos(pool))) {
      return { success: false, error: 'En esta empresa los productos se cargan en la matriz y llegan solos a las sucursales.' };
    }

    // El nombre del tipo es OBLIGATORIO para msnodesqlv8
    const tvp = new sql.Table('dbo.ProductImportType');
    tvp.columns.add('part_number',     sql.NVarChar(100), { nullable: true });
    tvp.columns.add('name',            sql.NVarChar(100), { nullable: true });
    tvp.columns.add('brand_name',      sql.NVarChar(150), { nullable: true });
    tvp.columns.add('category_name',   sql.NVarChar(150), { nullable: true });
    tvp.columns.add('price',           sql.Decimal(10, 2), { nullable: true });
    tvp.columns.add('stock',           sql.Decimal(12, 2), { nullable: true });
    tvp.columns.add('bar_code',        sql.NVarChar(100), { nullable: true });
    tvp.columns.add('clave_prod_serv', sql.NVarChar(8),   { nullable: true });
    tvp.columns.add('clave_unidad',    sql.NVarChar(5),   { nullable: true });
    tvp.columns.add('objeto_impuesto', sql.NVarChar(2),   { nullable: true });
    tvp.columns.add('tasa_iva',        sql.Decimal(5, 4), { nullable: true });

    const num = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? null : Number(v);
    const str = (v) => (v === null || v === undefined) ? null : (String(v).trim() || null);

    rows.forEach(r => {
      tvp.rows.add(
        str(r.part_number),
        str(r.name),
        str(r.brand_name),
        str(r.category_name),
        num(r.price),
        num(r.stock),
        str(r.bar_code),
        str(r.clave_prod_serv),
        str(r.clave_unidad),
        str(r.objeto_impuesto),
        num(r.tasa_iva)
      );
    });

    const result = await pool.request()
      .input('Rows', tvp)
      .execute('sp_import_products');

    return { success: true, data: result.recordset?.[0] ?? null };
  } catch (err) {
    console.error('sp-import-products:', err);
    return { success: false, error: err.message };
  }
}));

// Migracion: clientes (reusa sp_create_customer, de-dup en Node)
ipcMain.handle('sp-import-customers', sesion.proteger('sp-import-customers', async (_event, payload = {}) => {
  try {
    const rows = Array.isArray(payload?.rows) ? payload.rows : [];
    if (!rows.length) return { success: false, error: 'No hay filas para importar.' };
    const pool = await poolPromise;

    const existCodes = new Set(), existNames = new Set();
    try {
      const ex = await pool.request().execute('sp_get_customers');
      (ex.recordset || []).forEach(c => {
        if (c.code) existCodes.add(String(c.code).trim().toLowerCase());
        const nm = c.name ?? c.customer_name ?? c.nombre;
        if (nm) existNames.add(String(nm).trim().toLowerCase());
      });
    } catch {}

    let inserted = 0, skipped = 0, errors = 0;
    for (const r of rows) {
      const name = String(r.name ?? '').trim();
      if (!name) { skipped++; continue; }
      const code = r.code ? String(r.code).trim() : null;
      const nk = name.toLowerCase(), ck = code ? code.toLowerCase() : null;
      if (existNames.has(nk) || (ck && existCodes.has(ck))) { skipped++; continue; }
      try {
        const req = pool.request()
          .input('code', sql.NVarChar(30), code)
          .input('customerName', sql.NVarChar(120), name)
          .input('tax_id', sql.NVarChar(20), r.tax_id ? String(r.tax_id).trim() : null)
          .input('email', sql.NVarChar(120), r.email ? String(r.email).trim() : '')
          .input('phone', sql.NVarChar(30), r.phone ? String(r.phone).trim() : '')
          .input('credit_limit', sql.Decimal(12, 2), Number(r.credit_limit) || 0)
          .input('terms_days', sql.Int, Number(r.terms_days) || 0)
          .input('active', sql.Bit, 1)
          .input('regimen_fiscal', sql.NVarChar(5), null)
          .input('uso_cfdi', sql.NVarChar(5), null)
          .input('razon_social', sql.NVarChar(255), null);
        req.output('NewId', sql.Int);
        await req.execute('sp_create_customer');
        inserted++; existNames.add(nk); if (ck) existCodes.add(ck);
      } catch (e) { errors++; }
    }
    return { success: true, data: { inserted, skipped, errors } };
  } catch (err) {
    console.error('sp-import-customers:', err);
    return { success: false, error: err.message };
  }
}));

// Migracion: proveedores (reusa sp_add_supplier, de-dup en Node)
ipcMain.handle('sp-import-suppliers', sesion.proteger('sp-import-suppliers', async (_event, payload = {}) => {
  try {
    const rows = Array.isArray(payload?.rows) ? payload.rows : [];
    if (!rows.length) return { success: false, error: 'No hay filas para importar.' };
    const pool = await poolPromise;

    const existNames = new Set();
    try {
      const ex = await pool.request().execute('sp_get_suppliers');
      (ex.recordset || []).forEach(s => {
        const nm = s.nombre ?? s.name ?? s.namee;
        if (nm) existNames.add(String(nm).trim().toLowerCase());
      });
    } catch {}

    let inserted = 0, skipped = 0, errors = 0;
    for (const r of rows) {
      const name = String(r.name ?? r.nombre ?? '').trim();
      if (!name) { skipped++; continue; }
      const nk = name.toLowerCase();
      if (existNames.has(nk)) { skipped++; continue; }
      try {
        // CAT_suppliers guarda nombre, telefono y correo
        await pool.request()
          .input('nombre', sql.NVarChar(100), name)
          .input('telefono', sql.NVarChar(20), r.telefono ? String(r.telefono).trim() : null)
          .input('correo', sql.NVarChar(100), r.correo ? String(r.correo).trim() : null)
          .input('rfc', sql.NVarChar(20), r.rfc ? String(r.rfc).trim() : null)
          .query('INSERT INTO CAT_suppliers (nombre, telefono, correo, rfc) VALUES (@nombre, @telefono, @correo, @rfc)');
        inserted++; existNames.add(nk);
      } catch (e) { errors++; }
    }
    return { success: true, data: { inserted, skipped, errors } };
  } catch (err) {
    console.error('sp-import-suppliers:', err);
    return { success: false, error: err.message };
  }
}));

// Migracion: ventas historicas (TVP + sp_import_sales)
ipcMain.handle('sp-import-sales', sesion.proteger('sp-import-sales', async (_event, payload = {}) => {
  try {
    const rows = Array.isArray(payload?.rows) ? payload.rows : [];
    const userId = Number(payload?.user_id) || null;
    if (!rows.length) return { success: false, error: 'No hay filas para importar.' };
    if (!userId) return { success: false, error: 'Falta el usuario para asignar las ventas.' };
    const pool = await poolPromise;

    const tvp = new sql.Table('dbo.SaleLineImportType');
    tvp.columns.add('ext_folio',      sql.NVarChar(40),  { nullable: true });
    tvp.columns.add('sale_date',      sql.DateTime,      { nullable: true });
    tvp.columns.add('part_number',    sql.NVarChar(100), { nullable: true });
    tvp.columns.add('quantity',       sql.Decimal(12, 2), { nullable: true });
    tvp.columns.add('unit_price',     sql.Decimal(10, 2), { nullable: true });
    tvp.columns.add('payment_method', sql.NVarChar(50),  { nullable: true });

    const num = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? null : Number(v);
    const str = (v) => (v === null || v === undefined) ? null : (String(v).trim() || null);

    rows.forEach(r => {
      let d = null;
      /* sales.datee es hora de pared y mssql escribe las partes UTC del Date:
         un texto sin zona ("2026-10-01T20:00:00") se lee como UTC para que se
         guarde tal cual. */
      if (r.sale_date) {
        const s = String(r.sale_date);
        const dt = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T00:00:00Z'
          : /(Z|[+-]\d{2}:?\d{2})$/.test(s) ? s : s + 'Z');
        if (!isNaN(dt.getTime())) d = dt;
      }
      tvp.rows.add(str(r.ext_folio), d, str(r.part_number), num(r.quantity), num(r.unit_price), str(r.payment_method));
    });

    const result = await pool.request()
      .input('Rows', tvp)
      .input('user_id', sql.Int, userId)
      .execute('sp_import_sales');

    return { success: true, data: result.recordset?.[0] ?? null };
  } catch (err) {
    console.error('sp-import-sales:', err);
    return { success: false, error: err.message };
  }
}));

// Proveedores: cuenta (lo que se debe) y detalle
ipcMain.handle('sp-get-suppliers-account', sesion.proteger('sp-get-suppliers-account', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_get_suppliers_account');
    return { success: true, data: r.recordset };
  } catch (err) {
    console.error('sp-get-suppliers-account:', err);
    return { success: false, error: err.message };
  }
}));

ipcMain.handle('sp-get-supplier-account-detail', sesion.proteger('sp-get-supplier-account-detail', async (_event, payload = {}) => {
  try {
    const supplierId = Number(payload?.supplier_id) || null;
    if (!supplierId) return { success: false, error: 'Falta supplier_id.' };
    const pool = await poolPromise;
    const r = await pool.request()
      .input('supplier_id', sql.Int, supplierId)
      .execute('sp_get_supplier_payments');
    return { success: true, data: { payments: r.recordset ?? [] } };
  } catch (err) {
    console.error('sp-get-supplier-account-detail:', err);
    return { success: false, error: err.message };
  }
}));

// Alta / edicion de proveedor
ipcMain.handle('sp-supplier-save', sesion.proteger('sp-supplier-save', async (_event, payload = {}) => {
  try {
    const nombre = String(payload?.nombre ?? '').trim();
    if (!nombre) return { success: false, error: 'El nombre es obligatorio.' };
    const pool = await poolPromise;
    const r = await pool.request()
      .input('id', sql.Int, Number(payload?.id) || null)
      .input('nombre', sql.NVarChar(100), nombre)
      .input('telefono', sql.NVarChar(20), payload?.telefono ? String(payload.telefono).trim() : null)
      .input('correo', sql.NVarChar(100), payload?.correo ? String(payload.correo).trim() : null)
      .input('rfc', sql.NVarChar(20), payload?.rfc ? String(payload.rfc).trim() : null)
      .execute('sp_supplier_save');
    return { success: true, data: { id: r.recordset?.[0]?.id ?? null } };
  } catch (err) {
    console.error('sp-supplier-save:', err);
    return { success: false, error: err.message };
  }
}));

// Pago a proveedor (desde salida de efectivo): registra en supplier_payments
// ===== Estadisticas =====
ipcMain.handle('sp-top-customers', async (_e, payload = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('limit', sql.Int, Number(payload?.limit) || 10).execute('sp_top_customers');
    return { success: true, data: r.recordset };
  } catch (err) { console.error('sp-top-customers:', err); return { success: false, error: err.message }; }
});

ipcMain.handle('sp-sales-by-payment', sesion.proteger('sp-sales-by-payment', async (_e, payload = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('days', sql.Int, Number(payload?.days) || 30).execute('sp_sales_by_payment');
    return { success: true, data: r.recordset };
  } catch (err) { console.error('sp-sales-by-payment:', err); return { success: false, error: err.message }; }
}));

ipcMain.handle('sp-dead-products', sesion.proteger('sp-dead-products', async (_e, payload = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('limit', sql.Int, Number(payload?.limit) || 20).execute('sp_dead_products');
    return { success: true, data: r.recordset };
  } catch (err) { console.error('sp-dead-products:', err); return { success: false, error: err.message }; }
}));

ipcMain.handle('sp-cash-summary', sesion.proteger('sp-cash-summary', async (_e, payload = {}) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('days', sql.Int, Number(payload?.days) || 30).execute('sp_cash_summary');
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (err) { console.error('sp-cash-summary:', err); return { success: false, error: err.message }; }
}));

ipcMain.handle('sp-customers-kpis', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_customers_kpis');
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (err) { console.error('sp-customers-kpis:', err); return { success: false, error: err.message }; }
});

 //Mercado Pago

  ipcMain.handle('mp-create-order', sesion.proteger('mp-create-order', async (_event, payload = {}, session) => {
    const pool=await poolPromise,actor=sesion.actorDe(session);
    const reservation=payload.commercialQuote?`PENDING-${require('node:crypto').randomUUID()}`:null;
    if(reservation){
      const claim=await pool.request().input('quote',sql.UniqueIdentifier,payload.commercialQuote).input('actor',sql.Int,actor).input('amount',sql.Decimal(10,2),Number(payload.amount)).input('ref',sql.NVarChar(100),reservation).query("UPDATE dbo.commercial_quotes SET payment_reference=@ref WHERE id=@quote AND actor_id=@actor AND sale_id IS NULL AND payment_reference IS NULL AND expires_at>SYSUTCDATETIME() AND TRY_CONVERT(DECIMAL(10,2),JSON_VALUE(payload,'$.total'))=@amount AND policy_version=(SELECT version FROM dbo.commercial_policy WHERE id=1)");
      if(claim.rowsAffected[0]!==1)return {success:false,error:'La cotización cambió o ya tiene un cobro en terminal. Revisa la cuenta.'};
    }
    const result=await mpPoint.createPointOrder({
      amount: payload?.amount,
      externalReference: payload?.externalReference,
      expirationTime: payload?.expirationTime,        
      printOnTerminal: payload?.printOnTerminal      
    });
    if(reservation){
      await pool.request().input('quote',sql.UniqueIdentifier,payload.commercialQuote).input('old',sql.NVarChar(100),reservation).input('ref',sql.NVarChar(100),result.success&&result.orderId?String(result.orderId):null).query('UPDATE dbo.commercial_quotes SET payment_reference=@ref WHERE id=@quote AND payment_reference=@old');
    }
    return result;
  }));

  ipcMain.handle('mp-get-order', async (_event, orderId) => {
    return mpPoint.getOrder(orderId);
  });

  ipcMain.handle('mp-cancel-order', sesion.proteger('mp-cancel-order', async (_event, orderId) => {
    return mpPoint.cancelOrder(orderId);
  }));

  ipcMain.handle('mp-list-terminals', async () => {
    return mpPoint.listTerminals();
  });

  ipcMain.handle('mp-get-config', async () => mpPoint.getPublicConfig());
  ipcMain.handle('mp-set-config', sesion.proteger('mp-set-config', async (_event, cfg = {}) => mpPoint.setConfig(cfg)));

  ipcMain.handle('mp-simulate-order', sesion.proteger('mp-simulate-order', async (_event, payload = {}) => {
    const orderId = typeof payload === 'string' ? payload : payload?.orderId;
    const status  = (typeof payload === 'object' ? payload?.status : null) || 'processed';
    return mpPoint.simulateOrderEvent(orderId, status, payload?.opts || {});
  }));

  ipcMain.handle('mp-validate-token', sesion.proteger('mp-validate-token', async () => mpPoint.validateToken()));
  ipcMain.handle('mp-create-store', sesion.proteger('mp-create-store', async (_event, payload = {}) => mpPoint.createStore(payload)));
  ipcMain.handle('mp-create-pos', sesion.proteger('mp-create-pos', async (_event, payload = {}) => mpPoint.createPos(payload)));
  ipcMain.handle('mp-discover', sesion.proteger('mp-discover', async () => mpPoint.discover()));
  ipcMain.handle('mp-select', sesion.proteger('mp-select', async (_event, payload = {}) => mpPoint.select(payload)));
  ipcMain.handle('mp-set-pdv', sesion.proteger('mp-set-pdv', async (_event, terminalId) => mpPoint.setPdv(terminalId)));

  //Backups
  ipcMain.handle('backup-get-config', async () => ({ success: true, data: backup.loadBackupConfig() }));

  ipcMain.handle('backup-set-config', sesion.proteger('backup-set-config', async (_event, partial = {}) => {
    const saved = backup.saveBackupConfig(partial);
    backup.startScheduler();   
    return { success: true, data: saved };
  }));

  ipcMain.handle('backup-run-now', sesion.proteger('backup-run-now', async () => backup.runBackup('manual')));
  ipcMain.handle('backup-list', async () => ({ success: true, data: backup.listBackups() }));

  ipcMain.handle('backup-open-folder', async () => {
    const cfg = backup.loadBackupConfig();
    await shell.openPath(cfg.folder);
    return { success: true };
  });

  ipcMain.on('app-log', (_event, payload) => logger.logFromRenderer(payload));
  ipcMain.handle('logs-open-folder', async () => { await logger.openLogsFolder(); return { success: true }; });
  ipcMain.handle('logs-info', async () => ({ success: true, data: logger.logsInfo() }));

  db.onStateChange((state) => { mainWindow?.webContents.send('db-status', state); });

  ipcMain.handle('db-status', async () => ({ success: true, data: db.getState() }));
  ipcMain.handle('db-reconnect', async () => { await db.reconnect(); return { success: true }; });
  ipcMain.handle('db-get-connection', async () => ({ success: true, data: db.getConnectionConfig() }));
  ipcMain.handle('db-set-connection', async (_e, cfg = {}) => db.setConnectionConfig(cfg));

  // ===== CAJAS (registers) =====

  // Catálogo de cajas desde la BD
  ipcMain.handle('registers-list', async (_event, onlyActive = false) => {
    try {
      const pool = await poolPromise;
      const result = await pool.request()
        .input('only_active', sql.Bit, onlyActive ? 1 : 0)
        .execute('sp_get_registers');
      return { success: true, data: result.recordset ?? [] };
    } catch (err) {
      console.error('registers-list:', err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('registers-add', sesion.proteger('registers-add', async (_event, payload = {}) => {
    try {
      const name = String(payload?.name ?? '').trim();
      const code = payload?.code ? String(payload.code).trim() : null;
      if (!name) return { success: false, error: 'El nombre es obligatorio.' };

      const pool = await poolPromise;
      const req = pool.request().input('name', sql.NVarChar(60), name);
      req.input('code', sql.NVarChar(10), code);

      const result = await req.execute('sp_add_register');
      return { success: true, data: result.recordset?.[0] ?? null };
    } catch (err) {
      console.error('registers-add:', err);
      return { success: false, error: err.message };
    }
  }));

  ipcMain.handle('registers-set-active', sesion.proteger('registers-set-active', async (_event, payload = {}) => {
    try {
      const id = Number(payload?.id);
      const isActive = payload?.is_active ? 1 : 0;
      if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'id inválido.' };

      const pool = await poolPromise;
      const result = await pool.request()
        .input('id', sql.Int, id)
        .input('is_active', sql.Bit, isActive)
        .execute('sp_set_register_active');
      return { success: true, data: result.recordset?.[0] ?? null };
    } catch (err) {
      console.error('registers-set-active:', err);
      return { success: false, error: err.message };
    }
  }));

  // ===== IDENTIDAD DE ESTA MÁQUINA (qué caja soy) =====

  ipcMain.handle('register-get-current', async () => {
    try {
      const cfg = loadDeviceConfig();
      return { success: true, data: { registerId: cfg?.register?.id ?? null, registerName: cfg?.register?.name ?? null } };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('register-set-current', sesion.proteger('register-set-current', async (_event, payload = {}) => {
    try {
      const id = Number(payload?.id);
      if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'id inválido.' };

      /* PRIMERO se reclama, DESPUES se guarda.
         Guardar antes dejaria a esta maquina creyendo que es la Caja 2 con la
         Caja 2 en manos de otro equipo: la pantalla diria una cosa y cada
         venta se rechazaria por otra. Si la caja esta tomada, aqui no cambia
         nada y se devuelve quien la tiene. */
      const anterior = loadDeviceConfig()?.register ?? null;
      const rs = await cajaArrendada.reclamar(id, payload?.name ?? null);
      if (!rs.ok) {
        return {
          success: false,
          error: rs.data?.mensaje || rs.error || 'No se pudo tomar esta caja.',
          data: rs.data ?? null,
        };
      }

      const current = loadDeviceConfig();
      const merged = {
        ...current,
        register: { id, name: payload?.name ?? null }
      };
      saveDeviceConfig(merged);

      // Soltar la caja ANTERIOR, si habia otra: cambiar de caja no debe dejar
      // la de antes bloqueada cinco minutos por un equipo que ya no la usa.
      if (anterior?.id && Number(anterior.id) !== id) {
        cajaArrendada.soltarOtra(Number(anterior.id)).catch(() => { /* caduca sola */ });
      }

      return { success: true, data: merged.register, lease: rs.data ?? null };
    } catch (err) {
      console.error('register-set-current:', err);
      return { success: false, error: err.message };
    }
  }));

  // ===== ARRIENDO DE CAJA (una caja, un equipo) =====

  /** El catalogo CON quien tiene cada caja, resuelto con el reloj del servidor. */
  ipcMain.handle('registers-assignments', async (_event, onlyActive = false) => {
    try {
      const pool = await poolPromise;
      const result = await pool.request()
        .input('machine_id', sql.NVarChar(64), cajaArrendada.identidad().machineId)
        .input('only_active', sql.Bit, onlyActive ? 1 : 0)
        .execute('sp_get_register_assignments');
      return { success: true, data: result.recordset ?? [], yo: cajaArrendada.instantanea() };
    } catch (err) {
      console.error('registers-assignments:', err);
      return { success: false, error: err.message };
    }
  });

  /** Estado del arriendo de ESTA maquina, sin ir a la base. */
  ipcMain.handle('register-lease-status', async () => ({ success: true, data: cajaArrendada.instantanea() }));

  /** Soltar la caja de esta maquina a proposito. */
  ipcMain.handle('register-release', sesion.proteger('register-release', async () => {
    const r = await cajaArrendada.soltar('EQUIPO');
    return { success: r.ok, data: r.data ?? null, error: r.error ?? null };
  }));

  /**
   * La escotilla: liberar la caja de un equipo que ya no existe.
   *
   * Sin esto, cambiar una PC robada o reinstalada obligaria a esperar a que
   * caduque el arriendo. Con esto es inmediato, y queda registrado que lo hizo
   * un administrador y no el propio equipo.
   */
  ipcMain.handle('register-release-admin', sesion.proteger('register-release-admin', async (_event, payload = {}) => {
    const id = Number(payload?.id);
    if (!Number.isFinite(id) || id <= 0) return { success: false, error: 'id inválido.' };
    const r = await cajaArrendada.liberarComoAdmin(id);
    return { success: r.ok, data: r.data ?? null, error: r.error ?? null };
  }));

  // ===== RED MULTICAJA (prueba / MonoCaja -> MultiCaja) =====

  ipcMain.handle('network:diagnose', async (_event, plan = null) => {
    try { return { success: true, data: await redMulticaja.diagnosticar(plan) }; }
    catch (err) {
      console.error('network:diagnose:', err);
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('network:prepare', sesion.proteger('network:prepare', async (_event, payload = {}) => {
    try {
      const r = await redMulticaja.preparar({ rotar: !!payload?.rotar });
      return r.ok ? { success: true, data: r } : { success: false, error: r.error, data: r };
    } catch (err) {
      console.error('network:prepare:', err);
      return { success: false, error: err.message };
    }
  }));

  ipcMain.handle('network:reveal-password', sesion.proteger('network:reveal-password', async () => {
    try {
      const r = redMulticaja.revelarContrasena();
      return r.ok ? { success: true, data: r } : { success: false, error: r.error };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }));


  ipcMain.handle('setup-run', async (_event, payload = {}) => {
  try {
    const role = payload.role;
    const ocusPassword = payload.ocusPassword;
    const saPassword = payload.saPassword;

    /* LA DIRECCION DEL SERVIDOR SE NORMALIZA AQUI, NO EN LA PANTALLA.
       -------------------------------------------------------------
       El asistente hacia `serverIp + '\\SQLEXPRESS'` sin mirar lo que habia
       escrito la persona. Quien escribia solo la IP tenia suerte; quien
       escribia `192.168.100.211\SQLEXPRESS` -lo mismo que acababa de probar
       con sqlcmd, que es lo natural- acababa con
       `192.168.100.211\SQLEXPRESS\SQLEXPRESS` guardado en disco.

       Se normaliza en el proceso principal porque este es el UNICO sitio que
       escribe `db-config.json`. Arreglarlo solo en la pantalla dejaria a
       cualquier otra ruta libre de volver a construir la cadena a mano, que
       es exactamente como aparecio el fallo. */
    const forma = normalizarServidor(payload.server);
    if (!forma.ok) {
      // Se falla ANTES de escribir nada y antes de intentar conectar: no hay
      // ninguna razon para hacerle esperar 20 reintentos a alguien cuya
      // direccion ya sabemos que no puede funcionar.
      return { ok: false, error: forma.error };
    }
    const server = forma.server;
    if (server !== String(payload.server ?? '').trim()) {
      console.log(`[SETUP] Servidor normalizado: "${payload.server}" -> "${server}"`);
    }

    // 1) Escribe db-config.json segun el rol
    const dbConfig = (role === 'principal')
      ? { server, database: DB_NAME, auth: 'windows' }
      : { server, database: DB_NAME, auth: 'sql', user: 'ocus_app', password: ocusPassword };

    fs.writeFileSync(
      path.join(app.getPath('userData'), 'db-config.json'),
      JSON.stringify(dbConfig, null, 2), 'utf8'
    );

    // 2) Prepara el servidor (instala SQL en principal / valida en secundaria)
    // Alta de un host nuevo: se exige el contrato completo del motor. Aqui se
    // esta estrenando la base de un negocio, no arrancando una que ya opera.
    const setupRes = await setupServer.ensureServerReady({
      role, server, dbName: DB_NAME, saPassword, ocusPassword,
      altaDeHost: role === 'principal'
    });

    if (!setupRes?.ok) {
      return { ok: false, error: 'No se pudo preparar el servidor.' };
    }

    /* 3) Confirmar que la base responde DE VERDAD, con la configuracion que
          se acaba de escribir.

          `reconnect()` invalida cualquier intento anterior antes de empezar
          (ver la generacion en db.js). Sin eso, aqui podia devolverse un bucle
          que llevaba medio minuto reintentando con la configuracion VIEJA, y
          el asistente concluia "no se pudo conectar con la computadora
          principal" teniendo ya guardada la configuracion buena.

          Se exige tambien en la principal: si la base no responde, es mejor
          decirlo ahora -con el asistente abierto y la persona delante- que
          dejar `install-config.json` escrito y que el fallo aparezca en el
          siguiente arranque, sin asistente al que volver. */
    try {
      await db.reconnect();
    } catch (e) {
      console.error('setup-run: conexion inicial:', e.message);
    }
    const st = db.getState();
    if (st.status !== 'connected') {
      return {
        ok: false,
        error: role === 'secundaria'
          ? `No se pudo conectar con la computadora principal (${server}). ${st.error || 'Revisa la IP y la red.'}`
          : `No se pudo conectar con la base de datos. ${st.error || ''}`.trim(),
      };
    }

    // 4) Guarda la config de instalacion (sin contrasenas en claro)
    saveInstallConfig({ role, server, configuredAt: new Date().toISOString() });

    // 5) Cierra el asistente y arranca la app normal
    if (setupWindow) { setupWindow.close(); setupWindow = null; }
    await bootMainApp();

    return { ok: true };
  } catch (err) {
    console.error('setup-run:', err);
    return { ok: false, error: err.message };
  }
});

/**
 * Que va a guardar Wybix con lo que la persona acaba de escribir.
 *
 * Lo usa el asistente mientras se teclea, para poder decir "asi voy a
 * conectarme" o "esto no puede funcionar" ANTES de pulsar el boton. La regla
 * es exactamente la misma que aplica `setup-run`: una sola gramatica, y la
 * pantalla la consulta en vez de reimplementarla.
 */
ipcMain.handle('setup-normalizar-servidor', async (_event, texto) => {
  const r = normalizarServidor(texto);
  return r.ok
    ? { ok: true, server: r.server, completado: r.completado }
    : { ok: false, error: r.error };
});

ipcMain.handle('cloud-get-config', async () => ({ success: true, data: cloudSync.getCloudConfig() }));

ipcMain.handle('cloud-set-config', sesion.proteger('cloud-set-config', async (_event, partial = {}) => {
  const res = cloudSync.setCloudConfig(partial);
  cloudSync.startScheduler();  
  return res;
}));

ipcMain.handle('cloud-push-now', sesion.proteger('cloud-push-now', async () => cloudSync.pushNow()));

ipcMain.handle('cloud-ensure-provisioned', sesion.proteger('cloud-ensure-provisioned', async (_e, nombre) => cloudSync.ensureProvisioned(nombre)));
// Fase 1: el QR lleva una invitacion de un solo uso; generarla es administrar.
ipcMain.handle('cloud-get-pairing', sesion.proteger('cloud-get-pairing', async () => cloudSync.getPairingPayload()));
ipcMain.handle('cloud-set-anon-key', sesion.proteger('cloud-set-anon-key', async (_e, key) => cloudSync.setAnonKey(key)));
ipcMain.handle('cloud-delete-account', sesion.proteger('cloud-delete-account', async () => cloudSync.deleteAccount()));

/* FASE 1 · EMPRESA -> SUCURSAL -> EQUIPO
   Una sucursal NUEVA (otra base de SQL Server) entra a una empresa existente
   con el codigo que genera el dueño o la principal de otra sucursal. Nunca
   SQL a SQL: cada sucursal habla con la nube. */
async function nubeSegura(fn) {
  try { return await fn(); }
  catch (e) { return { success: false, code: e.code ?? null, error: e.message }; }
}
ipcMain.handle('cloud:unirse-codigo', sesion.proteger('cloud:unirse-codigo',
  async (_e, codigo) => nubeSegura(() => cloudSync.unirseConCodigo(codigo))));
ipcMain.handle('cloud:crear-sucursal', sesion.proteger('cloud:crear-sucursal',
  async (_e, p) => nubeSegura(() => cloudSync.crearSucursal({ nombre: p?.nombre, tipo: p?.tipo, starts_at: p?.starts_at, ends_at: p?.ends_at }))));
ipcMain.handle('cloud:estado', sesion.proteger('cloud:estado', async () => nubeSegura(() => cloudSync.estadoNube())));

/* FASE 2 · TRANSFERENCIAS CON EVENTOS (ferias)
   Esta sucursal es la autoridad de SU inventario: mandar a una feria es una
   SALIDA aqui (sp_transfer_send) y recibir el sobrante es una ENTRADA
   (sp_transfer_receive_return). Quien lo hace sale de la sesion. Al enviar
   se firma el comprobante QR para que la tablet pueda recibir sin Internet. */
ipcMain.handle('transferencias:listar', sesion.proteger('transferencias:listar', async () => nubeSegura(async () => {
  const pool = await poolPromise;
  const r = await pool.request().input('max_rows', sql.Int, 50).execute('sp_transfer_list');
  let nube = { returns: [], events: [], received: [], sinConexion: false };
  try { nube = await cloudSync.bandejaTransferencias(); }
  catch (e) { nube.sinConexion = true; nube.error = e.message; }
  return { success: true, transferencias: r.recordsets?.[0] ?? [], lineas: r.recordsets?.[1] ?? [], ...nube };
})));

ipcMain.handle('transferencias:enviar', sesion.proteger('transferencias:enviar', async (_e, p, ses) => nubeSegura(async () => {
  const pool = await poolPromise;
  // La pantalla trabaja con ids locales; la transferencia viaja con UUID (lo que entiende la tablet).
  const ids = (p?.lines ?? []).map((l) => Number(l.product_id)).filter((n) => Number.isInteger(n) && n > 0);
  if (ids.length) {
    const u = await pool.request().query(`SELECT id, LOWER(CONVERT(VARCHAR(36), uuid)) AS uuid FROM dbo.products WHERE id IN (${ids.join(',')});`);
    const mapa = new Map(u.recordset.map((x) => [Number(x.id), x.uuid]));
    p = { ...p, lines: p.lines.map((l) => ({ ...l, product_uuid: l.product_uuid ?? mapa.get(Number(l.product_id)) })) };
  }
  const op = (() => { try { return cajaDeLaOperacion({}); } catch { return {}; } })();
  const r = await pool.request()
    .input('user_id', sql.Int, sesion.actorDe(ses))
    .input('event_location_uuid', sql.UniqueIdentifier, p?.event_location_uuid)
    .input('event_name', sql.NVarChar(120), p?.event_name ?? null)
    .input('lines', sql.NVarChar(sql.MAX), JSON.stringify((p?.lines ?? []).map((l) => ({ product_uuid: l.product_uuid, qty: Number(l.qty) }))))
    .input('note', sql.NVarChar(255), p?.note ?? null)
    .input('machine_name', sql.NVarChar(120), op?.machineName ?? os.hostname())
    .input('transfer_uuid', sql.UniqueIdentifier, p?.transfer_uuid ?? null)
    .execute('sp_transfer_send');
  const cab = r.recordsets?.[0]?.[0];
  const lineas = r.recordsets?.[1] ?? [];
  let qr = null;
  try {
    const f = await cloudSync.firmarTransferencia({ transfer_uuid: cab.transfer_uuid, event_location_uuid: p.event_location_uuid,
      lines: lineas.map((l) => ({ product_uuid: l.product_uuid, qty: l.qty_sent })) });
    if (f) {
      qr = f.qr;
      await pool.request().input('u', sql.UniqueIdentifier, cab.transfer_uuid).input('f', sql.NVarChar(200), f.firma)
        .query('UPDATE dbo.stock_transfers SET manifest_signature = @f WHERE uuid = @u AND manifest_signature IS NULL;');
    }
  } catch (e) { console.error('[TRANSFERENCIAS] sin comprobante QR:', e.message); }
  cloudSync.hechosAhora?.();
  return { success: true, transfer_uuid: cab.transfer_uuid, ya_existia: !!cab.ya_existia, lineas, qr };
})));

ipcMain.handle('transferencias:recibir-retorno', sesion.proteger('transferencias:recibir-retorno', async (_e, p, ses) => nubeSegura(async () => {
  const pool = await poolPromise;
  const op = (() => { try { return cajaDeLaOperacion({}); } catch { return {}; } })();
  const r = await pool.request()
    .input('user_id', sql.Int, sesion.actorDe(ses))
    .input('transfer_uuid', sql.UniqueIdentifier, p?.transfer_uuid)
    .input('event_location_uuid', sql.UniqueIdentifier, p?.event_location_uuid)
    .input('event_name', sql.NVarChar(120), p?.event_name ?? null)
    .input('lines', sql.NVarChar(sql.MAX), JSON.stringify((p?.lines ?? []).map((l) => ({ product_uuid: l.product_uuid, qty_sent: Number(l.qty_sent), qty_received: Number(l.qty_received) }))))
    .input('machine_name', sql.NVarChar(120), op?.machineName ?? os.hostname())
    .execute('sp_transfer_receive_return');
  cloudSync.hechosAhora?.();
  return { success: true, ...(r.recordset?.[0] ?? {}) };
})));

/* FASE 1 · CFDI POR LA NUBE CON LA CREDENCIAL DEL EQUIPO (P0 fiscal)
   Antes la pantalla llamaba a las funciones fiscales con la llave anonima
   publica y un `issuerId` propio: con conocer un id se timbraba a nombre de
   otro RFC. Ahora va por aqui: el proceso principal agrega la credencial del
   EQUIPO (que nunca llega al renderer) y la nube resuelve empresa -> emisor
   -> factura. Lo que mande la pantalla sobre el emisor solo elige DENTRO de
   la empresa. */
const FISCAL_NUBE = {
  'fiscal:timbrar': 'fiscal-stamp-invoice',
  'fiscal:cancelar': 'fiscal-cancel-invoice',
  'fiscal:archivos': 'fiscal-invoice-files',
  'fiscal:registrar-emisor': 'fiscal-register-issuer',
};
let historicoFiscalReclamado = null;
ciclo.registrarMemoria('fiscal-historico', () => { historicoFiscalReclamado = null; });
/* TRANSICION: el emisor y las facturas de antes de la Fase 1 se reclaman una
   vez para que la nube sepa de que empresa son (si otra empresa reclama lo
   mismo, queda en conflicto y lo revisa Wybix; no se inventa dueño). */
async function reclamarHistoricoFiscal() {
  if ((loadInstallConfig()?.role ?? 'principal') !== 'principal') return;
  const pool = await poolPromise;
  const cfg = (await pool.request().execute('sp_get_fiscal_config')).recordset?.[0];
  const persona = cfg?.fiscalapi_issuer_id;
  if (!persona || historicoFiscalReclamado === persona) return;
  const facturas = (await pool.request().query(`
    SELECT fiscalapi_invoice_id AS invoiceId, uuid, serie, folio, total, CAST(CASE WHEN estado = 'cancelada' THEN 1 ELSE 0 END AS BIT) AS cancelada
      FROM dbo.invoices WHERE fiscalapi_invoice_id IS NOT NULL;`)).recordset ?? [];
  await cloudSync.llamarFiscal('fiscal-claim-history', { issuerId: persona, invoices: facturas });
  historicoFiscalReclamado = persona;
}
function fiscalPorNube(canal) {
  return async (_e, cuerpo) => nubeSegura(async () => {
    if (canal !== 'fiscal:registrar-emisor') {
      await reclamarHistoricoFiscal().catch(e => console.error('[FISCAL] historico pendiente:', e.message));
    }
    return cloudSync.llamarFiscal(FISCAL_NUBE[canal], cuerpo && typeof cuerpo === 'object' ? cuerpo : {});
  });
}
ipcMain.handle('fiscal:timbrar', sesion.proteger('fiscal:timbrar', fiscalPorNube('fiscal:timbrar')));
ipcMain.handle('fiscal:cancelar', sesion.proteger('fiscal:cancelar', fiscalPorNube('fiscal:cancelar')));
ipcMain.handle('fiscal:archivos', sesion.proteger('fiscal:archivos', fiscalPorNube('fiscal:archivos')));
ipcMain.handle('fiscal:registrar-emisor', sesion.proteger('fiscal:registrar-emisor', fiscalPorNube('fiscal:registrar-emisor')));


//FACTURACION

ipcMain.handle('fiscal-get-config', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_get_fiscal_config');
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fiscal-save-config', sesion.proteger('fiscal-save-config', async (_e, cfg) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('rfc', sql.NVarChar(13), cfg.rfc)
      .input('razon_social', sql.NVarChar(255), cfg.razon_social)
      .input('regimen_fiscal', sql.NVarChar(5), cfg.regimen_fiscal)
      .input('codigo_postal', sql.NVarChar(5), cfg.codigo_postal)
      .input('serie', sql.NVarChar(25), cfg.serie)
      .execute('sp_save_fiscal_config');
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('fiscal-set-issuer-ref', sesion.proteger('fiscal-set-issuer-ref', async (_e, issuerId) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('fiscalapi_issuer_id', sql.NVarChar(100), issuerId)
      .execute('sp_set_fiscal_issuer_ref');
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('fiscal-get-invoices', async (_e, filtros) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('estado', sql.NVarChar(20), filtros?.estado ?? null)
      .input('busqueda', sql.NVarChar(100), filtros?.busqueda ?? null)
      .execute('sp_get_invoices');
    return { success: true, data: r.recordset ?? [] };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fiscal-get-invoices-counts', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_get_invoices_counts');
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fiscal-save-invoice', sesion.proteger('fiscal-save-invoice', async (_e, inv) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('sale_id', sql.Int, inv.sale_id ?? null)
      .input('serie', sql.NVarChar(25), inv.serie ?? null)
      .input('folio', sql.NVarChar(40), inv.folio ?? null)
      .input('uuid', sql.NVarChar(50), inv.uuid ?? null)
      .input('receptor_rfc', sql.NVarChar(13), inv.receptor_rfc)
      .input('receptor_razon_social', sql.NVarChar(255), inv.receptor_razon_social)
      .input('receptor_regimen', sql.NVarChar(5), inv.receptor_regimen)
      .input('receptor_uso_cfdi', sql.NVarChar(5), inv.receptor_uso_cfdi)
      .input('receptor_codigo_postal', sql.NVarChar(5), inv.receptor_codigo_postal)
      .input('receptor_email', sql.NVarChar(255), inv.receptor_email ?? null)
      .input('metodo_pago', sql.NVarChar(3), inv.metodo_pago ?? 'PUE')
      .input('forma_pago', sql.NVarChar(3), inv.forma_pago ?? '01')
      .input('subtotal', sql.Decimal(12,2), inv.subtotal ?? 0)
      .input('descuento', sql.Decimal(12,2), inv.descuento ?? 0)
      .input('iva', sql.Decimal(12,2), inv.iva ?? 0)
      .input('total', sql.Decimal(12,2), inv.total ?? 0)
      .input('estado', sql.NVarChar(20), inv.estado ?? 'timbrada')
      .input('fiscalapi_invoice_id', sql.NVarChar(100), inv.fiscalapi_invoice_id ?? null)
      .input('xml_content', sql.NVarChar(sql.MAX), inv.xml_content ?? null)
      .input('error_mensaje', sql.NVarChar(sql.MAX), inv.error_mensaje ?? null)
      .execute('sp_save_invoice');
    return { success: true, id: r.recordset?.[0]?.id ?? null };
  } catch (e) { return { success: false, error: e.message }; }
}));

ipcMain.handle('fiscal-get-invoice-files-data', async (_e, id) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().input('id', sql.Int, id).execute('sp_get_invoice_files_data');
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fiscal-cancel-invoice', sesion.proteger('fiscal-cancel-invoice', async (_e, p) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('id', sql.Int, p.id)
      .input('motivo_cancelacion', sql.NVarChar(2), p.motivo_cancelacion)
      .input('folio_sustitucion', sql.NVarChar(50), p.folio_sustitucion ?? null)
      .execute('sp_cancel_invoice');
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) { return { success: false, error: e.message }; }
}));

//LICENCIA
ipcMain.handle('get-machine-id', async () => {
  // El sellado en la licencia, mientras siga siendo la misma maquina: un
  // renombrado o un fallo de WMI no deben cambiar el identificador con el que
  // el cliente ya esta dado de alta en el servidor de activacion.
  try { return licenseStore.machineIdEstable(contextoLicencia()); }
  catch {
    if (!cachedMachineId) cachedMachineId = generarMachineId();
    return cachedMachineId;
  }
});

// Abre una URL en el NAVEGADOR del sistema (no en una ventana de Electron)
ipcMain.handle('open-external', async (_event, url) => {
  try {
    const u = String(url || '');
    if (!/^https?:\/\//i.test(u)) return { ok: false, error: 'URL no valida' };
    await shell.openExternal(u);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

//Setup

/**
 * ¿YA SE DIO DE ALTA ESTE NEGOCIO?
 *
 * LA REGLA: hay usuarios activos O hay negocio configurado.
 *
 * Antes era solo `usuarios > 0`, y `negocio_configurado` se calculaba sin que
 * nadie lo leyera. Cambiarlo a solo `negocio_configurado` habria sido peor:
 * una instalacion antigua a la que le faltara la fila -por la razon que
 * fuera- habria vuelto al asistente, y volver al asistente en una caja que ya
 * opera es lo mas caro que puede pasar aqui.
 *
 * Con OR el conjunto de instalaciones "ya configuradas" solo puede CRECER
 * respecto a lo que habia: ninguna que hoy entra directa puede empezar a ver
 * el asistente. Esa es la propiedad que hacia falta.
 *
 * Y ARREGLA UN FALLO REAL. `sp_setup_status` cuenta `users WHERE active = 1`:
 * un negocio que desactivara a todos sus usuarios -o al unico administrador-
 * pasaba a tener cero, y la aplicacion le ofrecia dar de alta el negocio otra
 * vez encima de sus datos. Con la fila de `business_config` presente, eso ya
 * no puede pasar.
 *
 * COMPROBADO QUE NO SE ADELANTA: una base recien restaurada del template y
 * migrada tiene 0 usuarios y 0 filas en `business_config`. La fila la escribe
 * `sp_setup_inicial`, en la misma transaccion que crea al administrador, asi
 * que una instalacion nueva sigue viendo el asistente.
 */
ipcMain.handle('setup-status', async () => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_setup_status');
    const row = r.recordset?.[0] ?? { usuarios: 0, negocio_configurado: 0 };
    const usuarios = Number(row.usuarios) || 0;
    const negocio = Number(row.negocio_configurado) || 0;
    return {
      success: true,
      /* La regla vive en `lib/setup-estado.js` para que una prueba pueda
         ejercitarla contra cada forma de instalacion. Ver ahi el porque. */
      configurado: estaConfigurado(row),
      /* Se devuelven los dos por separado: una instalacion con negocio pero
         sin usuarios activos esta configurada Y ademas tiene un problema, y
         quien mire esto tiene que poder distinguirlo. */
      data: { ...row, usuarios, negocio_configurado: negocio },
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
});
 
// Crea el usuario administrador y los datos del negocio
ipcMain.handle('setup-inicial', async (_e, p) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request()
      .input('usuario', sql.NVarChar(50), p.usuario)
      .input('password', sql.NVarChar(255), p.password)
      .input('business_name', sql.NVarChar(200), p.business_name)
      .input('address', sql.NVarChar(300), p.address ?? null)
      .input('phone', sql.NVarChar(50), p.phone ?? null)
      .input('rfc', sql.NVarChar(50), p.rfc ?? null)
      .input('business_profile', sql.NVarChar(20), p.business_profile ?? null)
      .execute('sp_setup_inicial');
    // El alta ESCRIBE business_config. Sin invalidar aqui, `getConfig` seguiria
    // sirviendo lo que hubiera memorizado antes del alta, y el renderer no
    // puede ganarle a un cache que vive en el proceso principal: recargar a la
    // fuerza desde la pantalla devolveria igualmente el valor viejo.
    businessConfig = null;
    return { success: true, data: r.recordset?.[0] ?? null };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ============================================================================
//  LICENCIA (proceso principal)
// ----------------------------------------------------------------------------
//  Todo lo que toca la licencia pasa por aquí y por electron/licencia/:
//
//   - La licencia es un CERTIFICADO FIRMADO por el servidor (ES256). Aquí se
//     verifica con la clave pública; no se puede fabricar ni estirar.
//   - Solo se guarda lo que ESTE proceso pidió al servidor o un archivo que
//     verifica. El renderer ya no puede escribir una licencia (antes existía
//     `license:save`, que guardaba lo que la pantalla le mandara).
//   - Nada de esto bloquea una venta: refrescar es en segundo plano y con
//     tiempo límite; sin red se usa el certificado local.
// ============================================================================
// En qué claves se confía: el instalador, SOLO producción. Sin empaquetar
// también las de desarrollo, y en pruebas E2E la clave efímera del arnés.
const E2E = process.env.WYBIX_E2E === '1' && !app.isPackaged;
const licencia = crearLicencia({
  store: licenseStore, contexto: contextoLicencia,
  // KIDs revocados: aparte de la licencia y solo crecen (liberar el equipo no los borra).
  revocaciones: crearRevocaciones({ archivo: path.join(app.getPath('userData'), 'licencia-kids-revocados.json'), fijas: REVOCADAS }),
  llaves: llavesDeConfianza({
    empaquetado: app.isPackaged,
    extra: E2E && process.env.WYBIX_E2E_LLAVE_PUBLICA ? { 'e2e-1': process.env.WYBIX_E2E_LLAVE_PUBLICA } : null,
  }),
});

/* 0082 · LICENCIA POR EMPRESA (electron/empresas/licencia-empresa.js).
   La base de la instalación la cubre la licencia del equipo; cada empresa
   local adicional ocupa una «Empresa adicional» del certificado o tiene 30
   días de prueba, y después queda en solo consulta. Los canales protegidos
   preguntan a este evaluador, no al de la licencia a secas. */
const licenciaEmpresas = require('./empresas/licencia-empresa').crearLicenciaEmpresas({
  licencia,
  basesLocales: async () => (await empresas.locales.listar()).map(e => e.base),
  baseActiva: () => db.getConnectionConfig().database,
  principal: () => loadInstallConfig()?.empresaPrincipal ?? null,
  logError: console.error,
});
/* La prueba de una empresa vence con la app abierta: se recalcula seguido. */
setInterval(() => { void licenciaEmpresas.refrescar(); }, 10 * 60_000).unref?.();

/* WYBIX, ASISTENTE OPERATIVO (docs/arquitectura/asistente-operativo.md).
   Revisa el negocio activo con reglas (sin IA generativa), conversa en el
   chat del dock y propone planes que la pantalla ejecuta con la API de
   siempre. Es un servicio de la EMPRESA: se reinicia al cambiar de empresa. */
const asistente = require('./asistente').crearAsistente({
  sql, poolPromise,
  modulosActivos: async () => modulosActivos(),
  licenciaEstado: () => licencia.estado(),
  respaldo: () => backup.loadBackupConfig(),
  nubeActiva: () => !!cloudSync.getCloudConfig()?.enabled,
  equipo: () => loadDeviceConfig(),
  /* La configuración de avisos por WhatsApp (en la nube): «ya no avises de las membresías» cambia solo eso. */
  whatsappConfig: async () => (avisosWhatsapp ? avisosWhatsapp.leerConfig(true) : null),
  /* Multisucursal (nube): sucursales, excepciones y traspasos por recibir, para armar las tarjetas. */
  multi: () => cloudSync.multi ?? null,
  /* Eventos (ferias) a los que se les manda mercancía. */
  eventos: async () => (await cloudSync.bandejaTransferencias()).events ?? [],
  /* Empresas de este grupo (locales) y de otras computadoras (remotas). */
  empresas: () => empresas,
  carpetaDatos: app.getPath('userData'),
  avisar: () => { for (const w of BrowserWindow.getAllWindows()) { try { w.webContents.send('asistente:cambio'); } catch { /* ventana cerrada */ } } },
});
ciclo.registrarServicio('asistente', asistente.servicio);
require('./ipc/asistente').registrar({ ipcMain, asistente });

// Solo pruebas E2E, y nunca en el instalador: el arnés firma un certificado
// con SU clave efímera (arriba) para el machineId de este equipo y lo aplica
// desde el PROCESO PRINCIPAL con electronApp.evaluate. El renderer sigue sin
// poder escribir una licencia.
if (E2E) {
  global.__wybixE2E = {
    machineId: () => licenseStore.machineIdEstable(contextoLicencia()),
    sembrarCertificado(certificate) { const r = licencia.aplicarRespuesta({ certificate }); return { ...r, estado: licencia.estado(true) }; },
  };
}

async function llamarLicencias(funcion, cuerpo, ms = 10000) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(`${FUNCIONES_URL}/functions/v1/${funcion}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${ANON_KEY}`, 'apikey': ANON_KEY },
      body: JSON.stringify(cuerpo),
      signal: controller.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    return { res, data };
  } finally {
    clearTimeout(t);
  }
}

/** Lo que la pantalla necesita saber de la licencia (para pintar; decide el proceso principal). */
function estadoParaPantalla(forzar = false) {
  const e = licencia.estado(forzar);
  const ev = licencia.evaluador();
  return { ...e, ventaEsencial: ev.ventaEsencial, machineCode: machineIdDeEsteEquipo() };
}

ipcMain.handle('license:activate', async (_event, payload) => {
  try {
    const licenseKey = typeof payload === 'string' ? payload : payload?.licenseKey;
    const machineAlias = typeof payload === 'object' ? payload?.machineAlias : null;
    if (!licenseKey) return { ok: false, error: 'Falta la clave de licencia.' };

    const { res, data } = await llamarLicencias('license-check', {
      action: 'activate',
      licenseKey: String(licenseKey).trim().toUpperCase(),
      machineId: machineIdDeEsteEquipo(),
      machineAlias,
    });
    if (!res.ok || !data?.success) {
      const error = data?.error
        || (res.status === 404 ? 'El servicio de licencias no responde. Intenta más tarde.' : 'La clave no es válida o ya está en uso.');
      return { ok: false, error, code: data?.code };
    }
    const r = licencia.aplicarRespuesta(data);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, plan: data.plan, customerName: data.customerName };
  } catch (err) {
    console.error('license:activate:', err);
    const error = err?.name === 'AbortError'
      ? 'La validación tardó demasiado. Revisa tu internet e intenta de nuevo.'
      : 'No hay conexión para validar la licencia.';
    return { ok: false, error };
  }
});

// La licencia, resumida para la pantalla. Solo lectura.
ipcMain.handle('license:get', async () => {
  try {
    const e = licencia.estado();
    if (!e || e.modo === 'NONE') return null;
    return {
      plan: e.plan, edition: e.edition ?? null, customerName: e.customerName ?? '',
      machineId: machineIdDeEsteEquipo(), revalidateBy: e.validUntil ?? e.revalidateBy ?? null,
      issuedAt: e.issuedAt ?? null, maxRegisters: e.registersMax ?? null,
    };
  } catch { return null; }
});

// Iniciar PRUEBA GRATIS de 30 días (una por equipo, validada en la nube).
ipcMain.handle('license:start-trial', async (_event, payload = {}) => {
  try {
    const { data } = await llamarLicencias('trial-license', {
      action: 'start',
      machineId: machineIdDeEsteEquipo(),
      businessName: payload?.businessName ?? null,
      email: payload?.email ?? null,
    });
    if (!data?.success) return { ok: false, error: data?.error || 'No se pudo iniciar la prueba.' };
    const r = licencia.aplicarRespuesta(data);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true, expiresAt: data.expiresAt, trialExpired: !!data.trialExpired };
  } catch (err) {
    console.error('license:start-trial:', err);
    return { ok: false, error: 'Necesitas conexion a internet para iniciar tu prueba.' };
  }
});

/**
 * EL NOMBRE DEFINITIVO DEL NEGOCIO, HACIA LA NUBE. Best effort: la prueba ya
 * está activa y el negocio configurado; si falla, se queda como estaba.
 */
ipcMain.handle('license:sync-trial-name', async (_event, payload = {}) => {
  try {
    const businessName = String(payload?.businessName || '').trim();
    if (!businessName) return { ok: false, error: 'Sin nombre.' };
    const { data } = await llamarLicencias('trial-license', { action: 'rename', machineId: machineIdDeEsteEquipo(), businessName });
    return { ok: !!data?.success };
  } catch {
    return { ok: false };
  }
});

/**
 * EL GIRO DE LA PRUEBA, elegido en el alta del negocio (Comercios,
 * Restaurantes y Cafeterías o Servicios). Lo PIDE el alta; lo decide el
 * servidor, que devuelve el certificado con ESE giro. El perfil del negocio
 * no otorga nada por sí mismo. Sin red, queda pendiente y se manda en el
 * siguiente refresco. Solo aplica a una prueba.
 */
const GIROS_PRUEBA = new Set(['COMMERCE', 'HOSPITALITY', 'SERVICES', 'HEALTH']);
async function mandarGiroPrueba(giro) {
  const { data } = await llamarLicencias('trial-license', { action: 'select_vertical', machineId: machineIdDeEsteEquipo(), vertical: giro }, 8000);
  if (!data?.success) return { ok: false, error: data?.error, code: data?.code };
  return licencia.aplicarRespuesta(data);
}
ipcMain.handle('license:trial-vertical', async (_event, payload = {}) => {
  const giro = String(payload?.vertical || '').toUpperCase();
  if (!GIROS_PRUEBA.has(giro)) return { ok: false, error: 'Giro desconocido.' };
  if (licencia.tipoGuardado() !== 'trial') return { ok: false, motivo: 'NO_ES_PRUEBA' };
  try {
    const r = await mandarGiroPrueba(giro);
    return { ...r, estado: estadoParaPantalla(true) };
  } catch {
    licencia.recordarGiroPrueba(giro);
    return { ok: false, pendiente: true, motivo: 'SIN_RED' };
  }
});

/**
 * REFRESCAR EN SEGUNDO PLANO: pide al servidor el certificado vigente de
 * este equipo (renovaciones, upgrades, cambios de plan). Sin red no pasa
 * nada: se sigue con el local. Nunca se llama antes de vender.
 *
 * También cuando el certificado guardado ya no verifica (TAMPER por una clave
 * revocada o retirada): quien decide es el servidor, por el machineId.
 */
async function refrescarLicencia() {
  /* E2E sin nube local: el certificado es el del arnés (e2e/perfil.js) y se
     queda. Sin esto, al entrar la caja pedía el suyo al servidor real, que
     conoce ESTE equipo: las pruebas acababan con la licencia de quien las
     corre (otro catálogo, otros giros) en vez de la que siembran. */
  if (E2E && !process.env.WYBIX_FUNCIONES_URL) return { ok: false, motivo: 'E2E' };
  const e = licencia.estado(true);
  if (!e || ['NONE', 'DEMO'].includes(e.modo)) return { ok: false, motivo: e?.modo };
  const tipo = licencia.tipoGuardado();
  const esPrueba = tipo === 'trial';
  try {
    const pendiente = esPrueba ? licencia.giroPruebaPendiente() : null;
    if (pendiente) await mandarGiroPrueba(pendiente).catch(() => null);
    const { res, data } = await llamarLicencias(esPrueba ? 'trial-license' : 'license-check',
      { action: esPrueba ? 'status' : 'validate', machineId: machineIdDeEsteEquipo() }, 8000);
    if (data?.success) {
      const r = licencia.aplicarRespuesta(data);
      return { ok: r.ok, error: r.error, estado: estadoParaPantalla(true) };
    }
    // La computadora fue liberada (se activó en otra) o la licencia se suspendió:
    // esta deja de estar autorizada. Es el mismo criterio de antes. Con un
    // certificado que no verifica no se borra nada: solo no se refrescó.
    if (!esPrueba && e.modo !== 'TAMPER' && (data?.code === 'NOT_ACTIVATED' || data?.code === 'SUSPENDED')) {
      licenseStore.clearLicense();
      licencia.olvidar();
      return { ok: false, motivo: data.code, estado: estadoParaPantalla(true) };
    }
    return { ok: false, motivo: `HTTP_${res.status}` };
  } catch {
    return { ok: false, motivo: 'SIN_RED' };
  }
}

ipcMain.handle('license:refresh', async () => refrescarLicencia());

/**
 * IMPORTAR una licencia (.wybix-license) llevada en USB: para la caja sin
 * Internet. Se verifica la firma, que sea de ESTE equipo y que no sea más
 * vieja que la actual; si algo falla, la licencia actual no se toca.
 */
ipcMain.handle('license:import', async (event) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    const r = await dialog.showOpenDialog(win, {
      title: 'Importar licencia de Wybix',
      properties: ['openFile'],
      filters: [{ name: 'Licencia de Wybix', extensions: ['wybix-license', 'json'] }],
    });
    if (r.canceled || !r.filePaths?.[0]) return { ok: false, cancelado: true };
    const st = fs.statSync(r.filePaths[0]);
    if (st.size > 64 * 1024) return { ok: false, error: 'El archivo es demasiado grande para ser una licencia.' };
    const out = licencia.importar(fs.readFileSync(r.filePaths[0], 'utf8'));
    return out.ok ? { ok: true, estado: estadoParaPantalla(true) } : out;
  } catch (err) {
    console.error('license:import:', err);
    return { ok: false, error: 'No se pudo leer el archivo.' };
  }
});

/**
 * LIBERAR esta computadora (cambio de PC). Sin límite de veces. El servidor
 * exige la prueba de que es esta licencia: el certificado firmado del equipo.
 */
ipcMain.handle('license:release', sesion.proteger('license:release', async () => {
  try {
    const { data } = await llamarLicencias('license-check', {
      action: 'release', machineId: machineIdDeEsteEquipo(), certificate: licencia.certificadoActual(),
    });
    if (!data?.success) return { ok: false, error: data?.error || 'No se pudo liberar la computadora.' };
    licenseStore.clearLicense();
    licencia.olvidar();
    return { ok: true };
  } catch {
    return { ok: false, error: 'Necesitas Internet para liberar esta computadora.' };
  }
}));

// Estado unificado: modo (TRIAL | ACTIVE | GRACE | SALE_ONLY | EXPIRED | ...),
// giros, límites y avisos. Compatible con el `state` anterior.
ipcMain.handle('license:status', async () => {
  try {
    return estadoParaPantalla(true);
  } catch (err) {
    console.error('license:status:', err);
    return { state: 'none', modo: 'NONE' };
  }
});

/**
 * «El inventario no se actualizó durante la Venta Esencial»: cuántas ventas
 * y entre qué fechas. La venta misma es la evidencia (sales.venta_esencial).
 */
ipcMain.handle('license:inventory-review', async () => {
  try {
    const rev = licencia.estado().revisionInventario;
    if (!rev) return { success: true, data: null };
    const pool = await poolPromise;
    const r = await pool.request().execute('sp_venta_esencial_resumen');
    const f = r.recordset?.[0] ?? {};
    return { success: true, data: { desde: f.desde ?? rev.desde, hasta: f.hasta ?? rev.hasta, ventas: Number(f.ventas) || 0 } };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('license:inventory-review-dismiss', sesion.proteger('license:inventory-review-dismiss',
  async () => licencia.descartarRevisionInventario()));

/* Refresco en segundo plano: al arrancar (sin esperar) y una vez al día. */
setTimeout(() => { refrescarLicencia().catch(() => {}); }, 20_000);
setInterval(() => { refrescarLicencia().catch(() => {}); }, 24 * 3600_000);










