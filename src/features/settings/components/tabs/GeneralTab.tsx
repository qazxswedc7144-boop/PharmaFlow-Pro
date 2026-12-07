import { useEffect, useState } from 'react';
import { Settings } from 'lucide-react';
import { SettingsCard, SettingInput, SettingSelect } from '../shared/SettingsUI';
import { settingsService, type SettingValue } from '../../data/SettingsService';
import { useTheme } from '../../../../contexts/ThemeContext';
import { useUIStore } from '../../../../store/useUIStore';
import { authService } from '@features/auth/services/authService';

export default function GeneralTab() {
  const [settings, setSettings] = useState<Record<string, SettingValue>>({});
  const { themeMode, setThemeMode } = useTheme();

  useEffect(() => {
    settingsService.getSettingsGroup(['system_name', 'language']).then(setSettings);
  }, []);

  const handleChange = (key: string, value: SettingValue) => {
    const user = authService.getCurrentUser();
    if (user?.Role !== 'Admin' && user?.Role !== 'SuperAdmin') {
      useUIStore.getState().addToast('غير مصرح لك بتعديل الإعدادات. يتطلب صلاحيات مدير.', 'error');
      return;
    }

    setSettings((prev) => ({ ...prev, [key]: value }));
    settingsService.saveSetting(key, value, true);
  };

  return (
    <div className="space-y-6">
      <SettingsCard title="إعدادات النظام العامة" description="تخصيص الهوية الأساسية للنظام" icon={Settings}>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <SettingInput
            label="اسم النظام"
            value={(settings.system_name as string) || 'PharmaFlow Pro'}
            onChange={(val: string) => handleChange('system_name', val)}
          />
          <SettingSelect
            label="الوضع (ليلي/نهاري)"
            value={themeMode}
            onChange={(val: string) => setThemeMode(val as 'light' | 'dark' | 'system')}
            options={[
              { value: 'light', label: 'نهاري (Light)' },
              { value: 'dark', label: 'ليلي (Dark)' },
              { value: 'system', label: 'تلقائي (System)' },
            ]}
          />
          <SettingSelect
            label="اللغة الافتراضية"
            value={(settings.language as string) || 'ar'}
            onChange={(val: string) => handleChange('language', val)}
            options={[
              { value: 'ar', label: 'العربية' },
              { value: 'en', label: 'English' },
            ]}
          />
        </div>
      </SettingsCard>
    </div>
  );
}
