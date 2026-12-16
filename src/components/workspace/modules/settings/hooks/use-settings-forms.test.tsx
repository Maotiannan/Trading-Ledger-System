import { act, renderHook } from '@testing-library/react';
import { DEFAULT_DASHBOARD_LAYOUT, hideDashboardCard } from '@/lib/dashboard-layout-preference';
import { DEFAULT_USER_LIST_PAGE_SIZE_PREFERENCE } from '@/lib/list-page-size-preference';
import { useSettingsForms } from './use-settings-forms';

describe('useSettingsForms', () => {
  it('tracks unsaved OCR changes against the last loaded or saved configuration', () => {
    const { result } = renderHook(() => useSettingsForms());
    act(() => result.current.setConfig({ OCR_MODEL: 'original' }));
    expect(result.current.ocrConfigDirty).toBe(false);
    act(() => result.current.updateConfigField('DETAIL_RECEIPT_MATCH_TOLERANCE', '9'));
    expect(result.current.ocrConfigDirty).toBe(false);
    act(() => result.current.updateConfigField('OCR_MODEL', 'updated'));
    expect(result.current.ocrConfigDirty).toBe(true);
    act(() => result.current.setConfig(result.current.config));
    expect(result.current.ocrConfigDirty).toBe(false);
  });

  it('updates config fields', () => {
    const { result } = renderHook(() => useSettingsForms());

    act(() => {
      result.current.updateConfigField('DETAIL_RECEIPT_MATCH_TOLERANCE', '9');
    });
    expect(result.current.config.DETAIL_RECEIPT_MATCH_TOLERANCE).toBe('9');
  });

  it('updates all user preference fields', () => {
    const { result } = renderHook(() => useSettingsForms());

    act(() => {
      result.current.updateUserPreferenceField('imageCompressionEnabled', false);
      result.current.updateUserPreferenceField('imageCompressionQualityFloor', '0.45');
      result.current.updateUserPreferenceField('ocrTargetMaxKb', '640');
    });

    expect(result.current.userPreferences).toEqual({
      imageCompressionEnabled: false,
      imageCompressionQualityFloor: '0.45',
      ocrTargetMaxKb: '640',
      dashboardLayout: DEFAULT_DASHBOARD_LAYOUT,
      listPageSizes: DEFAULT_USER_LIST_PAGE_SIZE_PREFERENCE,
    });

    const hiddenLayout = hideDashboardCard(DEFAULT_DASHBOARD_LAYOUT, 'invoice-balance');
    act(() => {
      result.current.updateDashboardLayoutPreference(hiddenLayout);
    });
    expect(result.current.userPreferences.dashboardLayout.sections[0].cards[0]).toEqual({
      id: 'invoice-balance',
      visible: false,
    });
  });

  it('throws when updating an unsupported user preference field', () => {
    const { result } = renderHook(() => useSettingsForms());

    expect(() => {
      act(() => {
        result.current.updateUserPreferenceField('unsupported' as never, 'value' as never);
      });
    }).toThrow('Unhandled user preference field: unsupported');
  });
});
