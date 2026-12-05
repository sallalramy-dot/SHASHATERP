/**
 * Language and theme preferences.
 *
 * Text is keyed by its English wording: `t('Quotations')` returns the Arabic
 * when Arabic is on and a translation exists, otherwise the English. Screens
 * are translated a module at a time by adding entries here; nothing breaks
 * when one is missing.
 */
export type Lang = 'en' | 'ar';
export type Theme = 'light' | 'dark';

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private window: keep the choice for this visit only */
  }
};

let lang: Lang = read('erp.lang') === 'ar' ? 'ar' : 'en';

export function currentLang(): Lang {
  return lang;
}

export function initialTheme(): Theme {
  const saved = read('erp.theme');
  if (saved === 'light' || saved === 'dark') return saved;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** Apply a language and theme to the page and remember them. */
export function applyPrefs(next: { lang: Lang; theme: Theme }) {
  lang = next.lang;
  write('erp.lang', next.lang);
  write('erp.theme', next.theme);
  const html = document.documentElement;
  html.lang = next.lang;
  html.dir = next.lang === 'ar' ? 'rtl' : 'ltr';
  html.dataset.theme = next.theme;
}

const AR: Record<string, string> = {
  // Shell
  'Enterprise platform': 'منصة المؤسسة',
  Company: 'الشركة',
  Home: 'الرئيسية',
  'My approvals': 'موافقاتي',
  'My HR': 'شؤوني الوظيفية',
  Modules: 'الوحدات',
  Control: 'الرقابة',
  'Sales & CRM': 'المبيعات والعملاء',
  Engineering: 'الهندسة',
  Purchasing: 'المشتريات',
  Stores: 'المخازن',
  Projects: 'المشاريع',
  Finance: 'المالية',
  People: 'الموارد البشرية',
  Service: 'الخدمة',
  Maintenance: 'الصيانة',
  Governance: 'الحوكمة',
  Administration: 'الإدارة',
  'All modules': 'جميع الوحدات',
  'Site map': 'خريطة الموقع',
  'Change area': 'تغيير المجال',
  Search: 'بحث',
  Close: 'إغلاق',
  'Collapse menu': 'طي القائمة',
  'Expand menu': 'توسيع القائمة',
  'Open menu': 'فتح القائمة',
  'Search or jump to a page': 'ابحث أو انتقل إلى صفحة',
  'Search customers, quotes, orders, or jump to a page':
    'ابحث عن عميل أو عرض سعر أو أمر، أو انتقل إلى صفحة',
  'Switch to dark theme': 'الوضع الداكن',
  'Switch to light theme': 'الوضع الفاتح',
  'Sign out': 'تسجيل الخروج',
  'You do not have access to this page.': 'لا تملك صلاحية الوصول إلى هذه الصفحة.',
  'Page not found.': 'الصفحة غير موجودة.',
  Pages: 'الصفحات',
  Records: 'السجلات',
  'No matches.': 'لا توجد نتائج.',
  'to move': 'للتنقل',
  'to open': 'للفتح',
  'to close': 'للإغلاق',
  Searching: 'جارٍ البحث',

  // Module pages
  Pipeline: 'الفرص',
  Customers: 'العملاء',
  Quotations: 'عروض الأسعار',
  'Sales orders': 'أوامر البيع',
  'Products & BoMs': 'المنتجات وقوائم المواد',
  Requisitions: 'طلبات الشراء',
  RFQs: 'طلبات عروض الأسعار',
  'Purchase orders': 'أوامر الشراء',
  Suppliers: 'الموردون',
  Stock: 'المخزون',
  Receiving: 'الاستلام',
  Movements: 'الحركات',
  Adjustments: 'التسويات',
  Counts: 'الجرد',
  Warehouses: 'المستودعات',
  Tickets: 'التذاكر',
  'Installed base': 'الأجهزة المركّبة',
  'Returns (RMA)': 'المرتجعات',
  'SLA performance': 'أداء مستوى الخدمة',
  Equipment: 'المعدات',
  'Work orders': 'أوامر العمل',
  Reliability: 'الاعتمادية',
  Employees: 'الموظفون',
  'Leave & attendance': 'الإجازات والحضور',
  Payroll: 'الرواتب',
  'HR rules': 'قواعد الموارد البشرية',
  Overview: 'نظرة عامة',
  'Customer invoices': 'فواتير العملاء',
  'Supplier bills': 'فواتير الموردين',
  Payments: 'المدفوعات',
  Journals: 'القيود',
  'Bank reconciliation': 'التسوية البنكية',
  'Fixed assets': 'الأصول الثابتة',
  'VAT returns': 'إقرارات ضريبة القيمة المضافة',
  Reports: 'التقارير',
  Settings: 'الإعدادات',
  Users: 'المستخدمون',
  'Quotation defaults': 'إعدادات عروض الأسعار',
  'Approval rules': 'قواعد الموافقات',
  'Control report': 'تقرير الرقابة',
  'Segregation of duties': 'الفصل بين المهام',
  'Access reviews': 'مراجعات الصلاحيات',
  'Scheduled controls': 'الضوابط المجدولة',

  // Home
  'Good morning': 'صباح الخير',
  'Good afternoon': 'مساء الخير',
  'Good evening': 'مساء الخير',
  'Here is {company} today.': 'هذا وضع {company} اليوم.',
  'Home view': 'عرض الرئيسية',
  Executive: 'الإدارة العليا',
  Operations: 'العمليات',
  Sales: 'المبيعات',
  'Revenue this month': 'إيرادات هذا الشهر',
  'Invoiced, excluding VAT': 'مفوترة، دون الضريبة',
  'Open pipeline': 'الفرص المفتوحة',
  '{value} weighted': 'مرجّحة {value}',
  'Order backlog': 'الطلبات قيد التنفيذ',
  '{n} open sales orders': '{n} أمر بيع مفتوح',
  'Overdue receivables': 'مستحقات متأخرة',
  '{n} invoices past due': '{n} فاتورة بعد الاستحقاق',
  'Quotes awaiting approval': 'عروض بانتظار الموافقة',
  'Open purchase orders': 'أوامر شراء مفتوحة',
  '{n} late': '{n} متأخرة',
  'Payables due in 30 days': 'مستحقات للموردين خلال ٣٠ يومًا',
  'Below reorder level': 'دون حد إعادة الطلب',
  'stock items': 'صنف',
  'Open service tickets': 'تذاكر خدمة مفتوحة',
  'Open work orders': 'أوامر عمل مفتوحة',
  'Active employees': 'الموظفون النشطون',
  'Revenue by month': 'الإيرادات الشهرية',
  Invoiced: 'مفوتر',
  'Waiting for you': 'بانتظار موافقتك',
  'All {n}': 'الكل ({n})',
  Review: 'مراجعة',
  'Nothing is waiting for you.': 'لا شيء بانتظارك.',
  'Pipeline by stage': 'الفرص حسب المرحلة',
  'Receivables ageing': 'أعمار المستحقات',
  '{value} outstanding': '{value} مستحقة',
  Current: 'حالية',
  '1–30 days': '١–٣٠ يومًا',
  '31–60 days': '٣١–٦٠ يومًا',
  '61–90 days': '٦١–٩٠ يومًا',
  'Over 90 days': 'أكثر من ٩٠ يومًا',
  'Controls needing attention': 'ضوابط تحتاج إلى متابعة',
  'All controls are clear.': 'جميع الضوابط سليمة.',
  'No data yet.': 'لا توجد بيانات بعد.',
  Lead: 'محتملة',
  Qualified: 'مؤهلة',
  Proposal: 'عرض مقدّم',
  Negotiation: 'تفاوض',
  'Won (90 days)': 'فوز (٩٠ يومًا)',
  'Waiting {age}': 'بانتظار منذ {age}',
  'from {name}': 'من {name}',

  'Blocking duty conflicts: {n}': 'تعارضات مهام مانعة: {n}',
  'Users hold roles that should be split': 'مستخدمون يجمعون أدوارًا يجب فصلها',
  'Duty conflicts to review: {n}': 'تعارضات مهام للمراجعة: {n}',
  'Warnings or approved exceptions': 'تحذيرات أو استثناءات معتمدة',
  'Instruments due for calibration: {n}': 'أجهزة مستحقة المعايرة: {n}',
  'Within 7 days or overdue': 'خلال ٧ أيام أو متأخرة',
  'Service tickets past SLA: {n}': 'تذاكر تجاوزت مستوى الخدمة: {n}',
  'Response or resolution time missed': 'تجاوز وقت الاستجابة أو الحل',
  'Late purchase orders: {n}': 'أوامر شراء متأخرة: {n}',
  'Past the expected delivery date': 'تجاوزت تاريخ التسليم المتوقع',
  'vs last month': 'مقارنة بالشهر الماضي',
  '{n} bills': '{n} فاتورة',
  '{n} past SLA': '{n} تجاوزت مستوى الخدمة',
  'All within SLA': 'جميعها ضمن مستوى الخدمة',
  '{n} overdue': '{n} متأخرة',
  'None overdue': 'لا يوجد متأخر',
  'Including onboarding and notice': 'بما يشمل التعيين وفترة الإشعار',

  // Approval trail
  'Approval trail': 'مسار الموافقة',
  Submitted: 'مُقدَّم',
  'Waiting for': 'بانتظار',
  approved: 'تمت الموافقة',
  rejected: 'مرفوض',
  returned: 'أُعيد',
  pending: 'قيد الانتظار',
  waiting: 'لاحقًا',
  skipped: 'تم تخطيه',
  'Control checks': 'فحوص الرقابة',
  'Bound to revision {rev}: editing price, quantity or terms starts approval again.':
    'مرتبطة بالمراجعة {rev}: تعديل السعر أو الكمية أو الشروط يعيد الموافقة من البداية.',
  'One person approves one level only.': 'لا يوافق الشخص الواحد إلا على مستوى واحد.',
  'Every action is written to the audit trail.': 'كل إجراء يُسجَّل في سجل التدقيق.',
  'Due {when}': 'مستحق {when}',

  // Home brief, back links, quotation summary
  Customer: 'العميل',
  Project: 'المشروع',
  Opportunity: 'الفرصة',
  '{n} options, incl. VAT': '{n} خيارات، شاملة الضريبة',
  'Total incl. VAT': 'الإجمالي شامل الضريبة',
  Margin: 'الهامش',
  'Valid until': 'صالح حتى',
  Expired: 'منتهي',
  'up to': 'حتى',
  'Needs attention': 'يحتاج إلى متابعة',
  Open: 'فتح',
  Chase: 'متابعة',
  Reorder: 'إعادة الطلب',
  '1 approval is waiting for you.': 'موافقة واحدة بانتظارك.',
  '{n} approvals are waiting for you.': '{n} موافقات بانتظارك.',
  '1 invoice is past due, {value}.': 'فاتورة واحدة تجاوزت تاريخ الاستحقاق، {value}.',
  '{n} invoices are past due, {value} in total.':
    '{n} فواتير تجاوزت تاريخ الاستحقاق، بإجمالي {value}.',
  '1 quotation worth {value} is awaiting approval.': 'عرض سعر واحد بقيمة {value} بانتظار الموافقة.',
  '{n} quotations worth {value} are awaiting approval.':
    '{n} عروض أسعار بقيمة {value} بانتظار الموافقة.',
  '1 purchase order is past its delivery date.': 'أمر شراء واحد تجاوز تاريخ التسليم.',
  '{n} purchase orders are past their delivery date.': '{n} أوامر شراء تجاوزت تاريخ التسليم.',
  '1 service ticket is past its SLA.': 'تذكرة خدمة واحدة تجاوزت مستوى الخدمة.',
  '{n} service tickets are past their SLA.': '{n} تذاكر خدمة تجاوزت مستوى الخدمة.',
  '1 stock item is below its reorder level.': 'صنف واحد دون حد إعادة الطلب.',
  '{n} stock items are below their reorder level.': '{n} أصناف دون حد إعادة الطلب.',
  'Open pipeline: 1 opportunity worth {value}, {weighted} weighted.':
    'الفرص المفتوحة: فرصة واحدة بقيمة {value}، والمرجّح {weighted}.',
  'Open pipeline: {n} opportunities worth {value}, {weighted} weighted.':
    'الفرص المفتوحة: {n} فرص بقيمة {value}، والمرجّح {weighted}.',
  '1 thing needs attention today.': 'أمر واحد يحتاج إلى متابعتك اليوم.',
  '{n} things need attention today.': '{n} أمور تحتاج إلى متابعتك اليوم.',
  'Nothing needs you right now.': 'لا شيء يحتاج إليك الآن.',
  'See all {n} in Needs attention': 'عرض الكل ({n}) في «يحتاج إلى متابعة»',
  // Quality (ISO 9001)
  Quality: 'الجودة',
  'Nonconformances (NCR)': 'حالات عدم المطابقة',
  'Corrective actions (CAPA)': 'الإجراءات التصحيحية',
  'Controlled documents': 'الوثائق المضبوطة',
  Audits: 'التدقيق',
  Certificates: 'الشهادات',
  'Supplier evaluation': 'تقييم الموردين',
  'Report a nonconformance': 'الإبلاغ عن عدم مطابقة',
  'Open NCRs': 'حالات عدم مطابقة مفتوحة',
  'Open CAPAs': 'إجراءات تصحيحية مفتوحة',
  'Documents in force': 'الوثائق السارية',
  'Approved suppliers': 'الموردون المعتمدون',
  'Audits in 30 days': 'تدقيقات خلال 30 يومًا',
  Instruments: 'أجهزة القياس',
  'Cost of poor quality this year': 'تكلفة ضعف الجودة هذا العام',
  'Nonconformance reports': 'تقارير عدم المطابقة',
  'Corrective and preventive actions': 'الإجراءات التصحيحية والوقائية',
  'Audit programme': 'برنامج التدقيق',
  'Send to Quality': 'إرسال إلى الجودة',
  'Send for approval': 'إرسال للاعتماد',
  'Raise CAPA': 'فتح إجراء تصحيحي',
  'Close NCR': 'إغلاق حالة عدم المطابقة',
  'Root cause': 'السبب الجذري',
  Disposition: 'القرار',
  Severity: 'الخطورة',
  'Revision history': 'سجل الإصدارات',
  'Plan an audit': 'تخطيط تدقيق',
  'New certificate': 'شهادة جديدة',
  'Quality settings': 'إعدادات الجودة',
  'Not yet evaluated by Quality': 'لم يُقيَّم من قسم الجودة بعد',
  'Disapproved by Quality': 'مرفوض من قسم الجودة',
  'Conditionally approved by Quality: check the evaluation conditions':
    'معتمد بشروط من قسم الجودة: راجع شروط التقييم',
};

/** Translate English UI text, filling {placeholders}. */
export function t(en: string, vars?: Record<string, string | number>): string {
  let s = lang === 'ar' ? (AR[en] ?? en) : en;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
}
