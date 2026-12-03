/**
 * Catalogo de objetos SQL de Wybix: dominio, criticidad y clasificacion.
 *
 * Es la unica fuente de la organizacion en carpetas. Si un objeto no aparece
 * aqui, el extractor lo deja en `sin-clasificar/` y lo reporta, para que nunca
 * se cuele nada en el arbol canonico sin decision explicita.
 */

/** Objetos sin los que Wybix no puede operar. Su ausencia detiene el arranque. */
export const CRITICOS = [
  // Escritura del nucleo transaccional.
  'sp_register_sale',
  'sp_register_purchase',
  'sp_refund_sale',
  'sp_register_customer_payment',
  'sp_register_supplier_payment',
  'sp_register_cash_out',
  'sp_open_shift',
  'sp_close_shift',
  // Sin esto no se puede ni entrar.
  'sp_login_user',
  // La pantalla de venta no funciona sin ellos.
  'sp_get_active_products',
  'sp_get_open_shift',
  'sp_get_actual_folio',
  // Multicaja: `sp_register_sale` resuelve el register contra esta tabla.
  'sp_get_registers',
  // Sin el arriendo, `sp_register_sale` y `sp_open_shift` no compilan: lo
  // invocan para comprobar que esta caja es de este equipo.
  'sp_register_lease_touch',
  // Sin el, ninguna venta con receta puede resolverse: `sp_register_sale`
  // lo invoca para construir los requerimientos de CADA venta.
  'sp_resolver_receta_efectiva',
];

/** Tipos de tabla que reciben los procedures transaccionales. */
export const TIPOS_CRITICOS = ['SaleDetailType', 'SaleDetailType2', 'SaleModifierType', 'PurchaseDetailType', 'PurchaseDetailType2'];

/**
 * Clasificacion de lo que NO invoca el codigo actual.
 *
 *   legacy    -> resto confirmado de una etapa anterior. Se versiona en
 *                cuarentena para no perderlo, pero NO entra en el baseline ni
 *                en las migraciones.
 *   incierto  -> existe y esta completo, pero ningun punto del codigo lo
 *                invoca. No se borra ni se despliega: queda versionado en su
 *                propia carpeta hasta que haya decision.
 *
 * Lo que NO aparece aqui y tampoco invoca el codigo se trata como procedure
 * del producto todavia sin conectar (users, facturacion, informes): se
 * versiona con normalidad, porque perderlo seria perder trabajo hecho.
 */
export const NO_INVOCADOS = {
  sp_mig_test: 'legacy',
  sp_WA_AddHistorial: 'incierto',
  sp_WA_DeletePlantilla: 'incierto',
  sp_WA_GetConfiguracion: 'incierto',
  sp_WA_GetHistorial: 'incierto',
  sp_WA_GetPlantillas: 'incierto',
  sp_WA_UpdateConfiguracion: 'incierto',
  sp_WA_UpsertPlantilla: 'incierto',
};

/** nombre -> carpeta de dominio. */
const DOMINIO = new Map();
const asignar = (carpeta, nombres) => nombres.forEach(n => DOMINIO.set(n, carpeta));

asignar('commercial',['sp_commercial_policy_save']);

asignar('sales', [
  'sp_register_sale', 'sp_refund_sale', 'sp_refund_candidates', 'sp_exchange_sale', 'sp_refund_ticket', 'sp_update_sale', 'sp_get_sale_by_folio',
  'sp_get_sale_ticket', 'sp_get_sales_filtered', 'sp_get_actual_folio',
  'sp_get_total_sales_today', 'sp_get_total_sales_month', 'sp_get_total_orders',
  'sp_get_top_selling_product', 'sp_get_daily_sales_current_month',
  'sp_get_daily_sales_last_7_days', 'sp_sales_by_payment', 'sp_import_sales',
  // 0048: resumen de lo vendido en Venta Esencial (para el aviso al renovar).
  'sp_venta_esencial_resumen',
]);

asignar('purchases', [
  'sp_register_purchase', 'sp_get_purchases', 'sp_get_next_purchase_folio',
  // 0092: lo que se le compro a cada proveedor, para llenar la compra.
  'sp_compra_memoria',
]);

asignar('inventory', [
  'sp_add_product', 'sp_update_product', 'sp_delete_product', 'sp_reactivate_product',
  // 0099: la excepcion de un producto a «vender sin existencias».
  'sp_set_product_sell_without_stock',
  'sp_get_active_products', 'sp_get_product_by_id', 'sp_add_brand', 'sp_add_categories',
  'sp_get_brands', 'sp_get_categories', 'sp_dead_products', 'sp_reorder_suggestions',
  // 0090: el pedido sugerido, por proveedor.
  'sp_purchase_order_suggestions',
  // 0092: costos que subieron y precios que ya no cubren el costo.
  'sp_alertas_costos',
  // 0095: carne por rendimiento (taquería): tacos por kilo y conteo al cierre.
  'sp_rendimiento_mapear', 'sp_rendimiento_config', 'sp_rendimiento_guardar', 'sp_rendimiento_cierre',
  'sp_rendimiento_dia', 'sp_rendimiento_contar', 'sp_rendimiento_ajustar', 'sp_rendimiento_mes',
  'sp_import_products', 'sp_Consultar_Detalle_Productos', 'sp_Consultar_Detalles_Producto',
  // Aplicar un conteo fisico al inventario.
  'sp_inventory_count_apply',
  // Quien bloquea la baja de un producto (recetas vivas, modificadores
  // activos). Devuelve los nombres como DATOS y no dentro del mensaje de
  // error, porque el controlador degrada el texto de los errores a un byte
  // por caracter y los acentos se pierden.
  'sp_get_product_dependencies',
  // 0052: transferencias con eventos (ferias). La sucursal manda y recibe
  // el sobrante; el evento lleva su propio inventario en la tablet.
  'sp_transfer_send', 'sp_transfer_receive_return', 'sp_transfer_confirm_out', 'sp_transfer_list',
  // 0055: traspasos entre sucursales de la misma empresa (MultiSucursal).
  'sp_branch_transfer_send', 'sp_branch_transfer_receive', 'sp_branch_transfer_settle',
  // 0060: produccion por tandas (formula de producto DIRECT, tablero, tandas).
  'sp_production_formula_get', 'sp_production_formula_save', 'sp_production_formula_delete',
  'sp_production_board', 'sp_production_plan', 'sp_production_start', 'sp_production_finish', 'sp_production_cancel',
  'sp_production_waste',
  // 0090: lo que conviene producir hoy (por dia de la semana).
  'sp_production_suggestions',
]);

asignar('cash', [
  'sp_cash_closure_ticket',
  'sp_open_shift', 'sp_close_shift', 'sp_get_open_shift', 'sp_register_cash_out',
  // 0076: entrada de efectivo (cambio del banco, dinero del dueño), espejo de cash_out.
  'sp_register_cash_in',
  'sp_cash_summary', 'sp_get_cash_closures', 'sp_get_cash_movements',
  // 0049: la unica respuesta a "de que caja es este dinero".
  'sp_resolve_cash_register',
  // 0061: el corte por correo (estado del envío y lo que lleva el correo).
  'sp_cash_closure_email_job', 'sp_cash_closure_email_list', 'sp_cash_closure_email_data',
]);

// 0049: egresos (renta, luz, un Uber...) y pagos al personal. No es
// contabilidad ni nomina: es lo que sale del negocio y no es una compra.
asignar('expenses', [
  'sp_expense_category_list', 'sp_expense_category_save', 'sp_expense_category_move',
  'sp_register_expense', 'sp_void_expense', 'sp_get_expenses', 'sp_expense_staff_list',
]);

// 0069: liquidaciones de plataforma (Uber Eats, Didi Food, Rappi): canal ->
// plataforma, conciliacion contra la caja, reparto y egreso de comision.
asignar('platforms', [
  'sp_platform_channels_get', 'sp_platform_channel_set',
  'sp_platform_settlement_candidates', 'sp_platform_settlement_match',
  'sp_platform_settlement_save', 'sp_platform_settlement_get', 'sp_platform_settlement_link',
  'sp_platform_settlement_confirm', 'sp_platform_settlement_void', 'sp_platform_settlement_deposit',
  'sp_platform_settlement_list',
]);

// 0071: Asistencia (entradas, descansos y salidas; horas trabajadas y extra).
// Una aplicacion: solo para el negocio que la activa.
asignar('asistencia', [
  'sp_asistencia_reglas_get', 'sp_asistencia_reglas_guardar',
  'sp_asistencia_horario_get', 'sp_asistencia_horario_guardar',
  'sp_asistencia_estado', 'sp_asistencia_marcar',
  'sp_asistencia_resumen', 'sp_asistencia_jornadas', 'sp_asistencia_corregir',
]);

// 0073: Venta suelta (el cigarro de la cajetilla). Una aplicacion: solo para
// el negocio que la activa. El descuento vive en sp_register_sale (paso 3c).
asignar('venta_suelta', ['sp_venta_suelta_get', 'sp_venta_suelta_guardar',
  // 0091: todos los ligues, para marcar pieza y paquete en el buscador de la caja.
  'sp_venta_suelta_lista']);
// 0083: impuestos además del IVA (IEPS, locales): catálogo, por producto y la foto de la venta.
asignar('impuestos', ['sp_venta_impuestos', 'sp_impuestos_listar', 'sp_impuesto_guardar',
  'sp_producto_impuestos_get', 'sp_producto_impuestos_guardar']);

// 0079: Socios (de quien es cada producto, reparto de cada venta, gastos,
// anticipos, liquidacion) y Propinas (cobro y reparto al personal). Dos
// aplicaciones: solo para el negocio que las activa. docs/socios.md.
asignar('socios', [
  'sp_socios_llenar_duenos', 'sp_socios_asignar', 'sp_socios_calcular',
  'sp_socios_config_get', 'sp_socios_config_guardar', 'sp_socios_producto_dueno',
  'sp_socios_gasto_guardar', 'sp_socios_compra_guardar',
  'sp_socios_movimiento', 'sp_socios_movimientos', 'sp_socios_ejemplo',
  'sp_socios_resumen', 'sp_socios_liquidar', 'sp_socios_liquidacion', 'sp_socios_por_corte',
]);
asignar('propinas', [
  'sp_propinas_config_get', 'sp_propinas_config_guardar', 'sp_propina_registrar',
  'sp_propinas_repartir', 'sp_propinas_historial',
]);
// 0080: MultiEmpresa, varias empresas del mismo dueño. docs/multiempresa.md.
asignar('empresas', [
  'sp_empresas_grupo', 'sp_empresas_grupo_fijar', 'sp_empresas_locales',
  'sp_empresas_resumen', 'sp_empresas_comando_aplicar',
]);

// 0051: hechos hacia la nube. El capturador convierte cambios confirmados
// (por rowversion) en eventos del outbox; el envio y su estado salen de ahi.
asignar('sync', [
  'sp_sync_capture', 'sp_sync_outbox_next', 'sp_sync_outbox_ack',
  // 0052: lo que la sucursal publica para las tablets de sus eventos.
  'sp_catalog_publication', 'sp_staff_publication',
  // 0055: MultiSucursal. La matriz exporta su catalogo corporativo y cada
  // sucursal lo aplica en su base.
  'sp_corporate_catalog_export', 'sp_corporate_catalog_apply',
]);

asignar('customers', [
  'sp_create_customer', 'sp_update_customer', 'sp_get_customer', 'sp_get_customers',
  'sp_get_customer_open_credit_sales', 'sp_get_customers_credit_summary',
  'sp_get_customers_with_credit_available', 'sp_get_customers_open_credit_not_overdue',
  'sp_register_customer_payment', 'sp_top_customers', 'sp_customers_kpis', 'sp_customer_price_list_set',
]);

asignar('suppliers', [
  'sp_add_supplier', 'sp_get_suppliers', 'sp_supplier_save', 'sp_get_suppliers_account',
  'sp_get_supplier_account_detail', 'sp_get_supplier_payments', 'sp_register_supplier_payment',
  'sp_get_product_suppliers', 'sp_get_product_default_supplier',
  'sp_set_product_default_supplier', 'sp_upsert_product_supplier', 'sp_remove_product_supplier',
  // 0049: la unica logica que escribe un pago a proveedor y su salida del cajon.
  'sp_supplier_payment_apply',
]);

asignar('billing', [
  'sp_save_invoice', 'sp_cancel_invoice', 'sp_get_invoices', 'sp_get_invoices_counts',
  'sp_get_invoice_by_id', 'sp_get_invoice_files_data', 'sp_get_fiscal_config',
  'sp_save_fiscal_config', 'sp_set_fiscal_issuer_ref', 'sp_upsert_fiscal_receiver',
  'sp_create_invoice_request', 'sp_get_invoice_requests', 'sp_get_invoice_request_detail',
  'sp_update_invoice_request_status',
]);

asignar('cloud', [
  'sp_cloud_daily_summary', 'sp_cloud_shifts_today', 'sp_cloud_top_products',
  'sp_cloud_sales_trend', 'sp_cloud_shift_detail', 'sp_cloud_daily_profit',
]);

asignar('security', [
  'sp_login_user', 'sp_authorize_supervisor', 'sp_log_security_event',
  'sp_security_by_cashier', 'sp_cashier_risk', 'sp_get_user_by_id',
  'sp_add_user', 'sp_update_user', 'sp_delete_user', 'sp_reactivate_user',
  // Fase Core 0: sesion con permisos reales.
  'sp_get_security_state', 'sp_bump_security_revision',
]);


// El dominio Servicios: el negocio que cobra por trabajo y no solo por
// producto. Un servicio es un producto con ficha propia, no un catalogo
// aparte, asi que aqui solo esta lo que ese catalogo aparte habria tenido.
asignar('servicios', [
  // Bitacora de una orden de servicio.
  'sp_service_order_add_event',
  'sp_appointment_get', 'sp_appointment_list', 'sp_appointment_reschedule',
  'sp_appointment_save', 'sp_appointment_set_status', 'sp_appointment_to_order',
  'sp_commissions_report', 'sp_customer_asset_save', 'sp_customer_asset_set_active',
  'sp_get_customer_assets', 'sp_get_professionals', 'sp_get_professional_schedule',
  'sp_get_services', 'sp_professional_availability', 'sp_professional_save',
  'sp_professional_set_active', 'sp_professional_time_off_delete', 'sp_professional_time_off_save',
  'sp_service_order_add_line', 'sp_service_order_authorize', 'sp_service_order_cancel',
  'sp_service_order_charge_preview', 'sp_service_order_create', 'sp_service_order_get',
  'sp_service_order_link_sale', 'sp_service_order_list', 'sp_service_order_set_status',
  'sp_service_order_update', 'sp_service_order_update_line', 'sp_service_save',
  'sp_service_set_active', 'sp_set_professional_schedule', 'sp_set_service_professionals',
  // El giro del modulo: que clase de negocio de servicios es este.
  'sp_get_services_config', 'sp_set_services_preset',
]);

// 0087 · El giro Salud: farmacia (lotes, receta, libro de control),
// expediente clinico y dental. docs/giro-salud.md.
asignar('salud', [
  'sp_salud_config_get', 'sp_salud_config_set',
  // Farmacia.
  'sp_salud_producto_save', 'sp_salud_productos_list', 'sp_salud_lote_entrada',
  'sp_salud_lote_ajustar', 'sp_salud_lotes_list', 'sp_salud_venta_requisitos',
  'sp_salud_venta_aplicar', 'sp_salud_libro_control', 'sp_salud_temperatura_save',
  'sp_salud_temperaturas_list', 'sp_salud_farmacia_resumen',
  // Expediente.
  'sp_salud_pacientes_buscar', 'sp_salud_paciente_save', 'sp_salud_expediente_get',
  'sp_salud_documento_guardar', 'sp_salud_documento_firmar', 'sp_salud_documento_adenda',
  'sp_salud_documento_descartar', 'sp_salud_cie10_buscar', 'sp_salud_bitacora_list',
  'sp_salud_profesional_get', 'sp_salud_profesional_save',
  // Laboratorio e imagen.
  'sp_salud_estudio_ficha_save', 'sp_salud_estudios_catalogo', 'sp_salud_estudio_orden_crear',
  'sp_salud_estudio_orden_vincular', 'sp_salud_estudio_estado', 'sp_salud_estudio_capturar',
  'sp_salud_estudio_validar', 'sp_salud_estudio_entregar', 'sp_salud_estudio_ordenes',
  // Dental.
  'sp_salud_odontograma_get', 'sp_salud_odontograma_marcar', 'sp_salud_plan_guardar',
  'sp_salud_planes_get', 'sp_salud_plan_estado', 'sp_salud_plan_item_hecho',
]);

// Infraestructura del Core que no pertenece a un dominio de negocio: el
// registro de que modulos tiene encendidos la empresa.
asignar('core', ['sp_get_business_modules', 'sp_set_business_module']);

asignar('reports', ['sp_get_profit_overview', 'sp_get_weekly_profit',
  // 0041: actividad del negocio por hora.
  'sp_report_actividad_horaria', 'sp_day_close_report',
  // 0062: estado de resultados (ventas - costo congelado - mermas - egresos).
  'sp_income_statement']);

asignar('setup', [
  'sp_setup_inicial', 'sp_setup_status', 'sp_add_register', 'sp_set_register_active',
  'sp_get_registers', 'sp_get_business_config', 'sp_update_business_config',
  // 0099: vender sin existencias, para todo el negocio.
  'sp_set_sell_without_stock',
  // Arriendo de caja (una caja, un equipo). Viven aqui, junto al resto del
  // catalogo de cajas, y no en un dominio propio: son la misma familia.
  'sp_register_lease_touch', 'sp_register_claim', 'sp_register_release',
  'sp_get_register_assignments',
]);

asignar('whatsapp', [
  'sp_WA_AddHistorial', 'sp_WA_DeletePlantilla', 'sp_WA_GetConfiguracion',
  'sp_WA_GetHistorial', 'sp_WA_GetPlantillas', 'sp_WA_UpdateConfiguracion',
  'sp_WA_UpsertPlantilla',
  // 0068: aviso «pedido listo» al cliente (lo manda la nube).
  'sp_whatsapp_pedido_candidatos', 'sp_whatsapp_pedido_job',
]);

asignar('hospitality', [
  // 0097: la bolsa del mesero (cobra desde su tablet y entrega en caja).
  'sp_mesero_cobro_registrar', 'sp_mesero_cuenta', 'sp_mesero_entregar', 'sp_meseros_resumen',
  'sp_get_uoms', 'sp_get_ingredients',
  'sp_get_recipe', 'sp_save_recipe', 'sp_delete_recipe',
  'sp_get_modifier_groups', 'sp_save_modifier_group', 'sp_delete_modifier_group',
  'sp_set_product_modifier_groups',
  'sp_get_product_presentations', 'sp_save_product_presentation', 'sp_delete_product_presentation',
  'sp_set_product_image', 'sp_get_product_thumbs',
  'sp_get_menu_catalog',
  // El motor de receta efectiva y la disponibilidad consciente de la
  // seleccion. `sp_resolver_receta_efectiva` es CRITICO: sin el,
  // `sp_register_sale` no puede resolver ninguna receta.
  'sp_resolver_receta_efectiva', 'sp_check_availability',
  // 0040-0047: mesas, cuentas, comandas, estaciones de preparacion y KDS.
  'sp_salon_get', 'sp_salon_area_save', 'sp_salon_mesa_save',
  'sp_hosp_cuenta_abrir', 'sp_hosp_cuenta_get', 'sp_hosp_cuenta_estado', 'sp_hosp_cuenta_cliente',
  'sp_hosp_cuenta_cobrar', 'sp_hosp_cuenta_liberar', 'sp_hosp_orden_enviar',
  'sp_hosp_productos_con_preparacion',
  'sp_comanda_estado', 'sp_comanda_cancelar', 'sp_kds_get',
  'sp_prep_stations_get', 'sp_prep_station_save', 'sp_product_prep_get', 'sp_product_prep_set',
  // 0067: menu en linea. El pedido del celular espera aqui hasta que la caja lo acepta.
  'sp_menu_en_linea_config', 'sp_pedido_en_linea_recibir', 'sp_pedidos_en_linea_listar', 'sp_pedido_en_linea_publicado',
  'sp_pedido_en_linea_aceptar', 'sp_pedido_en_linea_rechazar', 'sp_pedido_en_linea_revertir',
  // 0070: la plantilla del menu en linea (fotos grandes, promos, datos por producto).
  'sp_menu_en_linea_diseno', 'sp_menu_en_linea_producto_guardar', 'sp_menu_en_linea_imagen_guardar',
  'sp_menu_en_linea_imagen_borrar', 'sp_menu_en_linea_imagen_get',
]);

// 0034-0038: QuickStart, la carga guiada del catalogo (lotes, mapeos, filas,
// ejecucion por partes y deshacer).
asignar('quickstart', [
  'sp_import_batch_create', 'sp_import_batch_discard', 'sp_import_batch_drop_if_empty',
  'sp_import_batch_list', 'sp_import_batch_set_mapping', 'sp_import_batch_summary',
  'sp_import_batch_touch', 'sp_import_execute_chunk', 'sp_import_mapping_find',
  'sp_import_mapping_save', 'sp_import_resolve_group', 'sp_import_resolve_row',
  'sp_import_rows_add', 'sp_import_rows_clear', 'sp_import_rows_get',
  'sp_import_undo', 'sp_import_undo_check',
]);

asignar('loyalty', [
  // Fidelizacion: campanas, recompensas, cupones, dinamicas y rifas.
  // NO son criticos: un negocio sin la capability activada opera sin ellos, y
  // `sp_loyalty_evaluate_sale` se llama fuera de la transaccion de la venta.
  'sp_loyalty_catalog', 'sp_loyalty_save_campaign', 'sp_loyalty_save_definition',
  'sp_loyalty_evaluate_sale',
  'sp_dynamic_pending', 'sp_dynamic_play',
  'sp_raffle_save', 'sp_raffle_detail', 'sp_raffle_draw', 'sp_raffle_winner_status',
  'sp_raffle_close',
  // Cupones: emitir a mano, validar antes de cobrar, consumir despues.
  'sp_coupon_issue', 'sp_coupon_validate', 'sp_coupon_redeem',
  // Lo repartido de verdad, para poder auditarlo sin abrir SSMS.
  'sp_loyalty_instances',
  // 0063: Club (membresías). El canje y el pago corren DENTRO de sp_register_sale.
  'sp_membership_status', 'sp_membership_apply_sale', 'sp_membership_on_refund', 'sp_membership_plan_save',
  'sp_membership_admin', 'sp_membership_manage', 'sp_membership_apply_remote',
  // 0064: puntos y sellos. El canje corre DENTRO de sp_register_sale; ganar,
  // en sp_loyalty_evaluate_sale; revertir, en sp_refund_sale.
  'sp_loyalty_customer_status', 'sp_loyalty_points_earn', 'sp_loyalty_points_apply_sale',
  'sp_loyalty_points_on_refund', 'sp_loyalty_points_config_save', 'sp_loyalty_stamp_card_save',
  'sp_loyalty_points_manage', 'sp_loyalty_points_admin', 'sp_loyalty_points_ledger', 'sp_loyalty_points_apply_remote',
  // 0066: la tarjeta del Club en Wallet (pases que esta caja reconoce sin internet).
  'sp_club_wallet_apply', 'sp_club_wallet_resolve', 'sp_club_wallet_customer',
  // Ruleta: sectores y su sorteo, decidido en el servidor.
  'sp_dynamic_segments', 'sp_dynamic_save_segment',
]);

asignar('_cuarentena', ['sp_mig_test']);

export function dominioDe(nombre) {
  return DOMINIO.get(nombre) || 'sin-clasificar';
}

export function esCritico(nombre) {
  return CRITICOS.includes(nombre);
}

/* ------------------------------------------------------------------------ *
 * Clasificacion para WYBIX DATABASE BASELINE V1
 *
 * Decide QUE se despliega en una instalacion nueva. Es distinta de
 * `NO_INVOCADOS`, que solo dice si el codigo actual llama al objeto:
 *
 *   current   Forma parte del producto. Se despliega en el baseline.
 *   incierto  Existe, compila y HOY viaja dentro de template.bak, pero ningun
 *             punto del codigo lo invoca. Se sigue desplegando para no alterar
 *             lo que las instalaciones ya reciben; queda marcado para decidir.
 *   futuro    Escrito pero nunca desplegado, y hoy NO compila contra el
 *             esquema real. Se versiona, no se despliega.
 *   legacy    Resto de una etapa anterior. Se conserva en cuarentena y queda
 *             fuera del baseline productivo.
 * ------------------------------------------------------------------------ */

/** Escrito pero nunca desplegado. No compila contra el esquema actual. */
export const FUTUROS = {
  sp_import_sales: 'Importador de ventas. Nunca aplicado; su primer parametro no existe en el esquema.',
  // sp_cloud_daily_profit salio de aqui: la 0062 lo corrigio (ya no usa
  // products.last_cost) y lo despliega; el baseline tambien debe traerlo.
};

export function clasificacionDe(nombre) {
  if (FUTUROS[nombre]) return 'futuro';
  const n = NO_INVOCADOS[nombre];
  if (n === 'legacy') return 'legacy';
  if (n === 'incierto') return 'incierto';
  return 'current';
}

/** ¿Entra este objeto en una instalacion nueva? */
export function esDesplegable(nombre) {
  const c = clasificacionDe(nombre);
  return c === 'current' || c === 'incierto';
}

/**
 * Reparte los objetos de un manifiesto por clase de despliegue.
 *
 * Esta es la UNICA definicion de "que entra en una instalacion". Antes cada
 * script decidia por su cuenta y no coincidian: `db:test-rebuild` desplegaba
 * los 108 del manifiesto sin mirar la clasificacion, asi que metia
 * `sp_mig_test` —legacy— en la base y reportaba 106 donde el baseline
 * reportaba 105. Cualquier herramienta que necesite el conjunto desplegable
 * debe llamar aqui, no filtrar por su cuenta.
 *
 * `desplegables` conserva el orden del manifiesto a proposito: no se
 * reconstruye concatenando grupos.
 */
export function repartirPorClase(objetos) {
  const grupos = { current: [], incierto: [], futuro: [], legacy: [] };
  for (const o of objetos) grupos[clasificacionDe(o.nombre)].push(o);
  return {
    ...grupos,
    desplegables: objetos.filter(o => esDesplegable(o.nombre)),
    noDesplegables: objetos.filter(o => !esDesplegable(o.nombre)),
  };
}

/** Resumen de una linea por clase, para que los informes digan lo mismo. */
export function lineasDeClase(r) {
  return [
    `   CURRENT   ${String(r.current.length).padStart(3)}  desplegados`,
    `   UNCERTAIN ${String(r.incierto.length).padStart(3)}  desplegados (hoy ya viajan dentro del template)`,
    `   FUTURE    ${String(r.futuro.length).padStart(3)}  NO desplegados: ${r.futuro.map(o => o.nombre).join(', ') || '-'}`,
    `   LEGACY    ${String(r.legacy.length).padStart(3)}  NO desplegados: ${r.legacy.map(o => o.nombre).join(', ') || '-'}`,
  ].join('\n');
}
