# محاسِب سوفت → PharmaFlow Pro: خريطة الشاشات والصلاحيات

## المصدر وحدود الدليل

- المرجع المستخرج سابقاً: قاعدة SQLite باسم `2026-11-22.db`.
- سجل `screens`: 36 صفاً، منها 5 أقسام رئيسية و31 شاشة فرعية.
- جدول `user_priv` يربط المستخدم بالشاشة ويخزن العمليات `view/new/edit/del` بقيم `1/0/-1`.
- معرفات SQLite أدناه مرجعية للمطابقة فقط؛ لا تُنقل إلى PharmaFlow ولا تستخدم كمعرفات صلاحيات.
- لم تُنقل قاعدة SQLite أو كود محاسب سوفت إلى PharmaFlow. الخريطة توثيقية، ولا تعني أن كل عملية قديمة موجودة كميزة حالية.

## الأقسام الخمسة والشاشات الفرعية الـ31

| القسم في محاسب سوفت | ID القديم | الشاشة القديمة | وحدة PharmaFlow الحالية | مفاتيح PharmaFlow الأقرب | فجوة/قيد |
|---|---:|---|---|---|---|
| عمليات مخزنية | -7 | المشتريات | Purchases | `purchases.invoice.view/create/update/approve` | طلب الشراء منفصل عن فاتورة الشراء |
| عمليات مخزنية | -6 | المبيعات | Sales | `sales.invoice.view/create/update/approve` | العرض لا يمنح approve/post |
| عمليات مخزنية | -5 | استرجاع نسخة احتياطية | Settings / Backup | `settings.backup.manage` | لا يوجد مفتاح مستقل للاستعادة |
| عمليات مخزنية | -4 | حفظ نسخة احتياطية | Settings / Backup | `settings.backup.manage` | الحفظ والاستعادة يشتركان حالياً في مفتاح |
| عمليات مخزنية | -3 | صرف مخزني | Inventory | — | لا يوجد مفتاح مستقل لصرف مخزني تشغيلي |
| عمليات مخزنية | -2 | توريد مخزني | Inventory / Purchases | `purchases.invoice.create` | الاستلام المخزني ليس مرادفاً لترحيل فاتورة الشراء |
| عمليات مخزنية | 6 | تحويل مخزني | Inventory / Branches | `inventory.transfer.create`, `inventory.transfer.approve` | يجب التحقق من الفرعين على الخادم |
| عمليات مخزنية | 7 | تسوية مخزنية | Inventory | `inventory.adjust` | صلاحية تنفيذ التسوية مستقلة عن عرض المخزون |
| عمليات مخزنية | 8 | إضافة مخزن | Branches / Inventory | `branches.manage` (جزئياً) | لا يوجد كتالوج مستقل لإدارة المخازن |
| عمليات مخزنية | 28 | جرد مخزني | Inventory Audit | `inventory.audit.view`, `inventory.audit.perform` | العرض والتنفيذ منفصلان |
| قيود وحسابات | -9 | الحسابات | Accounting | `accounting.account.view`, `accounting.account.manage` | إدارة الحسابات لا تمنح ترحيل القيود |
| قيود وحسابات | -8 | قبض/صرف | Vouchers | `accounting.voucher.view`, `accounting.voucher.create` | لا يوجد فصل مستقل بين القبض والصرف |
| قيود وحسابات | 9 | قيد يومي | Accounting Journals | `accounting.journal.view`, `accounting.journal.create`, `accounting.journal.post` | الترحيل صلاحية منفصلة |
| قيود وحسابات | 10 | قيد افتتاحي | Accounting Journals | `accounting.journal.create`, `accounting.journal.post` | لا يوجد مفتاح افتتاحي مستقل |
| قيود وحسابات | 11 | إضافة حساب | Chart of Accounts | `accounting.account.manage` | صلاحية إدارة دليل الحسابات |
| قيود وحسابات | 12 | حركة الصندوق | Cashboxes | `accounting.voucher.view` | لا يوجد مفتاح مستقل لحركة الصندوق |
| قيود وحسابات | 13 | دليل الحسابات | Chart of Accounts | `accounting.account.view`, `accounting.account.manage` | العرض لا يمنح التعديل |
| قيود وحسابات | 14 | إقفال سنوي | Accounting Periods | `accounting.period.manage` | عملية عالية الأثر تتطلب تحققاً خادمياً |
| أصناف | 15 | الأصناف | Inventory Products | `inventory.product.view/create/update/delete` | العمليات مستقلة |
| أصناف | 16 | أسعار البيع | Pricing | `inventory.product.update`, `sales.price.override` | لا يوجد مفتاح مستقل لإدارة قائمة الأسعار |
| أصناف | 27 | وحدات الصنف | Units | — | لا يوجد مفتاح مستقل للتحويل وإدارة الوحدات |
| أصناف | 29 | فاتورة عرض سعر | Sales / Quotations | `sales.invoice.view/create/update` (تقريب) | لا يوجد مورد/permission مستقل لعروض الأسعار |
| أصناف | 30 | طلب شراء | Purchases / Procurement | — | لا يوجد مفتاح مستقل لطلب الشراء |
| العملات | 19 | إضافة عملة | Currency Settings | `settings.update` (واسع وغير مثالي) | يلزم فصل صلاحية إدارة العملات لاحقاً |
| العملات | 20 | سعر العملات | Currency Rates | `settings.update` (واسع وغير مثالي) | يلزم فصل تعديل أسعار الصرف لاحقاً |
| العملات | 31 | سقف الحساب | Credit Limits | — | لا يوجد مفتاح مستقل لحدود الائتمان |
| التقارير | 21 | حركة الأصناف | Inventory Reports | `reports.inventory.view` | قراءة فقط |
| التقارير | 23 | ميزان المراجعة | Financial Reports | `reports.trial_balance.view` | قراءة فقط |
| التقارير | 24 | قائمة الدخل | Financial Reports | `reports.profit_loss.view` | قراءة فقط |
| التقارير | 25 | المركز المالي | Financial Reports | `reports.balance_sheet.view` | قراءة فقط |
| التقارير | 26 | تقارير أخرى | Reports | `reports.view`, `reports.export` | التقارير المتخصصة لها مفاتيح أدق عند توفرها |

## قواعد التحويل

1. لا تتحول `view` إلى `create` أو `approve` أو `post`.
2. لا تتحول `new/edit/del` القديمة آلياً إلى صلاحيات تشغيلية واسعة؛ يجب ربط كل عملية بمفتاح دقيق موجود في `ENTERPRISE_PERMISSIONS`.
3. `-1` في محاسب سوفت يعامل كقيمة تاريخية/موروثة حسب تنفيذ التطبيق القديم، ولا ينقل كـ wildcard إلى PharmaFlow.
4. لا تُنشأ مفاتيح جديدة لإكمال عدد الشاشات. العمليات التي لا يملك الكتالوج لها مفتاحاً تسجل كفجوة.
5. صلاحيات Platform و`system.admin_reset` و`*` لا تظهر كخيارات إسناد للمستخدمين العاديين.
6. صلاحيات العرض في UI لا تستبدل تحقق API، ولا تمنح ترحيل فاتورة أو حركة مخزون.
7. جميع المفاتيح المعتمدة مصدرها `ENTERPRISE_PERMISSIONS`؛ العدد يُحسب من الكتالوج وقت التشغيل ولا يثبت في الواجهة.

## ملاحظات الكتالوج

- خط أساس الكتالوج عند إعداد المهمة: 105 مفتاحاً فريداً؛ لا يُستخدم هذا الرقم كقيمة ثابتة في التطبيق.
- `platform.*` و`system.admin_reset` موجودة في الكتالوج للتفويض المركزي فقط، وليست قابلة للإسناد عبر RBAC الخاص بالمؤسسة.
- مفاتيح تحتاج دراسة مستقبلية مستقلة إذا تقرر دعم العمليات المقابلة: صرف مخزني، إدارة مخازن، وحدات وتحويل وحدات، عروض الأسعار، طلبات الشراء، إدارة العملات وأسعار الصرف، حدود الائتمان، وحركة الصندوق.
- لا تنفذ هذه الإضافات في Wave U1؛ أي مفتاح جديد يتطلب تعريف مالكه ومسارات API واختبارات التفويض قبل ظهوره في الواجهة.

## جرد الاستخدام الفعلي للمفاتيح (Static literal scan)

تمت مقارنة مفاتيح الكتالوج مع النصوص الحرفية في ملفات `server/routes` و`server/modules` و`server/services`، مع استبعاد ملف تعريف الكتالوج نفسه من قياس الاستخدام:

- إجمالي المفاتيح: 105.
- المفاتيح الفريدة: 105.
- التكرارات: 0.
- وُجدت إشارات حرفية مباشرة إلى 76 مفتاحاً في مسارات/خدمات الخادم التي شملها الفحص.
- لم تُعثر على إشارة حرفية مباشرة إلى المفاتيح الـ29 التالية في هذا النطاق:

| المفتاح | الملاحظة |
|---|---|
| `sales.invoice.export` | لا يوجد guard حرفي مباشر في مسارات الخادم المفحوصة |
| `sales.pos.access` | يبدو مرتبطاً بواجهة POS؛ لم يظهر كحارس API مباشر |
| `purchases.invoice.export` | لا يوجد guard حرفي مباشر في مسارات الخادم المفحوصة |
| `inventory.audit.view` | يحتاج ربطاً بمسار عرض الجرد |
| `inventory.audit.perform` | يحتاج ربطاً بمسار تنفيذ الجرد |
| `accounting.account.manage` | لا يوجد guard حرفي مباشر لإدارة دليل الحسابات |
| `accounting.voucher.view` | لم يظهر حارس قراءة مستقل للقسائم |
| `accounting.reconcile` | لا يوجد مسار تسوية مباشر ظاهر في الفحص |
| `reports.financial.export` | لا يوجد guard مستقل للتصدير المالي |
| `settings.view` | لم يظهر guard API مباشر؛ يوجد استخدام في حراس الواجهة |
| `settings.audit.view` | لم يظهر guard API مباشر لسجل التدقيق |
| `users.delete` | لم يظهر مسار حذف مستخدم مباشر |
| `organization.manage` | لم يظهر guard حرفي مباشر لإدارة المؤسسة |
| `branches.manage` | لم يظهر guard حرفي مباشر لإدارة الفروع |
| `api.access` | لم يظهر مسار API محمي بهذا المفتاح |
| `api.keys.manage` | لم يظهر مسار إدارة مفاتيح API مباشر |
| `platform.tenants.update` | لا يوجد guard حرفي مباشر لتحديث المؤسسة |
| `platform.tenants.activate` | لا يوجد guard حرفي مباشر للتفعيل |
| `platform.tenants.delete` | لا يوجد guard حرفي مباشر للحذف |
| `platform.users.manage` | لا يوجد guard حرفي مباشر لإدارة مستخدمي المنصة |
| `platform.branches.manage` | لا يوجد guard حرفي مباشر لإدارة فروع المنصة |
| `platform.subscriptions.read` | لا يوجد guard حرفي مباشر لقراءة الاشتراكات |
| `platform.plans.read` | لا يوجد guard حرفي مباشر لقراءة الخطط |
| `platform.plans.manage` | لا يوجد guard حرفي مباشر لإدارة الخطط |
| `platform.licenses.read` | لا يوجد guard حرفي مباشر لقراءة التراخيص |
| `platform.licenses.revoke` | لا يوجد guard حرفي مباشر لإلغاء التراخيص |
| `platform.devices.manage` | لا يوجد guard حرفي مباشر لإدارة الأجهزة |
| `platform.backup.read` | لا يوجد guard حرفي مباشر لقراءة نسخ المنصة |
| `platform.backup.manage` | لا يوجد guard حرفي مباشر لإدارة نسخ المنصة |

**التفسير:** عدم العثور على نص المفتاح لا يثبت أن الميزة غير موجودة؛ قد يكون التفويض ديناميكياً أو عبر middleware/adapter. لذلك لم تُحذف أي صلاحية ولم تُنشأ صلاحية بديلة. هذه المفاتيح سجل متابعة لربطها بمسارات فعلية أو توثيق سبب بقائها في الكتالوج. يجب ألا تظهر للمستخدمين العاديين صلاحيات Platform بأي حال.

