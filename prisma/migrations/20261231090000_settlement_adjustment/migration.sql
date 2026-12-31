-- CreateTable
CREATE TABLE `SettlementAdjustment` (
    `id` VARCHAR(191) NOT NULL,
    `activeKey` VARCHAR(64) NULL,
    `basisHash` VARCHAR(64) NOT NULL,
    `kind` VARCHAR(16) NOT NULL,
    `subjectId` VARCHAR(191) NOT NULL,
    `customerId` VARCHAR(191) NOT NULL,
    `ownerId` VARCHAR(191) NOT NULL,
    `branchId` VARCHAR(191) NULL,
    `orderId` VARCHAR(191) NULL,
    `creditId` VARCHAR(191) NULL,
    `receiptId` VARCHAR(191) NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `minimum` DECIMAL(5, 2) NOT NULL,
    `maximum` DECIMAL(5, 2) NOT NULL,
    `basis` JSON NOT NULL,
    `cause` VARCHAR(32) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `reversedAt` DATETIME(3) NULL,

    UNIQUE INDEX `SettlementAdjustment_activeKey_key`(`activeKey`),
    INDEX `SettlementAdjustment_orderId_reversedAt_idx`(`orderId`, `reversedAt`),
    INDEX `SettlementAdjustment_creditId_reversedAt_idx`(`creditId`, `reversedAt`),
    INDEX `SettlementAdjustment_customerId_createdAt_idx`(`customerId`, `createdAt`),
    INDEX `SettlementAdjustment_receiptId_idx`(`receiptId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `SettlementAdjustment` ADD CONSTRAINT `SettlementAdjustment_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `SettlementAdjustment` ADD CONSTRAINT `SettlementAdjustment_creditId_fkey` FOREIGN KEY (`creditId`) REFERENCES `PrepaymentCredit`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
