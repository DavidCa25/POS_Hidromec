import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ConfigDrawerService } from '../config-drawer.service';
import Swal from 'sweetalert2';
import { BusinessProfile, CapabilityService } from '../../core';
import { WxSelectComponent, type WxOpcion } from '../wx-select/wx-select.component';

@Component({
    selector: 'app-negocio-panel',
    standalone: true,
    imports: [CommonModule, FormsModule, WxSelectComponent],
    templateUrl: './negocio-panel.component.html',
    styleUrls: ['../panel-controls.css']
})
export class NegocioPanelComponent implements OnInit {
    private get api() { return (window as any).electronAPI; }
    private readonly caps = inject(CapabilityService);

    form: {
        business_name: string; rfc: string; address: string; phone: string;
        ticket_footer: string; business_profile: BusinessProfile;
    } = {
        business_name: '', rfc: '', address: '', phone: '',
        ticket_footer: '', business_profile: 'RETAIL',
    };
    cargando = false;
    guardando = false;

    /* El giro de comercio o de alimentos. Decide los ejemplos y las categorias
       sugeridas de la plantilla de carga. Servicios tiene el suyo aparte. */
    giro = '';
    private girosPorPerfil: Record<string, { id: string; nombre: string }[]> = {};
    get opcionesGiro(): WxOpcion[] {
        return [{ valor: '', etiqueta: 'Sin especificar' },
            ...(this.girosPorPerfil[this.form.business_profile] ?? []).map(g => ({ valor: g.id, etiqueta: g.nombre }))];
    }

    readonly perfiles: { valor: BusinessProfile; titulo: string; desc: string; icono: string }[] = [
        { valor: 'RETAIL', titulo: 'Comercio', desc: 'Tienda, refaccionaria, ferretería, papelería. Vende productos tal cual entran al inventario.', icono: 'storefront' },
        { valor: 'HOSPITALITY', titulo: 'Alimentos y bebidas', desc: 'Cafetería, panadería, heladería, comida rápida. Además de productos, vende recetas que descuentan ingredientes.', icono: 'coffee' },
    ];

    /* 0099 · Vender sin existencias, para todo el negocio. */
    venderSinExistencias = false;
    private venderSinExistenciasAntes = false;
    readonly opcionesSinExistencias: { valor: boolean; titulo: string; desc: string; icono: string }[] = [
        { valor: false, titulo: 'Dejar de vender', desc: 'Si no alcanza la existencia, la caja no cobra ese producto.', icono: 'prohibit' },
        { valor: true, titulo: 'Seguir vendiendo', desc: 'La caja avisa y cobra. La existencia queda en negativo hasta la siguiente compra o conteo.', icono: 'arrow-circle-right' },
    ];

    constructor(private drawer: ConfigDrawerService) {}

    async ngOnInit() {
        this.cargando = true;
        try {
            const cfg = await this.api?.getConfig?.();
            const c = cfg?.data ?? cfg ?? {};
            this.form = {
                business_name: c.business_name ?? c.nombre ?? '',
                rfc: c.rfc ?? '',
                address: c.address ?? '',
                phone: c.phone ?? '',
                ticket_footer: c.ticket_footer ?? '',
                business_profile: CapabilityService.parseBusiness(c.business_profile),
            };
            this.venderSinExistencias = this.venderSinExistenciasAntes = !!c.sell_without_stock;
            const g = await this.api?.negocioGiro?.();
            this.girosPorPerfil = g?.data?.opciones ?? {};
            this.giro = g?.data?.giro ?? '';
        } catch {
            /* sin datos: formulario vacío */
        } finally {
            this.cargando = false;
        }
    }

    async save() {
        if (!this.form.business_name.trim()) {
            await Swal.fire({ icon: 'warning', title: 'Falta el nombre del negocio' });
            return;
        }
        this.guardando = true;
        try {
            const res = await this.api?.updateBusinessConfig?.({
                business_name: this.form.business_name.trim(),
                rfc: this.form.rfc.trim().toUpperCase() || null,
                address: this.form.address.trim() || null,
                phone: this.form.phone.trim() || null,
                ticket_footer: this.form.ticket_footer.trim() || null,
                business_profile: this.form.business_profile,
            });
            if (!res?.success) throw new Error(res?.error || 'No se pudo guardar.');
            /* Un giro de la otra familia no aplica: cambiar a Alimentos con
               «Ferretería» elegido lo deja sin especificar. */
            const valido = this.opcionesGiro.some(o => o.valor === this.giro) ? this.giro : '';
            const rg = await this.api?.negocioGiroGuardar?.({ giro: valido || null });
            if (rg && !rg.success) throw new Error(rg.error || 'No se pudo guardar el giro.');
            if (this.venderSinExistencias !== this.venderSinExistenciasAntes) {
                const rv = await this.api?.venderSinExistencias?.({ enabled: this.venderSinExistencias });
                if (!rv?.success) throw new Error(rv?.error || 'No se pudo guardar qué pasa cuando se acaba un producto.');
                this.venderSinExistenciasAntes = this.venderSinExistencias;
            }
            // El menu y las pantallas leen las capacidades de aqui: refrescar.
            await this.caps.load(true);
            await Swal.fire({ icon: 'success', title: 'Datos guardados', timer: 1200, showConfirmButton: false });
            this.drawer.requestClose();
        } catch (e: any) {
            await Swal.fire({ icon: 'error', title: 'Error', text: e?.message || 'No se pudo guardar.' });
        } finally {
            this.guardando = false;
        }
    }
}
