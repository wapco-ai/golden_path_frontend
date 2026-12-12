import { useEffect, useRef, useState } from 'react';
import { useIntl } from 'react-intl';
import '../../styles/RngTrackingNotice.css';

const DISPLAY_MS = 4000;
const messages = {
  fa: {
    direction: ['جهت حرکت مشخص نیست'],
    reverse: ['جهت حرکت با مسیر هماهنگ نیست', 'جهت مسیر را بررسی کنید یا QR را اسکن کنید.'],
    dr: ['دقت GPS فعلاً کافی نیست', 'موقعیت شما با قدم‌ها و قطب‌نما تخمین زده می‌شود.'],
    waiting: ['موقعیت فعلی قابل‌تخمین نیست', 'نشانگر روی آخرین موقعیت می‌ماند.'],
    gps: ['ردیابی با GPS دوباره فعال شد']
  },
  en: {
    direction: ['Direction unavailable'],
    reverse: ['You are facing away from the route', 'Check your direction or scan a QR code.'],
    dr: ['GPS accuracy is low', 'Your position is estimated using your steps and compass.'],
    waiting: ['Waiting for a reliable position', 'The marker stays at the last known position.'],
    gps: ['GPS tracking has resumed']
  },
  ar: {
    direction: ['اتجاه الحركة غير معروف'],
    reverse: ['اتجاه الحركة لا يطابق المسار', 'تحقق من الاتجاه أو امسح رمز QR.'],
    dr: ['دقة GPS منخفضة حاليًا', 'يُقدَّر موقعك باستخدام خطواتك والبوصلة.'],
    waiting: ['بانتظار موقع موثوق', 'تبقى العلامة عند آخر موقع معروف.'],
    gps: ['استؤنف التتبع عبر GPS']
  },
  ur: {
    direction: ['سمت واضح نہیں'],
    reverse: ['سمت راستے کے مطابق نہیں ہے', 'سمت دیکھیں یا QR اسکین کریں۔'],
    dr: ['GPS کی درستگی فی الحال کم ہے', 'قدموں اور قطب نما سے آپ کے مقام کا اندازہ لگایا جا رہا ہے۔'],
    waiting: ['قابلِ اعتماد مقام کا انتظار ہے', 'نشان آخری معلوم مقام پر رہے گا۔'],
    gps: ['GPS ٹریکنگ دوبارہ شروع ہو گئی ہے']
  }
};
export default function RngTrackingNotice({ source, language, hidden }) {
  const intl = useIntl();
  const previous = useRef(null);
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    const old = previous.current;
    previous.current = source;
    if (!source || (source === 'gps' && !old)) {
      setNotice(null);
      return;
    }
    if (old === source) return;
    setNotice(source);
  }, [source]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), DISPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const copy = messages[language] ?? messages.en;
  const text = notice === 'permission'
    ? [intl.formatMessage({ id: 'rngLocationPermissionMissing' })]
    : notice === 'direction' ? [copy.direction[0], copy.waiting[1]] : copy[notice];
  return (
    <div className="rng-tracking-notice-region" role="status" aria-atomic="true">
      {text && !hidden && (
        <div key={notice} className="rng-tracking-notice" data-source={notice}>
          <span className="rng-tracking-notice-icon" aria-hidden="true">{notice === 'gps' ? '✓' : null}</span>
          <div>
            <div className="rng-tracking-notice-title">{text[0]}</div>
            {text[1] && <div>{text[1]}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
