import { readPlan } from './replay.js';
import { record } from './recorder.js';

/** For the agent: tries its replay on the code as it is now, and says what the browser saw. */
const read = await readPlan(process.cwd());
if ('none' in read) {
  console.log(`No replay: ${read.none}`);
} else {
  try {
    const r = await record({ cwd: process.cwd(), secrets: [], plan: read.plan });
    if (r.stuckAt) console.log(`Got stuck at: ${r.stuckAt}`);
    console.log(r.problems.length ? `The browser saw: ${r.problems.join('; ')}` : 'No problem visible in the browser.');
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}
