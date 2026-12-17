-- CreateTable
CREATE TABLE `OrderRelocation` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NULL,
    `originalOrderId` VARCHAR(191) NOT NULL,
    `originalCustomerId` VARCHAR(191) NOT NULL,
    `customerId` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `revokedAt` DATETIME(3) NULL,
    `requestId` VARCHAR(191) NOT NULL,

    UNIQUE INDEX `OrderRelocation_requestId_key`(`requestId`),
    INDEX `OrderRelocation_orderId_revokedAt_createdAt_idx`(`orderId`, `revokedAt`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OrderPaymentAttribution` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NULL,
    `relocationId` VARCHAR(191) NULL,
    `receiptId` VARCHAR(191) NULL,
    `allocationId` VARCHAR(191) NULL,
    `customerId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(18, 2) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `closedAt` DATETIME(3) NULL,

    INDEX `OrderPaymentAttribution_orderId_closedAt_idx`(`orderId`, `closedAt`),
    INDEX `OrderPaymentAttribution_receiptId_closedAt_idx`(`receiptId`, `closedAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OrderRelocationRequest` (
    `id` VARCHAR(191) NOT NULL,
    `orderId` VARCHAR(191) NOT NULL,
    `requesterId` VARCHAR(191) NOT NULL,
    `reviewerId` VARCHAR(191) NULL,
    `revision` VARCHAR(191) NOT NULL,
    `proposal` JSON NOT NULL,
    `preview` JSON NOT NULL,
    `status` VARCHAR(191) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `decidedAt` DATETIME(3) NULL,

    INDEX `OrderRelocationRequest_orderId_status_idx`(`orderId`, `status`),
    INDEX `OrderRelocationRequest_requesterId_status_idx`(`requesterId`, `status`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `OrderRelocation` ADD CONSTRAINT `OrderRelocation_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OrderRelocation` ADD CONSTRAINT `OrderRelocation_customerId_fkey` FOREIGN KEY (`customerId`) REFERENCES `Customer`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OrderPaymentAttribution` ADD CONSTRAINT `OrderPaymentAttribution_orderId_fkey` FOREIGN KEY (`orderId`) REFERENCES `Order`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OrderPaymentAttribution` ADD CONSTRAINT `OrderPaymentAttribution_relocationId_fkey` FOREIGN KEY (`relocationId`) REFERENCES `OrderRelocation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `OrderPaymentAttribution` ADD CONSTRAINT `OrderPaymentAttribution_receiptId_fkey` FOREIGN KEY (`receiptId`) REFERENCES `Receipt`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
