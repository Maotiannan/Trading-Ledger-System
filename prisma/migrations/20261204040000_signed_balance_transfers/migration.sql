-- Historical transfers retain their original order amount adjustments.
ALTER TABLE `Receipt`
    MODIFY `status` ENUM('SIGNING_PENDING', 'SR_Received', 'Waiting_SWIFT', 'Bank_Transfer', 'RECEIVED', 'TRANSFERRED') NOT NULL DEFAULT 'SR_Received';
ALTER TABLE `ReceiptHistory`
    MODIFY `status` ENUM('SIGNING_PENDING', 'SR_Received', 'Waiting_SWIFT', 'Bank_Transfer', 'RECEIVED', 'TRANSFERRED') NOT NULL;

ALTER TABLE `BalanceTransfer`
    ADD COLUMN `sourceReceiptId` VARCHAR(191) NULL,
    ADD COLUMN `sourceDetailId` VARCHAR(191) NULL,
    ADD COLUMN `sourceStatus` ENUM('SIGNING_PENDING', 'SR_Received', 'Waiting_SWIFT', 'Bank_Transfer', 'RECEIVED', 'TRANSFERRED') NULL,
    ADD COLUMN `state` ENUM('LEGACY', 'PENDING_SIGNATURE', 'COMPLETED', 'ARCHIVED', 'CANCELLED', 'VOIDED') NOT NULL DEFAULT 'LEGACY',
    ADD COLUMN `completedAt` DATETIME(3) NULL,
    ADD COLUMN `voidedAt` DATETIME(3) NULL,
    ADD INDEX `BalanceTransfer_sourceReceiptId_state_idx` (`sourceReceiptId`, `state`),
    ADD INDEX `BalanceTransfer_sourceDetailId_state_idx` (`sourceDetailId`, `state`),
    ADD INDEX `BalanceTransfer_fromOrderId_state_idx` (`fromOrderId`, `state`),
    ADD CONSTRAINT `BalanceTransfer_sourceReceiptId_fkey` FOREIGN KEY (`sourceReceiptId`) REFERENCES `Receipt`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
