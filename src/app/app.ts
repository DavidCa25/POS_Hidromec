import { Component, OnInit, effect, inject } from '@angular/core';
import { GuiaService } from './wx-guia/guia.service';
import { RouterOutlet } from '@angular/router';
import { CapabilityService } from '../core';
import { AutorizacionService } from '../core/autorizacion.service';
import { LicenseService } from '../services/license.service';
import { SetupInicial } from './setup-inicial/setup-inicial.component';
import { IniciarPruebaComponent } from './licencia/iniciar-prueba.component';
import { LicenciaVencidaComponent } from './licencia/licencia-vencida.component';
import { TrialBannerComponent } from './licencia/trial-banner.component';
import { SuscripcionAvisoComponent } from './licencia/suscripcion-aviso.component';

import { WxVirtualKeyboardComponent } from './wx-virtual-keyboard/wx-virtual-keyboard.component';
import { WxGuideLayerComponent } from './wx-guide/wx-guide-layer.component';
import { ADDON } from './marca/addon';
@Component({
  selector: 'app-root',
  standalone: true,
  // Los cuatro componentes solo se usan dentro de bloques @defer en la
  // plantilla: el compilador los saca del bundle inicial.
  imports: [RouterOutlet, SetupInicial, IniciarPruebaComponent, LicenciaVencidaComponent, TrialBannerComponent, SuscripcionAvisoComponent, WxVirtualKeyboardComponent, WxGuideLayerComponent],
  templateUrl: './app.html',
  styleUrls: ['./app.css']
})
export class App implements OnInit {
  listo = false;
  necesitaSetup = false;

  constructor(public license: LicenseService, private caps: CapabilityService, autorizacion: AutorizacionService) {
    // Roles v2: el diálogo de PIN / aprobación del dueño para toda la caja.
    autorizacion.iniciar();
    // La marca de la pantalla de cliente (hueco `pantallaCliente`). Electron
    // valida las rutas y se la pasa a esa ventana, aunque se haya abierto antes.
    void (window as any).electronAPI?.customerDisplayMarca?.(ADDON?.pantallaCliente ?? null);
    // Las alertas de toda la app, con Guide de esta sesión (y su cara cuando cambia la sesión).
    // Diferido: no entra al paquete inicial.
    const guia = inject(GuiaService);
    const alertas = import('./wx-alerta/wx-alerta');
    effect(() => { const v = guia.variante(); void alertas.then((m) => m.instalarAlertasWybix(v)); });
  }

  async ngOnInit() {
    /* En paralelo: no dependen una de otra, y esta espera la sufre cada
       arranque y cada cambio de empresa (la ventana se recarga). */
    await Promise.all([this.license.iniciar(), this.refrescarSetup()]);
    this.listo = true;

    // Re-valida la prueba contra la nube en segundo plano (corrige ediciones locales).
    this.license.revalidarPrueba();
  }

  // Tras iniciar la prueba o activar una licencia: recargar estado y setup.
  async onLicenciaLista() {
    await this.license.cargarEstado();
    await this.refrescarSetup();
  }

  private async refrescarSetup() {
    const st = await (window as any).electronAPI?.setupStatus?.();
    this.necesitaSetup = !st?.configurado;
  }

  /**
   * Salida del asistente hacia la aplicacion.
   *
   * Es la transicion de "sin configurar" a "configurado", asi que es aqui
   * donde las capacidades tienen que quedar al dia: el menu, las rutas y los
   * guards que se montan a continuacion leen de ellas. Antes solo se ocultaba
   * el asistente, y Hospitality no aparecia hasta el siguiente arranque.
   */
  async onSetupCompletado() {
    await this.caps.load(true);
    this.necesitaSetup = false;
  }
}
