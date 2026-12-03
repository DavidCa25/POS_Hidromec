/* 0099 · Vender sin existencias
 *
 * Hasta aqui una venta que pedia mas de lo que habia se rechazaba con «No hay
 * stock suficiente». Un negocio que recibe mercancia sin capturarla al
 * momento, o que vende lo que esta en el mostrador aunque el sistema diga 0,
 * necesita poder seguir cobrando: el stock queda en negativo y se corrige con
 * la compra o el conteo.
 *
 *   business_config.sell_without_stock  lo que aplica a todo el negocio.
 *                                       0 = bloquear (como siempre).
 *   products.sell_without_stock         la excepcion del producto.
 *                                       NULL = lo que diga el negocio,
 *                                       1 = seguir vendiendo, 0 = bloquear.
 *
 * Decide el producto VENDIDO, no el ingrediente: en una receta se pregunta
 * por el Latte, no por la leche. Solo aplica a DIRECT y RECIPE; NONE nunca
 * tuvo existencias que revisar.
 */
IF COL_LENGTH('dbo.business_config', 'sell_without_stock') IS NULL
ALTER TABLE dbo.business_config ADD sell_without_stock BIT NOT NULL
    CONSTRAINT DF_business_config_sell_without_stock DEFAULT ((0));

IF COL_LENGTH('dbo.products', 'sell_without_stock') IS NULL
ALTER TABLE dbo.products ADD sell_without_stock BIT NULL;
