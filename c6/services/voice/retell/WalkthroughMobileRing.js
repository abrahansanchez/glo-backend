import {protectedLines} from '../../phone/protectedLines.js';
import twilio from 'twilio';

export const mobileResultPath='/api/voice/pilot/mobile-result';
const callSid=value=>typeof value==='string'&&/^CA[a-f0-9]{32}$/.test(value);

export function walkthroughFallbackPolicy(finalStep,ordinal,status,handoffOnly=false){
 if(![2,3,4,5,6,7].includes(finalStep))return 'DENY';
 if(handoffOnly)return ordinal===2&&status==='busy'?'AI_ONLY':'DENY';
 if(ordinal===finalStep&&(status==='no-answer'||finalStep>=3&&status==='busy'))return 'BOOKING_ALLOWED';
 if(ordinal===2&&status==='busy')return 'AI_ONLY';
 return 'DENY';
}

export function walkthroughBookingPermitted(finalStep,ring,activeStep,handoffOnly){
 return activeStep===finalStep&&ring?.state==='AI_CLAIMED'&&
  walkthroughFallbackPolicy(finalStep,ring.ordinal,ring.dialStatus,handoffOnly)==='BOOKING_ALLOWED';
}

// Separate from Retell admission. Inserting the parent record and claiming its
// callback do not grant tools, reserve minutes, or dispatch a provider request.
export function walkthroughMobileRing({db,businessId,accountSid,did,origin,caller,pathPrefix='',c6=false,remainingSeconds,allowCorrectedCall=false,allowLongBooking=false,allowMobileRetry=false,allowCompletionRetry=false,now=()=>new Date(),ringSeconds=12}){
 if(!/^[a-f0-9]{24}$/.test(businessId)||!/^AC[a-f0-9]{32}$/.test(accountSid)||
    !/^\+1\d{10}$/.test(did)||!/^\+1\d{10}$/.test(caller)||did===caller||
    !Number.isInteger(ringSeconds)||ringSeconds<5||ringSeconds>25||!(c6?pathPrefix==='/c6'&&did===protectedLines().borrowedLine&&caller===protectedLines().authorizedCaller:['','/walkthrough'].includes(pathPrefix))||new URL(origin).origin!==origin||!origin.startsWith('https://'))throw Error('MOBILE_RING_SCOPE_REQUIRED');
 const rows=db.collection('walkthroughmobilerings'), limits=db.collection('walkthroughmobilelimits');
 const scoped=p=>p?.AccountSid===accountSid&&p.To===did&&p.From===caller&&(!p.Called||p.Called===did)&&!p.ParentCallSid&&callSid(p.CallSid);
 // Do not infer Decline from the UI. Twilio's signed result drives routing.
 return {
  async start(params,ownerEpoch,ordinal){
   if(ordinal!==undefined&&![1,2,3].includes(ordinal)&&!(allowCorrectedCall&&ordinal===4)&&!(allowLongBooking&&ordinal===5)&&!(allowMobileRetry&&ordinal===6)&&!(allowCompletionRetry&&ordinal===7))return null;
   if(!scoped(params)||params.Direction!=='inbound'||!Number.isSafeInteger(ownerEpoch)||ownerEpoch<1)return null;
   const at=now();
   // Three original slots plus one separately approved correction, never reset on restart.
   try{await limits.updateOne({_id:businessId},{$setOnInsert:{parents:[]}},{upsert:true});}
   catch(e){if(e?.code!==11000)throw e;}
   const admitted=await limits.findOneAndUpdate({_id:businessId,parents:{$ne:params.CallSid},$expr:ordinal===undefined?{$lt:[{$size:'$parents'},3]}:{$eq:[{$size:'$parents'},ordinal-1]}},
    {$push:{parents:params.CallSid}},{returnDocument:'after'});
   if(!admitted)return null;
   try{await rows.insertOne({_id:params.CallSid,businessId,ownerEpoch,ordinal:admitted.parents.length,state:'RINGING',createdAt:at,expiresAt:new Date(+at+180000)});}
   catch(e){if(e?.code===11000)return null;throw e;}
   const response=new twilio.twiml.VoiceResponse();
   const seconds=c6?Math.min(120,remainingSeconds()):120;
   if(seconds<1)return null;
   response.dial({answerOnBridge:true,timeout:Math.min(ringSeconds,seconds),timeLimit:seconds,method:'POST',action:origin+pathPrefix+mobileResultPath}).client(c6?{statusCallback:origin+pathPrefix+'/api/voice/loan/native-status',statusCallbackMethod:'POST',statusCallbackEvent:'ringing answered'}:{},businessId);
   return response.toString();
  },
  async finish(params){
   if(!scoped(params)||!callSid(params.DialCallSid)||params.DialCallSid===params.CallSid)return null;
   const {DialCallStatus:status,DialBridged:bridged}=params;
   if(!['completed','busy','no-answer','failed','canceled'].includes(status)||!['true','false'].includes(bridged))return null;
   const state=bridged==='true'||(!c6&&status==='completed')?'HUMAN_COMPLETED':
    ['busy','no-answer'].includes(status)?'AI_CLAIMED':'CLOSED_WITHOUT_AI';
   return rows.findOneAndUpdate({_id:params.CallSid,businessId,state:'RINGING',expiresAt:{$gt:now()}},
    {$set:{state,dialStatus:status,childCallSid:params.DialCallSid,completedAt:now()}},{returnDocument:'after'});
  }
 };
}
