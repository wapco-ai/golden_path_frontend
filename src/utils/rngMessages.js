import { activeRouteCoordinates } from './multifloorRoute.js';
import { getLineDistanceMeters, sliceLineByFraction } from './routeSegments.js';

// Accessible icon names and live arrival instructions.
export const rngMessages = {
  fa: { previewNext: 'پیش‌نمایش گام بعدی', next: 'نمایش گام بعدی در دمو', nextLive: 'رفتن به گام بعدی', approach: 'به مسیر تا مقصد ادامه دهید.', arrived: 'شما به مقصد رسیدید.',
    floorTransfer: 'در حال تغییر طبقه با پله‌برقی…',
    toward: '{distance} متر به سمت {name} حرکت کنید.', towardNoDistance: 'به سمت {name} حرکت کنید.',
    towardEnd: '{distance} متر تا انتهای مسیر ادامه دهید.', toEnd: 'تا انتهای مسیر ادامه دهید.' },
  en: { previewNext: 'Preview next step', next: 'Preview next demo step', nextLive: 'Go to the next step', approach: 'Continue along the route to your destination.', arrived: 'You have arrived at your destination.',
    floorTransfer: 'Changing floors on the escalator…',
    toward: 'Walk {distance} meters toward {name}.', towardNoDistance: 'Walk toward {name}.',
    towardEnd: 'Continue {distance} meters to the end of the route.', toEnd: 'Continue to the end of the route.' },
  ar: { previewNext: 'معاينة الخطوة التالية', next: 'معاينة الخطوة التجريبية التالية', nextLive: 'الانتقال إلى الخطوة التالية', approach: 'تابع المسار إلى وجهتك.', arrived: 'لقد وصلت إلى وجهتك.',
    floorTransfer: 'جارٍ الانتقال إلى الطابق التالي بالسلم المتحرك…',
    toward: 'سر {distance} مترًا باتجاه {name}.', towardNoDistance: 'سر باتجاه {name}.',
    towardEnd: 'تابع {distance} مترًا حتى نهاية المسار.', toEnd: 'تابع حتى نهاية المسار.' },
  ur: { previewNext: 'اگلا مرحلہ دیکھیں', next: 'ڈیمو کا اگلا مرحلہ دکھائیں', nextLive: 'اگلے مرحلے پر جائیں', approach: 'منزل تک راستے پر چلتے رہیں۔', arrived: 'آپ منزل پر پہنچ گئے ہیں۔',
    floorTransfer: 'برقی زینے سے منزل بدلی جا رہی ہے…',
    toward: '{name} کی طرف {distance} میٹر چلیں۔', towardNoDistance: '{name} کی طرف چلیں۔',
    towardEnd: 'راستے کے اختتام تک {distance} میٹر چلتے رہیں۔', toEnd: 'راستے کے اختتام تک چلتے رہیں۔' }
};

const fill = (template, values) => template.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const clean = value => typeof value === 'string' ? value.trim() : '';

export const withPreviewArrivalInstruction = (steps, intl, destinationName) => {
  const arrival = steps.at(-1);
  if (arrival?.type !== 'stepArriveDestination') return steps;
  const received = clean(arrival.instruction);
  if (received && received !== intl.formatMessage({ id: arrival.type }, { name: '' }).trim()) return steps;

  const name = clean(destinationName) || intl.formatMessage({ id: 'destination' }).trim();
  const instruction = intl.formatMessage({ id: arrival.type }, { name });
  return [...steps.slice(0, -1), { ...arrival, instruction }];
};

// context: { nearby, name, distance } for the terminal step. `name` is the requested
// destination, or the nearby endpoint's own label for a nearby route; `distance` is the
// already localized length of the final segment, or null when it is unknown.
export const liveStepInstruction = (step, messages, context = {}) => {
  if (step?.type !== 'stepArriveDestination') return step?.instruction;
  const name = clean(context.name);
  const distance = context.distance ?? null;
  if (name) return fill(distance === null ? messages.towardNoDistance : messages.toward, { name, distance });
  if (!context.nearby) return messages.approach;
  return distance !== null ? fill(messages.towardEnd, { distance }) : messages.toEnd;
};

// Length of the final walk. A multifloor arrival step has no length of its own, so
// measure the route geometry of the destination-floor walk segment: from the start of
// the preceding walk step in that segment (or the segment start) to the arrival point.
export const finalStepDistanceMeters = (geo, step, previousStep, liveRouteM) => {
  // A null live position is uncertain. Only previews use the original length.
  if (liveRouteM !== undefined) {
    if (!Number.isFinite(liveRouteM) || step?.type !== 'stepArriveDestination') return 0;
    const end = step.toM ?? step.routeM ?? 1;
    if (liveRouteM >= end || liveRouteM < 0 || end > 1) return 0;
    const line = activeRouteCoordinates(geo, step);
    return getLineDistanceMeters(line) * (end - liveRouteM);
  }
  if (geo?.properties?.multifloor === true) {
    const segment = (geo.properties.segments || []).find(item => item.kind === 'walk'
      && String(item.id) === String(step?.segmentId)
      && (step?.floor == null || Number(item.floor) === Number(step.floor)));
    const coordinates = segment?.geometry?.coordinates;
    const sameWalk = previousStep && previousStep.type !== 'stepChangeFloor'
      && previousStep.type !== 'stepArriveDestination'
      && String(previousStep.segmentId) === String(step?.segmentId)
      && (previousStep.floor == null || step?.floor == null || Number(previousStep.floor) === Number(step.floor));
    const from = sameWalk ? Number(previousStep.fromM ?? previousStep.routeM) : NaN;
    if (!Number.isFinite(from)) return getLineDistanceMeters(coordinates);
    return getLineDistanceMeters(sliceLineByFraction(coordinates, from, Number.isFinite(step?.routeM) ? step.routeM : 1));
  }
  return Number.isFinite(step?.distanceMeters) ? step.distanceMeters : getLineDistanceMeters(step?.coordinates);
};

export const rngPauseMessages = {
  fa: { fromStop: 'ادامه از محل توقف', restarting: 'در حال ادامهٔ مسیر…',
    sensorError: 'حسگر حرکت فعال نشد. دسترسی حسگر را بررسی کنید و دوباره تلاش کنید.',
    pause: 'توقف موقت', resume: 'ادامه مسیر',
    checking: 'در حال بررسی موقعیت…', location: 'موقعیت تازه در دسترس نیست. GPS را فعال کنید یا موقعیت را با QR اصلاح کنید.',
    failed: 'ادامه مسیر ممکن نشد. دوباره تلاش کنید یا موقعیت را با QR اصلاح کنید.' },
  en: { fromStop: 'Resume from the pause location', restarting: 'Resuming navigation…',
    sensorError: 'Motion sensor unavailable. Check sensor access and retry.',
    pause: 'Pause navigation', resume: 'Resume navigation',
    checking: 'Checking your location…', location: 'No fresh location. Enable GPS or correct your location with QR.',
    failed: 'Could not resume. Try again or correct your location with QR.' },
  ar: { fromStop: 'المتابعة من مكان التوقف', restarting: 'جارٍ استئناف الإرشاد…',
    sensorError: 'تعذّر تشغيل مستشعر الحركة. تحقّق من الإذن وحاول مجددًا.',
    pause: 'إيقاف مؤقت', resume: 'متابعة المسار',
    checking: 'جارٍ التحقق من الموقع…', location: 'الموقع الحديث غير متاح. فعّل GPS أو صحح موقعك برمز QR.',
    failed: 'تعذرت المتابعة. حاول مجددًا أو صحح موقعك برمز QR.' },
  ur: { fromStop: 'رکنے کی جگہ سے جاری رکھیں', restarting: 'رہنمائی دوبارہ شروع ہو رہی ہے…',
    sensorError: 'حرکت کا سینسر شروع نہیں ہوا۔ اجازت چیک کریں اور دوبارہ کوشش کریں۔',
    pause: 'عارضی توقف', resume: 'راستہ جاری رکھیں',
    checking: 'مقام کی جانچ جاری ہے…', location: 'تازہ مقام دستیاب نہیں۔ GPS فعال کریں یا QR سے مقام درست کریں۔',
    failed: 'راستہ جاری نہیں ہو سکا۔ دوبارہ کوشش کریں یا QR سے مقام درست کریں۔' }
};

export const rngQrMessages = {
  fa: {
    scan: 'اصلاح مسیر با QR', distanceWarningLabel: 'نمایش هشدار فاصله از مسیر',
    distanceWarning: 'فاصله از مسیر زیاد است. QR نزدیک را اسکن کنید.',
    loading: 'در حال محاسبهٔ مسیر از موقعیت جدید…',
    invalid: 'این کد QR برای مسیریابی ثبت نشده یا غیرفعال است.', floor: 'طبقهٔ این کد QR مشخص نیست.',
    camera: 'دوربین باز نشد. دسترسی دوربین را بررسی کنید.', noRoute: 'از این موقعیت مسیری به مقصد پیدا نشد.',
    connection: 'به‌روزرسانی مسیر ناموفق بود. اتصال اینترنت را بررسی کنید.',
    retry: 'تلاش دوباره', continue: 'ادامهٔ مسیر فعلی', updated: 'مسیر از {place} به‌روز شد.'
  },
  en: {
    scan: 'Correct route with QR', distanceWarningLabel: 'Show route distance warning',
    distanceWarning: 'You may be off route. Scan a nearby QR to correct.',
    loading: 'Calculating the route from your new location…',
    invalid: 'This QR code is inactive or unregistered for routing.', floor: 'The floor for this QR code is unknown.',
    camera: 'Could not open the camera. Check camera permissions.', noRoute: 'No route to your destination was found from this location.',
    connection: 'Could not update the route. Check your internet connection.',
    retry: 'Try again', continue: 'Continue current route', updated: 'Route updated from {place}.'
  },
  ar: {
    scan: 'تصحيح المسار برمز QR', distanceWarningLabel: 'عرض تنبيه البعد عن المسار',
    distanceWarning: 'قد تكون بعيدًا عن المسار. امسح رمز QR قريبًا للتصحيح.',
    loading: 'جارٍ حساب المسار من موقعك الجديد…',
    invalid: 'رمز QR غير نشط أو غير مسجل للملاحة.', floor: 'طابق رمز QR غير معروف.',
    camera: 'تعذر فتح الكاميرا. تحقق من إذن الوصول إليها.', noRoute: 'تعذر العثور على مسار إلى وجهتك من هذا الموقع.',
    connection: 'تعذر تحديث المسار. تحقق من اتصال الإنترنت.',
    retry: 'إعادة المحاولة', continue: 'متابعة المسار الحالي', updated: 'تم تحديث المسار من {place}.'
  },
  ur: {
    scan: 'QR سے راستہ درست کریں', distanceWarningLabel: 'راستے سے فاصلے کا انتباہ دکھائیں',
    distanceWarning: 'آپ راستے سے دور ہو سکتے ہیں۔ درستگی کے لیے قریبی QR اسکین کریں۔',
    loading: 'نئی جگہ سے راستہ تلاش کیا جا رہا ہے…',
    invalid: 'یہ QR کوڈ غیر فعال ہے یا راستے کے لیے رجسٹرڈ نہیں ہے۔', floor: 'اس QR کوڈ کی منزل معلوم نہیں۔',
    camera: 'کیمرہ نہیں کھلا۔ کیمرے کی اجازت چیک کریں۔', noRoute: 'اس جگہ سے منزل تک کوئی راستہ نہیں ملا۔',
    connection: 'راستہ اپ ڈیٹ نہیں ہوا۔ انٹرنیٹ کنکشن چیک کریں۔',
    retry: 'دوبارہ کوشش کریں', continue: 'موجودہ راستہ جاری رکھیں', updated: '{place} سے راستہ اپ ڈیٹ ہو گیا۔'
  }
};

// Readiness covers geometry only; door permissions and recalculation remain online.
export const rngGeometryMessages = {
  fa: {
    preparing: 'در حال آماده‌سازی اطلاعات مسیر',
    ready: 'اطلاعات مسیر آماده است',
    limited: 'آماده‌سازی اطلاعات مسیر کامل نشده است',
    limitedHint: 'می‌توانید منتظر بمانید یا با محدودیت شروع کنید. بدون اطلاعات مسیر ممکن است راهنمایی دقیق نباشد یا متوقف شود. عبور از درب‌ها و مسیریابی مجدد به اینترنت نیاز دارد.',
    readyHint: 'عبور از درب‌ها و مسیریابی مجدد همچنان به اینترنت نیاز دارد. با تغییر مسیر، اطلاعات دوباره آماده می‌شود.',
    liveHint: 'راهنمایی محدود است؛ عبور از درب‌ها بدون مجوز معتبر ممکن نیست.',
    startLimited: 'شروع با محدودیت'
  },
  en: {
    preparing: 'Preparing route information',
    ready: 'Route information is ready',
    limited: 'Route preparation is incomplete',
    limitedHint: 'Wait or start with limitations. Without route information, guidance may be inaccurate or stop. Door access and recalculation require internet.',
    readyHint: 'Door access and recalculation still require internet. Route changes require preparation again.',
    liveHint: 'Guidance is limited; doors require valid access permission.',
    startLimited: 'Start with limitations'
  },
  ar: {
    preparing: 'جارٍ تجهيز معلومات المسار',
    ready: 'معلومات المسار جاهزة',
    limited: 'لم يكتمل تجهيز معلومات المسار',
    limitedHint: 'يمكنك الانتظار أو البدء بقيود. قد تتوقف الإرشادات دون معلومات المسار. عبور الأبواب وإعادة حساب المسار يتطلبان الإنترنت.',
    readyHint: 'عبور الأبواب وإعادة حساب المسار يتطلبان الإنترنت. تغيير المسار يتطلب تجهيزًا جديدًا.',
    liveHint: 'الإرشادات محدودة، ولا يمكن عبور الأبواب دون إذن صالح.',
    startLimited: 'البدء بقيود'
  },
  ur: {
    preparing: 'راستے کی معلومات تیار ہو رہی ہیں',
    ready: 'راستے کی معلومات تیار ہیں',
    limited: 'راستے کی معلومات مکمل تیار نہیں ہیں',
    limitedHint: 'انتظار کریں یا محدود رہنمائی کے ساتھ شروع کریں۔ راستے کی معلومات کے بغیر رہنمائی بند ہو سکتی ہے۔ دروازوں اور نئے راستے کے لیے انٹرنیٹ درکار ہے۔',
    readyHint: 'دروازوں سے گزرنے اور نیا راستہ بنانے کے لیے انٹرنیٹ درکار ہے۔ راستہ بدلنے پر دوبارہ تیاری ہوگی۔',
    liveHint: 'رہنمائی محدود ہے؛ دروازوں سے گزرنے کے لیے درست اجازت درکار ہے۔',
    startLimited: 'محدود رہنمائی کے ساتھ شروع کریں'
  }
};
