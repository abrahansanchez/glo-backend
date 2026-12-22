import {createPublicKey,verify} from 'node:crypto';
import {commercialError as fail} from './CommercialPolicy.js';
import {subscriptionOffers} from './SubscriptionOffer.js';

// No owner write endpoint and no private key in the application.
export const pilotIdentityAudience='glo-commercial-enrollment-v1';
const sourceClasses=new Set(['SOLE_PROPRIETOR','REGISTERED_TRADE','ORGANIZATION']);
const validId=v=>typeof v==='string'&&/^[a-f0-9]{24}$/.test(v);
export function pilotIdentityVerifier(encodedSpki,issuer){
 if(typeof issuer!=='string'||!/^[a-z0-9][a-z0-9_.:-]{2,63}$/.test(issuer)||
    typeof encodedSpki!=='string'||encodedSpki.length>150)throw fail('PILOT_IDENTITY_ISSUER_REQUIRED');
 let key;try{key=createPublicKey({key:Buffer.from(encodedSpki,'base64'),format:'der',type:'spki'});}
 catch{throw fail('PILOT_IDENTITY_ISSUER_REQUIRED');}
 if(key.asymmetricKeyType!=='ed25519')throw fail('PILOT_IDENTITY_ISSUER_REQUIRED');
 return (token,businessId,now)=>{
  if(!validId(businessId)||typeof token!=='string'||token.length>2048)return null;
  const [body,sig,...extra]=token.split('.');
  if(extra.length||!/^[A-Za-z0-9_-]+$/.test(body||'')||!/^[A-Za-z0-9_-]{86}$/.test(sig||''))return null;
  try{
   if(!verify(null,Buffer.from(body,'ascii'),key,Buffer.from(sig,'base64url')))return null;
   const a=JSON.parse(Buffer.from(body,'base64url').toString('utf8'));
   if(Object.keys(a).sort().join(',')!=='aud,businessId,caseRef,evidenceClass,expiresAt,identityHash,issuer,verifiedAt'||
     a.aud!==pilotIdentityAudience||a.issuer!==issuer||a.businessId!==businessId||
     !sourceClasses.has(a.evidenceClass)||!/^review_[A-Za-z0-9_-]{8,80}$/.test(a.caseRef||'')||
     !/^[a-f0-9]{64}$/.test(a.identityHash||'')||!Number.isSafeInteger(a.verifiedAt)||!Number.isSafeInteger(a.expiresAt)||
     a.verifiedAt>+now||a.expiresAt<=+now||a.expiresAt-a.verifiedAt>90*86400000)return null;
   return a.identityHash;
  }catch{return null;}
 };
}
export function createPilotIdentity({db,verifyIdentity,now=()=>new Date()}){
 return async (owner,{session,fence=false}={})=>{
  const id=String(owner._id),store=db.collection('billingbusinessidentities');
  const row=await store.findOne({_id:id,verified:true,revokedAt:null,expiresAt:{$gt:now()}},{session});
  const identity=verifyIdentity(row?.attestation,id,now());
  if(!identity||row.identityHash!==identity)return null;
  if(fence){
   const update=await store.updateOne({_id:id,verified:true,revokedAt:null,expiresAt:{$gt:now()},attestation:row.attestation},
    {$inc:{enrollmentFence:1}},{session});
   if(update.matchedCount!==1)return null;
  }
  return identity;
 };
}

// One authoritative writer/ledger for Independent AND Shop, never seeded at pilot startup.
export async function sharedLaunchSnapshot({capacity,accounts,session,ledgerId}){
 const q={session};
 const row=await capacity.findOne({_id:'first100'},q);
 if(!row||row.authorityId!==ledgerId||![row.held,row.consumed].every(x=>Number.isInteger(x)&&x>=0)||row.held+row.consumed>100)
  throw fail('LAUNCH_CAPACITY_RECONCILIATION_REQUIRED');
 const held=await accounts.countDocuments({launchState:{$in:['RESERVED','PROMISED']}},q);
 const consumed=await accounts.countDocuments({launchState:'CONSUMED'},q);
 if(held!==row.held||consumed!==row.consumed)throw fail('LAUNCH_CAPACITY_RECONCILIATION_REQUIRED');
 return row;
}
export function pilotOfferCatalog({env,contract,state}){
 const data=subscriptionOffers(env,{contract,individualVersion:state.offerVersion});
 if(contract!=='mobile-billing-v2')return data;
 data.offers=data.offers.map(o=>{
  if(o.product!=='individual')return o;
  const authorized=state.actions.canAccept||state.actions.canSavePaymentMethod||state.actions.canActivate;
  return {...o,availability:authorized?'AVAILABLE':'CONFIGURATION_REQUIRED',approvedOffer:o.approvedOffer,
   approval:{...o.approval,executionAuthorized:authorized,pendingFields:authorized?[]:o.approval.pendingFields},
   actions:{checkout:false,startTrial:state.actions.canActivate,savePaymentMethod:state.actions.canSavePaymentMethod},
   enrollment:{offerVersion:o.offerVersion,...state},
   ...(authorized?{executionMode:'STRIPE_LIVE_PILOT'}:{})};
 });
 return data;
}
