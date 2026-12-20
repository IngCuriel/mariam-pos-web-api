-- Cajero que registró la venta (lo envía el POS al sincronizar). Nullable: las ventas
-- existentes quedan sin cajero.
ALTER TABLE "Sale" ADD COLUMN IF NOT EXISTS "createdBy" TEXT;
