import { fork } from 'node:child_process';
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export function mountLegacyVoicePaths(app,forward) {
  app.get('/api/voice/token',(req,res)=>forward(req,res,'/legacy/voice/token'));
  app.post('/api/voice/outgoing',(req,res)=>forward(req,res,'/api/voice/outgoing'));
}
// Keep the two Mongoose default connections and signing environments separate.
export function mountHostedC6(app, {legacyInParent = false} = {}) {
  const env = { NODE_ENV: 'production' };
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('C6_')) env[key] = value;
  }
  env.C6_LEGACY_ROUTE_OWNER = legacyInParent ? 'parent' : 'c6';
  if (legacyInParent) {
    delete env.C6_LEGACY_DIRECTORY_READ_URI;
    delete env.C6_LEGACY_SESSION_SECRET;
    if (env.C6_PROVIDER_PROFILE) {
      const profile = JSON.parse(env.C6_PROVIDER_PROFILE);
      delete profile.legacyVoiceIssuer;
      delete profile.legacyDirectoryTarget;
      delete profile.legacyOutgoingCallerId;
      env.C6_PROVIDER_PROFILE = JSON.stringify(profile);
    }
  }
  const stage = new URL(env.C6_MONGO_URI).pathname === '/glo_render_c6_stage';
  if (stage && env.C6_PREVIEW_DRIVER_ENABLED === 'true') {
    if (!/^[a-f0-9]{40}$/.test(process.env.RENDER_GIT_COMMIT ?? '')) throw Error('PREVIEW_COMMIT_REQUIRED');
    env.C6_BUILD_COMMIT = process.env.RENDER_GIT_COMMIT;
  }
  const access = Buffer.from(env.C6_PREVIEW_KEY ?? '');
  if (stage && access.length < 32) throw Error('PREVIEW_ACCESS_REQUIRED');
  delete env.C6_PREVIEW_KEY;
  let port;
  let backoff = 1000;
  let child, restart, stopping = false, closed, acknowledged;
  function start() {
    if (stopping) return;
    acknowledged = false;
    child = fork(new URL('./c6/main.mjs', import.meta.url), [], { env, execArgv: [] });
    closed = new Promise(resolve => child.once('close', (code, signal) => resolve({code, signal})));
    child.on('message', message => {
      if (stopping && message.type === 'C6_DRAINED') acknowledged = true;
      if (Number.isInteger(message.port)) { port = message.port; backoff = 1000; }
    });
    child.on('error', () => { port = undefined; });
    child.once('close', () => {
      port = undefined;
      child = undefined;
      if (stopping) return;
      restart = setTimeout(start, backoff).unref();
      backoff = Math.min(backoff * 2, 60000);
    });
  }
  start();
  function forward(req, res, path) {
    if (stopping) return res.status(503).json({code:'C6_DRAINING'});
    if (stage) {
      const supplied = Buffer.from(req.get('x-glo-preview-key') ?? '');
      if (supplied.length !== access.length || !timingSafeEqual(supplied, access)) return res.sendStatus(404);
      delete req.headers['x-glo-preview-key'];
    }
    if (!port) return res.status(503).json({ code: 'C6_UNAVAILABLE' });
    // Fixed loopback destination. Preserve the raw body for signed webhooks.
    const upstream = http.request({
      hostname: '127.0.0.1', port, method: req.method, path, headers: req.headers
    }, reply => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.on('error', () => res.destroy());
      reply.pipe(res);
    });
    upstream.setTimeout(30000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent) res.status(503).json({ code: 'C6_UNAVAILABLE' });
      else res.destroy();
    });
    res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  }
  if (!legacyInParent) mountLegacyVoicePaths(app,forward);
  app.use('/c6',(req,res)=>/^\/(?:legacy\/|api\/voice\/outgoing\/?$)/i.test(req.path)?res.sendStatus(404):forward(req,res,req.url));
  return {
    async drain() {
      stopping = true;
      clearTimeout(restart);
      if (!child?.connected) throw Error('C6_DRAIN_UNCONFIRMED');
      await new Promise((resolve,reject) => child.send({type:'C6_DRAIN'}, err => err ? reject(err) : resolve()));
      const {code,signal} = await closed;
      if (!acknowledged || code !== 0 || signal) throw Error('C6_DRAIN_UNCONFIRMED');
    }
  };
}
