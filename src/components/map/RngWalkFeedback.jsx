import { useEffect, useRef } from 'react';
import { BiCheck, BiChevronLeft, BiChevronRight, BiCurrentLocation, BiError, BiMap, BiQrScan, BiRevision, BiX } from 'react-icons/bi';
import { IoFootsteps } from 'react-icons/io5';
import '../../styles/RngWalkFeedback.css';

export const walkLabels = {
  fa: {
    title: 'راهنمای حرم', gps: 'موقعیت دقیق', dr: 'تخمین با قدم‌ها', rerouting: 'در حال اصلاح مسیر',
    updated: 'مسیر اصلاح شد', confirmed: 'مسیر تأیید شد', failed: 'اصلاح مسیر انجام نشد',
    low: 'دقت موقعیت کم شده است', prompt: 'مسیر فعلی را تأیید می‌کنید؟', confirm: 'تأیید مسیر و ادامه',
    correct: 'اصلاح موقعیت', choose: 'موقعیت خود را مشخص کنید', locate: 'دریافت موقعیت با GPS',
    qr: 'اسکن QR', map: 'انتخاب روی نقشه', pick: 'نقشه را زیر نشانگر جابه‌جا کنید',
    use: 'تأیید موقعیت', back: 'بازگشت', location: 'موقعیت دقیق دریافت نشد. دوباره تلاش کنید یا روش دیگری را انتخاب کنید.'
  },
  en: {
    title: 'Shrine Guide', gps: 'Precise location', dr: 'Estimated from steps', rerouting: 'Rerouting',
    updated: 'Route updated', confirmed: 'Route confirmed', failed: 'Could not update the route',
    low: 'Location accuracy has decreased', prompt: 'Is the current route correct?', confirm: 'Confirm and continue',
    correct: 'Correct location', choose: 'Choose your current location', locate: 'Use GPS',
    qr: 'Scan QR', map: 'Choose on map', pick: 'Move the map under the pin',
    use: 'Confirm location', back: 'Back', location: 'No precise fix. Try again or choose another method.'
  },
  ar: {
    title: 'دليل الحرم', gps: 'موقع دقيق', dr: 'تقدير بالخطوات', rerouting: 'جارٍ تحديث المسار',
    updated: 'تم تحديث المسار', confirmed: 'تم تأكيد المسار', failed: 'تعذر تحديث المسار',
    low: 'انخفضت دقة الموقع', prompt: 'هل تؤكد المسار الحالي؟', confirm: 'تأكيد المسار والمتابعة',
    correct: 'تصحيح الموقع', choose: 'حدد موقعك الحالي', locate: 'تحديد الموقع باستخدام GPS',
    qr: 'مسح رمز QR', map: 'اختيار من الخريطة', pick: 'حرّك الخريطة تحت العلامة',
    use: 'تأكيد الموقع', back: 'رجوع', location: 'تعذر تحديد موقع دقيق. حاول مجددًا أو اختر طريقة أخرى.'
  },
  ur: {
    title: 'رہنمائے حرم', gps: 'درست مقام', dr: 'قدموں سے تخمینہ', rerouting: 'راستہ بدل رہا ہے',
    updated: 'راستہ بدل گیا', confirmed: 'راستے کی تصدیق ہوگئی', failed: 'راستہ تبدیل نہیں ہو سکا',
    low: 'مقام کی درستگی کم ہو گئی ہے', prompt: 'موجودہ راستہ درست ہے؟', confirm: 'تصدیق کریں اور آگے بڑھیں',
    correct: 'مقام درست کریں', choose: 'موجودہ مقام منتخب کریں', locate: 'GPS سے مقام حاصل کریں',
    qr: 'QR اسکین کریں', map: 'نقشے پر منتخب کریں', pick: 'نقشے کو نشان کے نیچے حرکت دیں',
    use: 'مقام کی تصدیق کریں', back: 'واپس', location: 'درست مقام نہیں ملا۔ دوبارہ کوشش کریں یا دوسرا طریقہ منتخب کریں۔'
  }
};

const icons = { gps: BiCurrentLocation, dr: IoFootsteps, rerouting: BiRevision,
  updated: BiCheck, confirmed: BiCheck, failed: BiError };

export function RngWalkPill({ source, labels, hidden }) {
  const Icon = icons[source];
  return !hidden && Icon ? (
    <div key={source} className="rng-walk-pill" role="status" data-source={source}>
      <Icon aria-hidden="true" size={21} />{labels[source]}
    </div>
  ) : null;
}

export function RngProgressBar({ label }) {
  return <div className="rng-progress-bar"><BiMap aria-hidden="true" size={23} />{label}<span /></div>;
}

export function RngCorrectionSheet({ phase, labels, busy, error, onChange, onConfirm, onCorrect, onScan }) {
  const host = useRef(null);
  const Chevron = labels === walkLabels.en ? BiChevronRight : BiChevronLeft;
  useEffect(() => {
    const previous = document.activeElement;
    host.current?.querySelector('button')?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, [phase]);
  return (
    <section ref={host} className="rng-walk-sheet" data-phase={phase} role="dialog"
      aria-labelledby="rng-review-question" aria-busy={busy}
      onKeyDown={e => {
        if (e.key === 'Escape' && phase !== 'confirm') onChange(phase === 'map' ? 'choices' : 'confirm');
      }}>
      <div className="rng-sheet-grip" />
      {phase === 'confirm' && <>
        <div className="rng-low-accuracy"><BiError size={22} />{labels.low}</div>
        <h2 id="rng-review-question">{labels.prompt}</h2>
        <button type="button" className="rng-sheet-main" onClick={onConfirm}><BiCheck size={26} />{labels.confirm}</button>
        <button type="button" className="rng-sheet-secondary" onClick={() => onChange('choices')}>
          <BiCurrentLocation size={21} />{labels.correct}
        </button>
      </>}
      {phase === 'choices' && <>
        <div className="rng-sheet-heading">
          <BiMap size={26} />
          <h2 id="rng-review-question">{labels.correct}</h2>
          <button type="button" className="rng-sheet-close" aria-label={labels.back} onClick={() => onChange('confirm')}><BiX size={25} /></button>
        </div>
        <p>{labels.choose}</p>
        <button type="button" data-method="gps" disabled={busy} onClick={() => onCorrect('gps')}>
          <BiCurrentLocation size={23} />{labels.locate}<Chevron />
        </button>
        <button type="button" data-method="qr" disabled={busy} onClick={onScan}>
          <BiQrScan size={23} />{labels.qr}<Chevron />
        </button>
        <button type="button" data-method="map" disabled={busy} onClick={() => onChange('map')}>
          <BiMap size={23} />{labels.map}<Chevron />
        </button>
      </>}
      {phase === 'map' && <>
        <h2 id="rng-review-question">{labels.pick}</h2>
        <button type="button" className="rng-sheet-main" disabled={busy} onClick={() => onCorrect('manual')}>
          <BiCheck size={22} />{labels.use}
        </button>
        <button type="button" className="rng-sheet-secondary" onClick={() => onChange('choices')}>{labels.back}</button>
      </>}
      {busy && <progress aria-label={labels.correct} />}
      {error && <p role="alert">{labels[error]}</p>}
    </section>
  );
}
