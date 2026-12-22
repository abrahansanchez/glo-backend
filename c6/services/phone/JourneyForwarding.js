import {allCallMethod} from './AllCallForwarding.js';
export function coveredForwarding(selection){
 return !!allCallMethod(selection,'activation') || (selection?.carrier==='T_MOBILE_US'&&selection.mode==='BUSY_NO_REPLY'&&
  (selection.country??'US')==='US'&&(selection.lineType??'WIRELESS')==='WIRELESS');
}
const usNumber = /^\+1[2-9]\d{2}[2-9]\d{6}$/;
const reference = /^[A-Za-z0-9_-]{1,100}$/;
const failure = (code,status=409) => Object.assign(Error(code),{code,journeyCode:code,status});

export function forwardingProvidersAvailable(locals) {
 if(locals.guidedLineRequired)return typeof locals.journeyCarrierEligibility?.check==='function'&&typeof locals.guidedLineTransport?.dial==='function';
 return typeof locals.journeyCarrierEligibility?.check==='function' &&
  ['SIMULATED','CARRIER_OBSERVED'].includes(locals.journeyLineVerification?.evidenceMode) &&
  typeof locals.journeyLineVerification.startOnce==='function' && typeof locals.journeyLineVerification.observe==='function';
}

export async function savedForwardingChoice(db,ownerId) {
 const row=await db.collection('journeynumberchoices').findOne({_id:String(ownerId),'selected.strategy':'forward_existing'},{projection:{selected:1}});
 return row?.selected||null;
}

export function sameForwardingLine(a,b) {
 return a?.publicNumber===b?.publicNumber && a?.simRef===b?.simRef && a?.carrier===b?.carrier && a?.mode===b?.mode &&
  ['country','lineType','deviceModel'].every(key=>a?.[key]===b?.[key]);
}

export function supportedForwarding(selection,now=new Date()) {
 return selection?.strategy==='forward_existing' && coveredForwarding(selection) &&
  usNumber.test(selection.publicNumber) && usNumber.test(selection.number) && selection.publicNumber!==selection.number &&
  typeof selection.simRef==='string' && reference.test(selection.simRef) && selection.supportExpiresAt instanceof Date && selection.supportExpiresAt>now;
}

export async function checkForwardingSupport(verifier,ownerId,option,input,now) {
 if(!coveredForwarding({...input,number:option.number}))throw failure('FORWARDING_MODE_UNSUPPORTED');
 if(typeof input.publicNumber!=='string'||!usNumber.test(input.publicNumber)||typeof input.simRef!=='string'||!reference.test(input.simRef)||!usNumber.test(option.number)||input.publicNumber===option.number)
  throw failure('INVALID_FORWARDING_LINE',400);
 if(!verifier)throw failure('CARRIER_ELIGIBILITY_UNAVAILABLE',503);
 const line={ownerId,destination:option.number,publicNumber:input.publicNumber,simRef:input.simRef,carrier:input.carrier,mode:input.mode};
 const device=Object.fromEntries(['country','lineType','deviceModel'].filter(k=>input[k]!==undefined).map(k=>[k,input[k]]));
 Object.assign(line,device);
 let proof;
 try{proof=await verifier.check(line);}catch{throw failure('CARRIER_ELIGIBILITY_UNAVAILABLE',503);}
 if(!proof||proof.ownerId!==ownerId||!sameForwardingLine(proof,line)||proof.activationSupported!==true||proof.restorationSupported!==true)
  throw failure('FORWARDING_SUPPORT_UNVERIFIED');
 const selection={...option,strategy:'forward_existing',publicNumber:line.publicNumber,simRef:line.simRef,
  ...device,carrier:line.carrier,mode:line.mode,supportExpiresAt:new Date(proof.expiresAt)};
 if(!supportedForwarding(selection,now))throw failure('FORWARDING_SUPPORT_EXPIRED');
 return selection;
}
