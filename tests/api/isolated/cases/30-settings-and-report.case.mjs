export const name = 'settings-and-report';

function toLocalDateInput(value) {
  const date = new Date(value);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export default async function run(t) {
  await t.initAdmin();
  await t.loginAdmin();

  const settingsBefore = await t.request('GET', '/api/settings', { expectedStatus: 200 });
  t.assertEqual(Boolean(settingsBefore.data?.data?.canEdit), true, 'admin can edit settings');
  for (const key of ['canPurgeBranch', 'branchPurgeTargets', 'purgeModuleKeys']) {
    t.assertEqual(Object.hasOwn(settingsBefore.data.data, key), false, 'retired setting: ' + key);
  }
  const retired = await t.request('POST', '/api/settings', {
    json: { action: 'purge-branch-data', modules: ['all'], targetUserId: 'synthetic' },
    expectedStatus: 400,
  });

  t.assertEqual(retired.data?.code, 'INVALID_ACTION', 'branch purge is not a supported action');

  const nextTolerance = '7';
  const nextFeeLimit = '41';
  const currentSettings = settingsBefore.data?.data?.settings || {};
  const saveSettings = await t.request('POST', '/api/settings', {
    json: {
      action: 'update-config',
      settings: {
        DETAIL_RECEIPT_MATCH_TOLERANCE: nextTolerance,
        SWIFT_MAX_FEE_PER_COPY: nextFeeLimit,
      },
    },
    expectedStatus: 200,
  });
  t.assertEqual(Boolean(saveSettings.data?.success), true, 'settings update succeeds');

  const settingsAfter = await t.request('GET', '/api/settings', { expectedStatus: 200 });
  t.assertEqual(String(settingsAfter.data?.data?.settings?.DETAIL_RECEIPT_MATCH_TOLERANCE || ''), nextTolerance, 'updated tolerance persisted');
  t.assertEqual(String(settingsAfter.data?.data?.settings?.SWIFT_MAX_FEE_PER_COPY), nextFeeLimit, 'per-copy SWIFT fee persisted');
  for (const retired of ['SWIFT_WARNING_TOLERANCE', 'SWIFT_REJECT_TOLERANCE']) {
    t.assertEqual(Object.hasOwn(settingsAfter.data.data.settings, retired), false, 'retired key not offered');
    await t.request('POST', '/api/settings', { json: { action: 'update-config', settings: { [retired]: '5' } }, expectedStatus: 400 });
  }

  const auditList = await t.request('GET', '/api/settings?view=audit&limit=20', { expectedStatus: 200 });
  t.assertEqual(Array.isArray(auditList.data?.data?.items), true, 'settings audit list returns item array');
  t.assertEqual(Boolean(auditList.data?.data?.meta?.maxPageSize), true, 'settings audit list returns server paging meta');
  const updatedToleranceAuditEntry = auditList.data?.data?.items?.find(
    (item) => Array.isArray(item?.updatedKeys) && item.updatedKeys.includes('SWIFT_MAX_FEE_PER_COPY'),
  );
  t.assertEqual(Boolean(updatedToleranceAuditEntry?.createdAt), true, 'settings audit list includes updated tolerance entry');
  const filterDate = toLocalDateInput(updatedToleranceAuditEntry.createdAt);

  const filteredAuditList = await t.request(
    'GET',
    `/api/settings?view=audit&limit=20&actor=${encodeURIComponent(t.adminEmail)}&key=SWIFT_MAX_FEE_PER_COPY&dateFrom=${filterDate}&dateTo=${filterDate}`,
    { expectedStatus: 200 },
  );
  t.assertEqual(
    filteredAuditList.data?.data?.items?.some((item) => Array.isArray(item?.updatedKeys) && item.updatedKeys.includes('SWIFT_MAX_FEE_PER_COPY')),
    true,
    'filtered settings audit list can match updated key',
  );

  const auditExport = await t.request('GET', '/api/settings?view=audit&format=csv&exportLimit=20', { expectedStatus: 200 });
  t.assertEqual(auditExport.headers.get('x-export-row-count') !== null, true, 'settings audit csv export returns row count header');
  t.assertEqual(auditExport.headers.get('x-export-summary') !== null, true, 'settings audit csv export returns export summary header');
  t.assertEqual(auditExport.headers.get('x-export-limit-applied') !== null, true, 'settings audit csv export returns applied limit header');
  t.assertEqual(auditExport.headers.get('x-export-limit-max') !== null, true, 'settings audit csv export returns max limit header');

  const exportHistory = await t.request('GET', '/api/settings?view=audit-export-history&limit=20', { expectedStatus: 200 });
  t.assertEqual(Array.isArray(exportHistory.data?.data?.items), true, 'settings audit export history returns item array');
  t.assertEqual(Boolean(exportHistory.data?.data?.items?.length), true, 'settings audit export history records the latest export');
  t.assertEqual(
    String(exportHistory.data?.data?.items?.[0]?.actor?.email || ''),
    t.adminEmail,
    'settings audit export history keeps exporter identity',
  );
  const filteredExportHistory = await t.request(
    'GET',
    `/api/settings?view=audit-export-history&limit=20&actor=${encodeURIComponent(t.adminEmail)}&key=SWIFT_MAX_FEE_PER_COPY`,
    { expectedStatus: 200 },
  );
  t.assertEqual(
    filteredExportHistory.data?.data?.items?.some((item) => Array.isArray(item?.exportedKeys) && item.exportedKeys.includes('SWIFT_MAX_FEE_PER_COPY')),
    true,
    'settings audit export history can be filtered by key',
  );

  const ocrTest = await t.request('POST', '/api/settings', {
    json: { action: 'test-ocr' },
    expectedStatus: 400,
  });
  t.assertMatch(ocrTest.data?.error || ocrTest.text, /OCR_DISABLED|禁用OCR/, 'OCR config test reports disabled OCR state in isolated env');

  await t.request('GET', '/api/report?format=excel', { expectedStatus: 200 });
  t.step('excel report export works');
  await t.request('GET', '/api/report?format=pdf', { expectedStatus: 200 });
  t.step('pdf report export works');

  await t.request('POST', '/api/settings', {
    json: { action: 'update-config', settings: {
      DETAIL_RECEIPT_MATCH_TOLERANCE: currentSettings.DETAIL_RECEIPT_MATCH_TOLERANCE,
      SWIFT_MAX_FEE_PER_COPY: currentSettings.SWIFT_MAX_FEE_PER_COPY,
    } },
    expectedStatus: 200,
  });
  await t.logout();
}
