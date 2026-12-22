import express from 'express';
import { mountHostedC6 } from './hosted-c6.mjs';

const app = express();
app.disable('x-powered-by');
mountHostedC6(app);
const server = app.listen(Number(process.env.PORT || 10000), '0.0.0.0');
process.once('SIGTERM', () => {
  const timeout = setTimeout(() => process.exit(1), 25000);
  timeout.unref();
  server.close(() => process.exit(0));
});
