import { replay } from './replay.js';
import { comparePdr } from './pdrReplay.js';
import { MAX_BYTES } from './tape.js';

self.onmessage=async ({data})=>{
  const file = data.file ?? data;
  try {
    if (file.size>MAX_BYTES) throw Error('حجم فایل بیش از ۶۴ مگابایت است.');
    const report=JSON.parse(await file.text());
    const tape = report.replay ?? report;
    // A replacement route starts a new EKF episode with a non-zero pedometer.
    const changed = tape.engine === 'ekf' && tape.frames.some((f,i)=>i && f.start);
    self.postMessage({result:data.pdr && !changed ? comparePdr(report) : replay(report)});
  } catch (e) {
    self.postMessage({error:e instanceof SyntaxError?'فایل JSON خوانده نشد.':e.message});
  }
};
