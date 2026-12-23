import {attachDrain} from './c6-drain.mjs';
import express from 'express';
import { mountHostedC6 } from './hosted-c6.mjs';

const app = express();
app.disable('x-powered-by');
const hosted = mountHostedC6(app);
const server = app.listen(Number(process.env.PORT || 10000), '0.0.0.0');
attachDrain(server, hosted);
