import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import twilio from 'twilio';
import {once} from 'node:events';
import {mountLegacyOutgoing,mountLegacyVoice} from '../../c6/routes/legacyOutgoing.js';
import {mountLegacyVoicePaths} from '../../hosted-c6.mjs';
import jwt from 'jsonwebtoken';

test('draining legacy grants use the legacy owner caller ID on a signed callback',async t=>{
  const app=express(),origin='https://fixture.invalid/c6',path='/api/voice/outgoing';
  const authToken='fixture',accountSid='AC'+'1'.repeat(32),id='a'.repeat(24);
  mountLegacyOutgoing(app,{origin,accountSid,authToken,findOwner:async key=>key===id?{twilioNumber:'+12025550101'}:null});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
  async function call(extra={},signed=true){
    const body={AccountSid:accountSid,From:'client:'+id,To:'+12025550102',...extra};
    return fetch('http://127.0.0.1:'+server.address().port+path,{method:'POST',body:new URLSearchParams(body),
      headers:{'x-twilio-signature':signed?twilio.getExpectedTwilioSignature(authToken,origin+path,body):'invalid'}});
  }
  const ok=await call();assert.equal(ok.status,200);assert.match(await ok.text(),/<Dial callerId="\+12025550101"><Number>\+12025550102<\/Number><\/Dial>/);
  assert.equal((await call({},false)).status,403);
  assert.equal((await call({From:'client:'+'b'.repeat(24)})).status,403);
  assert.equal((await call({AccountSid:'wrong'})).status,403);
  assert.match(await (await call({To:''})).text(),/Missing destination/);
});

test('legacy client uses the original public token and TwiML paths',async t=>{
  const id='a'.repeat(24),accountSid='AC'+'1'.repeat(32),secret='fixture-session';
  const issuer={apiKeySecret:'fixture-key',apiKeySid:'SK'+'2'.repeat(32),applicationSid:'AP'+'3'.repeat(32),pushCredentialSid:'CR'+'4'.repeat(32)};
  const app=express(),child=express(),origin='https://legacy.invalid';
  mountLegacyVoice(child,{origin,accountSid,authToken:'fixture',issuer,sessionSecret:secret,
    findOwner:async key=>key===id?{twilioNumber:'+12025550101'}:null});
  mountLegacyVoicePaths(app,(q,r,path)=>{q.url=path;child(q,r);});
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
  const base='http://127.0.0.1:'+server.address().port;
  const token=async key=>fetch(base+'/api/voice/token',{headers:{authorization:'Bearer '+jwt.sign({id},key)}});
  assert.equal((await token('unrelated')).status,401);
  const result=await token(secret);assert.equal(result.status,200);
  const body=await result.json(),claims=jwt.verify(body.token,issuer.apiKeySecret,{algorithms:['HS256']});
  assert.equal(body.identity,id);assert.equal(claims.grants.identity,id);
  assert.equal(claims.exp-claims.iat,3600);assert.equal(claims.grants.voice.incoming.allow,true);
  assert.equal(claims.grants.voice.push_credential_sid,issuer.pushCredentialSid);
  assert.equal(claims.grants.voice.outgoing.application_sid,issuer.applicationSid);
  const path='/api/voice/outgoing',form={Caller:'client:'+id,DialTo:'+12025550102',AccountSid:accountSid};
  const r=await fetch(base+path,{method:'POST',body:new URLSearchParams(form),
    headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature('fixture',origin+path,form)}});
  assert.equal(r.status,200);assert.match(await r.text(),/<Dial callerId="\+12025550101"><Number>\+12025550102<\/Number>/);
});
