import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { FiX, FiFlag, FiMapPin, FiCrosshair, FiAlertCircle } from 'react-icons/fi';
import { floorLabel, getPointFloor } from '../../utils/floors';
import '../../styles/NavigationDecision.css';

const labels = {
  fa: {
    shared: 'مقصد دریافتی', unnamed: 'موقعیت ارسالی', destination: 'مقصد', origin: 'مبدأ انتخابی',
    replace: ['مبدأ مسیر عوض شود؟', 'می‌خواهید مسیر از محل فعلی شما شروع شود؟', 'استفاده از محل فعلی من', 'حفظ مبدأ فعلی'],
    pending: ['در حال دریافت موقعیت…', 'تا دریافت موقعیت دقیق، مبدأ فعلی حفظ می‌شود.', 'انصراف'],
    failure: ['موقعیت دقیق پیدا نشد', 'مبدأ مسیر تغییر نکرد.', 'تلاش دوباره', 'حفظ مبدأ فعلی'],
    denied: ['دسترسی به موقعیت بسته است', 'برای استفاده از محل فعلی، دسترسی به موقعیت را در تنظیمات مرورگر فعال کنید. مبدأ مسیر تغییر نکرد.', 'حفظ مبدأ فعلی', 'انتخاب مبدأ دیگر'],
    start: ['تأیید موقعیت شروع', 'آیا اکنون در نقطهٔ مشخص\u200cشده روی نقشه هستید؟', 'تأیید و شروع مسیریابی', 'تغییر مبدأ', 'فقط مشاهدهٔ مسیر'],
    arrival: ['به محدودهٔ مقصد نزدیک شده‌اید', 'موقعیت شما تخمینی است. آیا به مقصد رسیده‌اید؟', 'رسیده‌ام', 'هنوز نرسیده‌ام', 'اصلاح موقعیت با QR'], close: 'بستن'
  },
  en: {
    shared: 'Shared destination', unnamed: 'Shared location', destination: 'Destination', origin: 'Selected start',
    replace: ['Change the starting point?', 'Start from your current location?', 'Use my location', 'Keep current start'],
    pending: ['Locating you…', 'Your starting point is kept until a reliable fix is available.', 'Cancel'],
    failure: ['No accurate location found', 'Your starting point has not changed.', 'Retry', 'Keep current start'],
    denied: ['Location access blocked', 'Allow location in your browser settings. Your starting point has not changed.', 'Keep current start', 'Choose another start'],
    start: ['Confirm starting point', 'Are you at the point marked on the map?', 'Confirm and start navigation', 'Change start', 'Preview only'],
    arrival: ['You are near the destination', 'Your position is estimated. Have you arrived?', 'I have arrived', 'Not yet', 'Correct with QR'], close: 'Close'
  },
  ar: {
    shared: 'الوجهة المشتركة', unnamed: 'الموقع المرسل', destination: 'الوجهة', origin: 'نقطة البداية',
    replace: ['تغيير نقطة البداية؟', 'هل تريد البدء من موقعك الحالي؟', 'استخدام موقعي', 'إبقاء نقطة البداية'],
    pending: ['جارٍ تحديد موقعك…', 'لن تتغير نقطة البداية حتى نحصل على موقع دقيق.', 'إلغاء'],
    failure: ['تعذر تحديد موقع دقيق', 'لم تتغير نقطة البداية.', 'إعادة المحاولة', 'إبقاء نقطة البداية'],
    denied: ['الوصول إلى الموقع محظور', 'فعّل الموقع في إعدادات المتصفح. لم تتغير نقطة البداية.', 'إبقاء نقطة البداية', 'تغيير نقطة البداية'],
    start: ['تأكيد نقطة البداية', 'هل أنت الآن عند النقطة المحددة على الخريطة؟', 'تأكيد وبدء الملاحة', 'تغيير نقطة البداية', 'معاينة فقط'],
    arrival: ['اقتربت من الوجهة', 'موقعك تقديري. هل وصلت؟', 'وصلت', 'لم أصل بعد', 'تصحيح الموقع باستخدام QR'], close: 'إغلاق'
  },
  ur: {
    shared: 'مشترکہ منزل', unnamed: 'بھیجا گیا مقام', destination: 'منزل', origin: 'ابتدائی مقام',
    replace: ['ابتدائی مقام بدلیں؟', 'اپنے موجودہ مقام سے شروع کریں؟', 'میرا مقام استعمال کریں', 'پہلا مقام برقرار رکھیں'],
    pending: ['مقام تلاش ہو رہا ہے…', 'درست مقام ملنے تک ابتدائی مقام تبدیل نہیں ہوگا۔', 'منسوخ کریں'],
    failure: ['درست مقام نہیں ملا', 'ابتدائی مقام تبدیل نہیں ہوا۔', 'دوبارہ کوشش کریں', 'پہلا مقام برقرار رکھیں'],
    denied: ['مقام تک رسائی بند ہے', 'براؤزر کی ترتیبات میں مقام کی اجازت دیں۔ ابتدائی مقام تبدیل نہیں ہوا۔', 'پہلا مقام برقرار رکھیں', 'دوسرا مقام منتخب کریں'],
    start: ['ابتدائی مقام کی تصدیق', 'کیا آپ اس وقت نقشے پر دکھائے گئے مقام پر ہیں؟', 'تصدیق کریں اور راستہ شروع کریں', 'ابتدائی مقام بدلیں', 'صرف راستہ دیکھیں'],
    arrival: ['آپ منزل کے قریب ہیں', 'مقام تخمینی ہے۔ کیا آپ پہنچ گئے؟', 'پہنچ گیا ہوں', 'ابھی نہیں', 'QR سے مقام درست کریں'], close: 'بند کریں'
  }
};

function PointName({ point, language, fallback }) {
  const floor = getPointFloor(point);
  return <b><bdi>{point?.name?.trim() || fallback}</bdi>{floor !== null && ' · ' + floorLabel(floor, language)}</b>;
}

export function DestinationSummary({ point, language }) {
  const t = labels[language] || labels.fa;
  return <div className="nav-destination-summary"><FiMapPin aria-hidden="true" />
    <div><small>{point.source === 'shared_location' ? t.shared : t.destination}</small>
      <PointName point={point} language={language} fallback={t.unnamed} /></div>
  </div>;
}

export default function NavigationDecision({ kind, point, language, onHeight, onDismiss, onPrimary, onSecondary, onExtra }) {
  const ref = useRef(null);
  const close = useRef(onDismiss);
  close.current = onDismiss;
  useEffect(() => {
    const node = ref.current;
    node.showModal();
    const observer = onHeight && new ResizeObserver(() => onHeight(node.offsetHeight));
    observer?.observe(node);
    // Android Back closes the decision, without abandoning the underlying trip.
    const watcher = typeof window.CloseWatcher === 'function' ? new window.CloseWatcher() : null;
    if (watcher) watcher.onclose = () => close.current();
    return () => { observer?.disconnect(); watcher?.destroy(); node.close(); };
  }, [onHeight]);
  const t = labels[language] || labels.fa;
  const [title, body, primary, secondary, extra] = t[kind];
  const Icon = ({ start: FiMapPin, arrival: FiFlag, denied: FiAlertCircle, failure: FiAlertCircle })[kind] || FiCrosshair;
  return createPortal(<dialog className="nav-decision" data-kind={kind} dir={language === 'en' ? 'ltr' : 'rtl'}
    lang={language} ref={ref} aria-labelledby="nav-decision-title" aria-describedby="nav-decision-description"
    onCancel={event => { event.preventDefault(); onDismiss(); }}
    onClick={event => { event.stopPropagation(); if (event.target === ref.current) onDismiss(); }}>
    <div className="nav-decision-body">
      <div className="nav-decision-head"><span><Icon aria-hidden="true" /></span>
        <strong id="nav-decision-title">{title}</strong>
        <button type="button" aria-label={t.close} onClick={onDismiss}><FiX /></button>
      </div>
      <div id="nav-decision-description" aria-live="polite">
        {!['pending','denied'].includes(kind) && <PointName point={point} language={language} fallback={kind === 'arrival' ? t.destination : t.origin} />}
        {body}
      </div>
      <button type="button" className="nav-primary" onClick={onPrimary}>{primary}</button>
      {secondary && <button type="button" className="nav-secondary" onClick={onSecondary || onDismiss}>{secondary}</button>}
      {extra && <button type="button" className="nav-extra" onClick={onExtra || onDismiss}>{extra}</button>}
    </div>
  </dialog>, document.body);
}
