import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {startHarness,mongoAvailable} from './retellActionsHarness.js';
import {mountProductionVoice,verifiedProductionVoiceSid} from '../../c6/scripts/lib/c6ProductionVoice.mjs';
import {createVoiceTokenHandler} from '../../c6/controllers/voiceTokenController.js';
import {registrationRoutes} from '../../c6/services/phone/JourneyVoiceRegistration.js';

const dev='CR'+'1'.repeat(32),prod='CR'+'2'.repeat(32),account='AC'+'3'.repeat(32);
test('only verified production APN credentials for the configured bundle are accepted',async()=>{
 const keys={accountSid:account,pushCredentialSid:dev},policy={accountSid:account,credentialSid:prod,bundleId:'com.anonymous.glomobile',apsEnvironment:'production',releaseProfile:'c6-voice-production-v1',certExpiresAt:'2099-01-01'};
 for(const [sandbox,expected] of [['True',null],['False',prod],[false,prod]]){
  const client={chat:{v2:{credentials:sid=>({fetch:async()=>({accountSid:account,type:'apn',sid,sandbox})})}}};
  assert.equal(await verifiedProductionVoiceSid(policy,keys,client),expected);
  assert.equal(await verifiedProductionVoiceSid({...policy,bundleId:'wrong.app'},keys,client),null);
 }
});
test('same owner and installation use separate Voice grants, challenges, and register readbacks',{skip:!mongoAvailable},async t=>{
 const h=await startHarness();t.after(()=>h.close());
 const old=process.env.GLO_JOURNEY_V1_ENABLED;process.env.GLO_JOURNEY_V1_ENABLED='true';
 t.after(()=>{if(old===undefined)delete process.env.GLO_JOURNEY_V1_ENABLED;else process.env.GLO_JOURNEY_V1_ENABLED=old;});
 const app=express(),user={_id:'a'.repeat(24),productType:'individual'},db=()=>h.connection.db;
 const protect=(q,r,n)=>{if(q.headers.authorization!=='Bearer fixture-session')return r.sendStatus(401);q.user=user;n();};
 const creds=()=>({TWILIO_ACCOUNT_SID:account,TWILIO_API_KEY_SID:'SK'+'4'.repeat(32),TWILIO_API_KEY_SECRET:'fixture',TWILIO_PUSH_CREDENTIAL_SID:dev});
 app.locals.forwardingCredentials=creds;
 mountProductionVoice(app,{express,protect,Barber:{db:h.connection}});
 app.get('/api/voice/token',protect,createVoiceTokenHandler({incomingOnly:true,credentialsFor:creds,registrationDatabase:db}));
 app.use('/api/voice',protect,express.json(),registrationRoutes(db,()=>dev));
 const s=app.listen(0,'127.0.0.1');await new Promise(r=>s.once('listening',r));t.after(()=>new Promise(r=>s.close(r)));
 const base='http://127.0.0.1:'+s.address().port+'/api/voice',release='/production/38',deviceId='fixture-installation-123',suffix='?deviceId='+deviceId;
 const get=async path=>(await fetch(base+path,{headers:{authorization:'Bearer fixture-session'}})).json();
 const report=async(path,challenge)=>(await fetch(base+path+'/registration',{method:'POST',headers:{authorization:'Bearer fixture-session','content-type':'application/json'},body:JSON.stringify({deviceId,challenge,outcome:'REGISTERED'})})).json();
 const voiceGrant=row=>JSON.parse(Buffer.from(row.token.split('.')[1],'base64url')).grants.voice;
 assert.equal((await get(release+'/token'+suffix)).code,'VOICE_PRODUCTION_CREDENTIAL_UNAVAILABLE');
 const d=await get('/token'+suffix);assert.equal(voiceGrant(d).push_credential_sid,dev);
 assert.equal((await report('',d.registrationChallenge)).data.state,'SDK_REGISTERED');
 app.locals.productionVoiceSid=prod;
 assert.equal((await get('/production/37/token'+suffix)).code,'VOICE_BUILD_NOT_APPROVED');
 const p=await get(release+'/token'+suffix);assert.equal(voiceGrant(p).push_credential_sid,prod);
 assert.equal((await report(release,d.registrationChallenge)).code,'REGISTER_AGAIN');
 assert.equal((await get('/registration'+suffix)).data.state,'SDK_REGISTERED');
 assert.equal((await report(release,p.registrationChallenge)).data.state,'SDK_REGISTERED');
 const next='/production/39',fresh='?deviceId=fixture-build39-device';
 const pending=await get(next+'/registration'+fresh);
 assert.equal(pending.data.nextAction.path,'/api/voice'+next+'/token'+fresh);
 const token39=await get(next+'/token'+suffix);assert.equal(voiceGrant(token39).push_credential_sid,prod);
 assert.equal((await report(next,token39.registrationChallenge)).data.state,'SDK_REGISTERED');
 const build40='/production/40';
 const pending40=await get(build40+'/registration?deviceId=fixture-build40-device');
 assert.equal(pending40.data.nextAction.path,'/api/voice/production/40/token?deviceId=fixture-build40-device');
 const token40=await get(build40+'/token'+suffix);assert.equal(voiceGrant(token40).push_credential_sid,prod);
 assert.equal((await report(build40,token40.registrationChallenge)).data.state,'SDK_REGISTERED');
 const build41='/production/41';
 const pending41=await get(build41+'/registration?deviceId=fixture-build41-device');
 assert.equal(pending41.data.nextAction.path,'/api/voice/production/41/token?deviceId=fixture-build41-device');
 const token41=await get(build41+'/token'+suffix);assert.equal(voiceGrant(token41).push_credential_sid,prod);
 assert.equal((await report(build41,token41.registrationChallenge)).data.state,'SDK_REGISTERED');
 const build42='/production/42';
 const pending42=await get(build42+'/registration?deviceId=fixture-build42-device');
 assert.equal(pending42.data.nextAction.path,'/api/voice/production/42/token?deviceId=fixture-build42-device');
 const token42=await get(build42+'/token'+suffix);assert.equal(voiceGrant(token42).push_credential_sid,prod);
 assert.equal((await report(build42,token42.registrationChallenge)).data.state,'SDK_REGISTERED');
 for (const build of ['43','45']) {
  const route='/production/'+build,device='fixture-build'+build+'-device',query='?deviceId='+device;
  const initialRead=await get(route+'/registration'+query);
  assert.equal(initialRead.data.nextAction.path,'/api/voice'+route+'/token'+query);
  const issued=await get(route+'/token'+query);
  const grant=voiceGrant(issued);
  assert.equal(grant.push_credential_sid,prod);
  assert.equal(grant.incoming.allow,true);
  assert.equal(grant.outgoing,undefined);
  const callback=await fetch(base+route+'/registration',{method:'POST',
   headers:{authorization:'Bearer fixture-session','content-type':'application/json'},
   body:JSON.stringify({deviceId:device,challenge:issued.registrationChallenge,outcome:'REGISTERED'})});
  assert.equal(callback.status,200);
  assert.equal((await get(route+'/registration'+query)).data.state,'SDK_REGISTERED');
 }
 assert.equal((await get('/production/44/token'+suffix)).code,'VOICE_BUILD_NOT_APPROVED');
 for(const path of ['',release,next,build40,build41,build42])assert.equal((await get(path+'/registration'+suffix)).data.state,'SDK_REGISTERED');
});
