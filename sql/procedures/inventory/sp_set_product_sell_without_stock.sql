/* sp_set_product_sell_without_stock
 * Definicion canonica. Generada desde la base con scripts/db/extraer.mjs.
 * No editar en SSMS: modificar este archivo y crear una migracion.
 */
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO
/* 0099 · VENDER SIN EXISTENCIAS, LA EXCEPCION DE UN PRODUCTO.

   @valor NULL = lo que diga el negocio; 1 = seguir vendiendo; 0 = bloquear.
   Un producto sin inventario (NONE) siempre se vende: se guarda NULL. */
CREATE OR ALTER PROCEDURE dbo.sp_set_product_sell_without_stock
    @product_id INT,
    @valor BIT = NULL
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @modo NVARCHAR(10) = (SELECT inventory_mode FROM dbo.products WHERE id = @product_id);
    IF @modo IS NULL
    BEGIN
        RAISERROR('El producto no existe.', 16, 1);
        RETURN;
    END
    UPDATE dbo.products
       SET sell_without_stock = CASE WHEN @modo = 'NONE' THEN NULL ELSE @valor END
     WHERE id = @product_id;
END
GO
