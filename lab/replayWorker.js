import { replay } from './replay.js';
import { comparePdr } from './pdrReplay.js';
import { MAX_BYTES } from './tape.js';

self.onmessage=async ({data})=>{
  const file = data.file ?? data;
  try {
    if (file.size>MAX_BYTES) throw Error('حجم فایل بیش از ۶۴ مگابایت است.');
    const report=JSON.parse(await file.text());
    self.postMessage({result:data.pdr ? comparePdr(report) : replay(report)});
  } catch (e) {
    self.postMessage({error:e instanceof SyntaxError?'فایل JSON خوانده نشد.':e.message});
  }
};
