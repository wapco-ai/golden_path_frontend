import { useEffect, useRef, useState } from 'react';
import '../../styles/RngTrackingNotice.css';

const DISPLAY_MS = 4000;
const messages = {
  fa: {
    dr: ['دقت GPS فعلاً کافی نیست', 'موقعیت شما با قدم‌ها و قطب‌نما تخمین زده می‌شود.'],
    waiting: ['موقعیت فعلی قابل‌تخمین نیست', 'نشانگر روی آخرین موقعیت می‌ماند.'],
    gps: ['ردیابی با GPS دوباره فعال شد']
  },
  en: {
    dr: ['GPS accuracy is low', 'Your position is estimated using your steps and compass.'],
    waiting: ['Waiting for a reliable position', 'The marker stays at the last known position.'],
    gps: ['GPS tracking has resumed']
  },
  ar: {
    dr: ['دقة GPS منخفضة حاليًا', 'يُقدَّر موقعك باستخدام خطواتك والبوصلة.'],
    waiting: ['بانتظار موقع موثوق', 'تبقى العلامة عند آخر موقع معروف.'],
    gps: ['استؤنف التتبع عبر GPS']
  },
  ur: {
    dr: ['GPS کی درستگی فی الحال کم ہے', 'قدموں اور قطب نما سے آپ کے مقام کا اندازہ لگایا جا رہا ہے۔'],
    waiting: ['قابلِ اعتماد مقام کا انتظار ہے', 'نشان آخری معلوم مقام پر رہے گا۔'],
    gps: ['GPS ٹریکنگ دوبارہ شروع ہو گئی ہے']
  }
};
export default function RngTrackingNotice({ source, language, hidden }) {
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
    const timer = window.setTimeout(() => setNotice(null), DISPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [source]);

  const text = notice ? (messages[language] ?? messages.en)[notice] : null;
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
