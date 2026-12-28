import { createStepReader, prepare, sameTrip } from './pdrInput.js';

// One worker per lab journey. Its output is diagnostic and never feeds back
// into the sensors, routing decisions, or the input tape.
export function observePdr(tape, report, createWorker = () =>
  new Worker(new URL('./livePdrWorker.js', import.meta.url), {type:'module'})) {
  let worker, readStep, previousSnapshot, previousLayout;
  const stop = message => {
    if (message) report.error = message;
    worker?.terminate();
    worker = null;
  };

  function observe() {
    if (report.error) return;
    if (tape.error) return stop(tape.error);
    try {
      const frame = tape.frames.at(-1);
      if (!readStep) {
        const {route, settings, floor} = prepare(tape);
        const policy = {...settings.policy, gps_enabled:false};
        readStep = createStepReader(policy);
        worker = createWorker();
        worker.onerror = () => stop('اجرای موازی تخمین موقعیت متوقف شد.');
        worker.onmessage = ({data}) => {
          if (data.error) return stop(data.error);
          report.rows.push(data);
        };
        worker.postMessage({route, floor, policy, options:settings.options});
      } else if (!sameTrip(tape.frames[0],frame)) {
        return stop('مسیر، طبقه یا تنظیمات در طول آزمایش تغییر کرد.');
      }
      const step = readStep(frame,tape.frames.length);
      if (!step) return;
      const message = {step};
      // A replacement snapshot can revoke a grant even on the same layout.
      if (step.snapshot !== previousSnapshot) {
        previousSnapshot = step.snapshot;
        const snapshot = tape.snapshots[step.snapshot];
        message.snapshot = snapshot ?? null;
        if (snapshot && snapshot.layout !== previousLayout) {
          previousLayout = snapshot.layout;
          message.layout = tape.layouts[snapshot.layout];
        }
      }
      worker.postMessage(message);
      report.submitted++;
    } catch (error) {
      stop(error.message);
    }
  }

  return {observe, stop};
}
