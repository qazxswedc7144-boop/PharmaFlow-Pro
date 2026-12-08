import { useEffect, useState } from 'react';
import { Globe } from 'lucide-react';
import { SettingsCard, SettingSelect } from '../shared/SettingsUI';
import { settingsService, type SettingValue } from '../../data/SettingsService';
import { useSettingsStore } from '../../../../store/useSettingsStore';
import { useUIStore } from '../../../../store/useUIStore';
import { authService } from '@features/auth/services/authService';

export default function RegionalSettingsTab() {
  const [settings, setSettings] = useState<Record<string, SettingValue>>({});
  const currentCurrency = useSettingsStore((state) => state.currency);
  const setStoreCurrency = useSettingsStore((state) => state.setCurrency);

  useEffect(() => {
    settingsService
      .getSettingsGroup(['timezone', 'currency', 'date_format', 'time_format'])
      .then((res) => {
        setSettings({
          ...res,
          currency: currentCurrency || res.currency || 'YER',
        });
      });
  }, [currentCurrency]);

  const handleChange = (key: string, value: SettingValue) => {
    const user = authService.getCurrentUser();
    if (user?.Role !== 'Admin' && user?.Role !== 'SuperAdmin') {
      useUIStore.getState().addToast('غير مصرح لك بتعديل الإعدادات. يتطلب صلاحيات مدير.', 'error');
      return;
    }

    if (key === 'currency' && value !== settings.currency) {
      const confirmChange = window.confirm(
        'تحذير هام: تغيير العملة الأساسية سيؤثر على التقارير المالية التاريخية والأسعار المخزنة. هل أنت متأكد من رغبتك في المتابعة؟'
      );
      if (!confirmChange) return;
    }

    setSettings((prev) => ({ ...prev, [key]: value }));
    settingsService.saveSetting(key, value, true);

    if (key === 'currency' && typeof value === 'string') {
      setStoreCurrency(value);
      useUIStore.getState().addToast(`تم اعتماد العملة: ${value}`, 'success');
    }
  };

  return (
    <div className="space-y-6">
      <SettingsCard
        title="المنطقة والعملة والتاريخ والوقت"
        description="إعدادات العملة الأساسية والمنطقة الزمنية وصيغ عرض التاريخ والوقت"
        icon={Globe}
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <SettingSelect
            label="العملة الرئيسية"
            value={(settings.currency as string) || currentCurrency || 'YER'}
            onChange={(val: string) => handleChange('currency', val)}
            options={[
              { value: 'YER', label: 'ريال يمني (YER)' },
              { value: 'SAR', label: 'ريال سعودي (SAR)' },
              { value: 'USD', label: 'دولار أمريكي (USD)' },
              { value: 'AED', label: 'درهم إماراتي (AED)' },
              { value: 'EGP', label: 'جنيه مصري (EGP)' },
            ]}
          />
          <SettingSelect
            label="المنطقة الزمنية"
            value={(settings.timezone as string) || 'Asia/Riyadh'}
            onChange={(val: string) => handleChange('timezone', val)}
            options={[
              { value: 'Asia/Riyadh', label: 'توقيت السعودية (الرياض)' },
              { value: 'Africa/Cairo', label: 'توقيت مصر (القاهرة)' },
              { value: 'Asia/Dubai', label: 'توقيت الإمارات (دبي)' },
            ]}
          />
          <SettingSelect
            label="صيغة التاريخ"
            value={(settings.date_format as string) || 'YYYY-MM-DD'}
            onChange={(val: string) => handleChange('date_format', val)}
            options={[
              { value: 'YYYY-MM-DD', label: 'YYYY-MM-DD (2026-12-31)' },
              { value: 'DD/MM/YYYY', label: 'DD/MM/YYYY (31/12/2026)' },
              { value: 'MM/DD/YYYY', label: 'MM/DD/YYYY (12/31/2026)' },
            ]}
          />
          <SettingSelect
            label="صيغة الوقت"
            value={(settings.time_format as string) || '24h'}
            onChange={(val: string) => handleChange('time_format', val)}
            options={[
              { value: '24h', label: '24 ساعة (14:30)' },
              { value: '12h', label: '12 ساعة (02:30 م)' },
            ]}
          />
        </div>
      </SettingsCard>
    </div>
  );
}
