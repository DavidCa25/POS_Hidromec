/* sp_set_sell_without_stock
 * Definicion canonica. Generada desde la base con scripts/db/extraer.mjs.
 * No editar en SSMS: modificar este archivo y crear una migracion.
 */
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO
/* 0099 · VENDER SIN EXISTENCIAS, PARA TODO EL NEGOCIO.

   0 = una venta que pide mas de lo que hay se rechaza (como siempre).
   1 = se cobra y el stock queda en negativo; la caja avisa.
   Cada producto puede decir otra cosa (sp_set_product_sell_without_stock). */
CREATE OR ALTER PROCEDURE dbo.sp_set_sell_without_stock
    @enabled BIT
AS
BEGIN
    SET NOCOUNT ON;
    IF @enabled IS NULL
    BEGIN
        RAISERROR('Di si se vende sin existencias (1) o no (0).', 16, 1);
        RETURN;
    END
    IF NOT EXISTS (SELECT 1 FROM dbo.business_config)
    BEGIN
        RAISERROR('Primero captura los datos del negocio.', 16, 1);
        RETURN;
    END
    UPDATE dbo.business_config
       SET sell_without_stock = @enabled, updated_at = GETDATE()
     WHERE id = (SELECT TOP 1 id FROM dbo.business_config ORDER BY id);
    SELECT sell_without_stock FROM dbo.business_config WHERE id = (SELECT TOP 1 id FROM dbo.business_config ORDER BY id);
END
GO
