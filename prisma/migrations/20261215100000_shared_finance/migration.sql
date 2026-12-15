ALTER TABLE `PrepaymentPlan` ADD COLUMN `protocolVersion` INTEGER NOT NULL DEFAULT 2;
ALTER TABLE `Order`
  ADD COLUMN `billingKey` VARCHAR(64) NOT NULL DEFAULT '',
  ADD UNIQUE INDEX `Order_invoiceId_orderNo_billingKey_key` (`invoiceId`, `orderNo`, `billingKey`),
  DROP INDEX `Order_invoiceId_orderNo_key`;
