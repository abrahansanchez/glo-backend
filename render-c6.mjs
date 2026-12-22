import express from 'express';
import { mountHostedC6 } from './hosted-c6.mjs';

const app = express();
app.disable('x-powered-by');
const hosted = mountHostedC6(app);
const server = app.listen(Number(process.env.PORT || 10000), '0.0.0.0');
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  function blockTakeover() {
    console.error('C6_TAKEOVER_BLOCKED');
    process.exit(1);
  }
  const deadline = setTimeout(blockTakeover, 25000);
  try {
    await Promise.all([
      new Promise((resolve,reject) => server.close(err => err ? reject(err) : resolve())),
      hosted.drain()
    ]);
    clearTimeout(deadline);
    console.log('C6_DRAIN_COMPLETE');
  } catch { blockTakeover(); }
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
