import {createVoiceTokenHandler} from '../../controllers/voiceTokenController.js';
import {registrationRoutes} from '../../services/phone/JourneyVoiceRegistration.js';
import {signupDatabase} from '../../services/hostedSignupScope.js';

export async function verifiedProductionVoiceSid(policy,keys,client){
 if(policy.bundleId!=='com.anonymous.glomobile'||policy.apsEnvironment!=='production'||
    policy.releaseProfile!=='c6-voice-production-v1'||policy.accountSid!==keys.accountSid||
    !/^CR[a-f0-9]{32}$/i.test(policy.credentialSid)||policy.credentialSid===keys.pushCredentialSid||
    !(Date.parse(policy.certExpiresAt)>Date.now()))return null;
 try{
  const row=await client.chat.v2.credentials(policy.credentialSid).fetch();
  return row.sid===policy.credentialSid&&row.accountSid===keys.accountSid&&row.type==='apn'&&
   String(row.sandbox).toLowerCase()==='false'?row.sid:null;
 }catch{return null;}
}

export function mountProductionVoice(app,{Barber,express,protect}){
 const namespace='production',base='/api/voice/production';
 const approved=['38','39','40','41','42','43','45'];
 if(Barber.db.name===signupDatabase)approved.push('46','50','51');
 app.use(base+'/:build',protect,async(q,r,next)=>{
  if(!approved.includes(q.params.build))return r.status(403).json({code:'VOICE_BUILD_NOT_APPROVED'});
  if(!app.locals.productionVoiceSid)return r.status(503).json({code:'VOICE_PRODUCTION_CREDENTIAL_UNAVAILABLE'});
  try{
   const keys=await app.locals.forwardingCredentials?.(q.user);
   if(!keys)return r.status(403).json({code:'VOICE_OWNER_NOT_ELIGIBLE'});
   r.locals.productionVoiceKeys={...keys,TWILIO_PUSH_CREDENTIAL_SID:app.locals.productionVoiceSid};
   return next();
  }catch{return r.status(503).json({code:'VOICE_PRODUCTION_CREDENTIAL_UNAVAILABLE'});}
 });
 const db=()=>Barber.db.db;
 for(const build of approved){
 const router=express.Router(),route=base+'/'+build,tokenPath=route+'/token';
 router.get('/token',(q,r)=>createVoiceTokenHandler({incomingOnly:true,registrationDatabase:db,
  credentialsFor:()=>r.locals.productionVoiceKeys,registrationNamespace:namespace})(q,r));
 router.use(express.json({limit:'16kb'}),registrationRoutes(db,()=>app.locals.productionVoiceSid,{namespace,tokenPath}));
 app.use(route,router);
 }
}
