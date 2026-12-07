ALTER TABLE "payment_orders"
  ADD COLUMN "checkoutExpiresAt" TIMESTAMP(3),
  ADD COLUMN "nextChannelActionAt" TIMESTAMP(3),
  ADD COLUMN "replacementOrderId" TEXT REFERENCES "payment_orders"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Queue existing open channel orders for verification without changing their financial status.
UPDATE "payment_orders" SET "nextChannelActionAt" = CURRENT_TIMESTAMP WHERE "status" = 'PAYING';
CREATE INDEX "payment_orders_status_nextChannelActionAt_idx" ON "payment_orders"("status", "nextChannelActionAt");
