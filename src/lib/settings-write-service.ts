import { UserRole } from '@prisma/client';
import { db } from '@/lib/db';
import { testOcrConnectivity } from '@/lib/ocr';
import { recordAuditEvent } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { createApiError } from '@/lib/api-error';
import { runFinancialTransaction as runInTransaction } from '@/lib/transaction';
import { MU_CONTRACT_PROVIDER } from '@/lib/integrations/mu-contract-constants';
import type { CurrentUser } from '@/lib/request-auth';
import {
  booleanSystemSettingKeys,
  customerAnalyticsSystemSettingKeys,
  editableSystemSettingKeys,
  getSystemSettingsWithDefaults,
  integerSystemSettingKeys,
  invalidateSystemSettingsCache,
  numericSystemSettingMaximums,
  numericSystemSettingMinimums,
  secretSystemSettingKeys,
} from '@/lib/system-settings';
import { parseCustomerAnalyticsSettings } from '@/lib/customer-analytics-settings';
import {
  updateUserImageCompressionPreference,
  type UserImageCompressionPreference,
  updateUserPreferences,
  type UserPreferenceSettings,
} from '@/lib/user-preference-service';

function assertAdmin(currentUser: CurrentUser, message: string): void {
  if (currentUser.role !== UserRole.ADMIN) {
    throw createApiError({
      code: 'FORBIDDEN',
      status: 403,
      message,
      detail: { role: currentUser.role },
    });
  }
}

function validateBooleanSetting(key: string, value: string): void {
  if (value !== 'true' && value !== 'false') {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: `${key} 必须为 true 或 false`,
      detail: { key, value },
    });
  }
}

function validateNumericSetting(
  key: string,
  value: string,
  min: number,
  max?: number,
  integerOnly = false,
): void {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: max === undefined
        ? `${key} 必须为不小于 ${min} 的数字`
        : `${key} 必须为 ${min} 至 ${max} 之间的数字`,
      detail: { key, value, min, ...(max === undefined ? {} : { max }) },
    });
  }
  if (integerOnly && !Number.isInteger(parsed)) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: `${key} 必须为整数`,
      detail: { key, value },
    });
  }
}

async function validateSettingUpdates(
  settings: Record<string, unknown>,
  currentSettings: Record<string, string>
): Promise<Array<{ key: string; value: string }>> {
  if (['SWIFT_WARNING_TOLERANCE', 'SWIFT_REJECT_TOLERANCE'].some(key => Object.hasOwn(settings, key))) {
    throw createApiError({ code: 'BAD_REQUEST', status: 400, message: '旧 SWIFT 容差已停用，请刷新后使用每张手续费上限' });
  }
  const updates = editableSystemSettingKeys
    .filter((key) => Object.prototype.hasOwnProperty.call(settings, key))
    .map((key) => ({
      key,
      value: String(settings[key] ?? ''),
    }));

  const analyticsUpdates = updates.filter((item) => (
    (customerAnalyticsSystemSettingKeys as readonly string[]).includes(item.key)
  ));
  if (analyticsUpdates.length > 0 && analyticsUpdates.length !== customerAnalyticsSystemSettingKeys.length) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: '客户分析配置必须整组保存，请同时提交全部七项规则',
      detail: {
        requiredKeys: customerAnalyticsSystemSettingKeys,
        submittedKeys: analyticsUpdates.map((item) => item.key),
      },
    });
  }

  const changedUpdates = updates.filter((item) => (
    currentSettings[item.key] !== item.value
  ));

  for (const item of changedUpdates) {
    if ((booleanSystemSettingKeys as readonly string[]).includes(item.key)) {
      validateBooleanSetting(item.key, item.value);
      continue;
    }
    const min = numericSystemSettingMinimums[item.key as keyof typeof numericSystemSettingMinimums];
    if (typeof min === 'number') {
      const max = numericSystemSettingMaximums[item.key as keyof typeof numericSystemSettingMaximums];
      validateNumericSetting(
        item.key,
        item.value,
        min,
        max,
        (integerSystemSettingKeys as readonly string[]).includes(item.key),
      );
    }
  }

  const analyticsValuesChanged = analyticsUpdates.some((item) => (
    currentSettings[item.key] !== item.value
  ));
  if (analyticsValuesChanged) {
    const analyticsUpdateMap = new Map(analyticsUpdates.map((item) => [item.key, item.value]));
    const analyticsSettings = Object.fromEntries(
      customerAnalyticsSystemSettingKeys.map((key) => [key, analyticsUpdateMap.get(key) || '']),
    ) as Record<string, string>;
    if (!parseCustomerAnalyticsSettings(analyticsSettings)) {
      throw createApiError({
        code: 'BAD_REQUEST',
        status: 400,
        message: '客户分析天数必须按正常、轻微拖延、拖延、警告、加倍警告、严重警告严格递增',
        detail: analyticsSettings,
      });
    }
  }

  return changedUpdates;
}

function normalizeSettingAuditValue(key: string, value: string): string {
  if ((secretSystemSettingKeys as readonly string[]).includes(key)) {
    return value ? '[masked]' : '';
  }
  return value;
}

export async function testSettingsOcr(currentUser: CurrentUser): Promise<{
  message: string;
  detail: string;
}> {
  assertAdmin(currentUser, '只有管理员可以测试OCR配置');

  const result = await testOcrConnectivity();
  if (!result.success) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: result.message,
      detail: result.detail || '',
    });
  }

  return {
    message: result.message,
    detail: result.detail || '',
  };
}

export async function updateCurrentUserImageCompressionPreferences(
  currentUser: CurrentUser,
  payload: unknown
): Promise<{
  message: string;
  preferences: UserImageCompressionPreference;
}> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: '用户偏好格式错误',
      detail: { payload },
    });
  }

  const preferences = await updateUserImageCompressionPreference(
    currentUser,
    payload as Partial<UserImageCompressionPreference>,
  );

  return {
    message: '用户偏好已更新',
    preferences,
  };
}

export async function updateCurrentUserPreferences(
  currentUser: CurrentUser,
  payload: unknown
): Promise<{
  message: string;
  preferences: UserPreferenceSettings;
}> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: '用户偏好格式错误',
      detail: { payload },
    });
  }

  const preferences = await updateUserPreferences(
    currentUser,
    payload as Partial<UserPreferenceSettings>,
  );

  return {
    message: '用户偏好已更新',
    preferences,
  };
}

export async function purgeBusinessData(currentUser: CurrentUser): Promise<{ message: string }> {
  assertAdmin(currentUser, '只有管理员可以清空业务数据');

  await runInTransaction(async (tx) => {
    await tx.detailItem.deleteMany({});
    await tx.receiptHistory.deleteMany({});
    await tx.detailHistory.deleteMany({});
    await tx.balanceTransfer.deleteMany({});
    await tx.swift.deleteMany({});
    await tx.receipt.deleteMany({});
    await tx.detail.deleteMany({});
    await tx.order.deleteMany({});
    await tx.invoice.deleteMany({});
    await tx.customer.deleteMany({});
    await tx.deletionRequest.deleteMany({});
    await tx.auditLog.deleteMany({});
  });

  return { message: '业务数据已清空（系统配置/用户数据保留）' };
}

export async function updateSystemSettings(
  currentUser: CurrentUser,
  settings: unknown
): Promise<{ message: string }> {
  assertAdmin(currentUser, '只有管理员可以修改系统配置');
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw createApiError({
      code: 'BAD_REQUEST',
      status: 400,
      message: '配置参数无效',
    });
  }

  const currentSettings = await getSystemSettingsWithDefaults(editableSystemSettingKeys);
  const updates = await validateSettingUpdates(settings as Record<string, unknown>, currentSettings);
  if (updates.length === 0) {
    return { message: '无变更' };
  }

  const enablesMuContractSync = updates.some((item) => (
    item.key === 'MU_CONTRACT_SYNC_ENABLED' && item.value === 'true'
  ));
  if (enablesMuContractSync) {
    const syncState = await db.integrationSyncState.findUnique({
      where: { provider: MU_CONTRACT_PROVIDER },
      select: { initialReconcileCompletedAt: true },
    });
    if (!syncState?.initialReconcileCompletedAt) {
      throw createApiError({
        code: 'CONFLICT',
        status: 409,
        message: '请先完成 Full Reconcile，再启用增量同步',
      });
    }
  }

  const changeSet = updates.map((item) => ({
    key: item.key,
    before: normalizeSettingAuditValue(item.key, currentSettings[item.key as keyof typeof currentSettings] ?? ''),
    after: normalizeSettingAuditValue(item.key, item.value),
  }));

  await runInTransaction(async (tx) => {
    for (const item of updates) {
      await tx.systemSetting.upsert({
        where: { key: item.key },
        create: {
          key: item.key,
          value: item.value,
          updatedBy: currentUser.id,
        },
        update: {
          value: item.value,
          updatedBy: currentUser.id,
        },
      });
    }
  });

  invalidateSystemSettingsCache();
  await recordAuditEvent({
    action: auditActions.SYSTEM_SETTINGS_UPDATE,
    actorId: currentUser.id,
    targetType: auditTargetTypes.SYSTEM_SETTING,
    metadata: {
      updatedKeys: updates.map((item) => item.key),
      changes: changeSet,
    },
  });
  return { message: '配置已更新' };
}
