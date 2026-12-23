ALTER TABLE `User`
  ADD COLUMN `collaborationExplicit` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `collaborationFactory` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `collaborationLegacyId` VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  ADD COLUMN `collaborationLogin` VARCHAR(191) NULL,
  ADD UNIQUE INDEX `User_collaborationLegacyId_key` (`collaborationLegacyId`),
  ADD UNIQUE INDEX `User_collaborationLogin_key` (`collaborationLogin`),
  ADD CONSTRAINT `User_factory_site_check` CHECK (
    NOT `collaborationFactory` OR
    (`collaborationExplicit` AND NOT `ledgerAccess` AND NOT `contAccess` AND `role` = 'USER' AND `level` = 4)
  );
