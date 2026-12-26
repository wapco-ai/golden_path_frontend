import { ParticlePdr } from './particlePdr.js';
import { restoreSnapshot } from './replay.js';

let filter, layout, areas;
self.onmessage = ({data}) => {
  try {
    if (data.route) {
      filter = new ParticlePdr(data.route, data.floor, data.policy);
      return;
    }
    const {step, snapshot} = data;
    if (data.layout) layout = data.layout;
    if (snapshot !== undefined) {
      if (snapshot && snapshot.floor !== filter.floor) throw Error('هندسهٔ طبقه تغییر کرد.');
      areas = snapshot ? restoreSnapshot({...snapshot,layout:0}, [layout]) : null;
    }
    if (step.heading === null) {
      self.postMessage({frame:step.frame, skipped:true});
      return;
    }
    const {estimate, ...particle} = filter.step({...step, areas});
    self.postMessage({frame:step.frame, estimate, particle});
  } catch (error) {
    self.postMessage({error:error.message});
    self.close();
  }
};
