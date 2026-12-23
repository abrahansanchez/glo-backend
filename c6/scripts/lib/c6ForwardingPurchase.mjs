import {signupDatabase} from '../../services/hostedSignupScope.js';
import {protectedLines} from '../../services/phone/protectedLines.js';
import {randomUUID} from 'node:crypto';

const blocked=code=>{throw Object.assign(new Error(code),{journeyCode:code});};
const retry={type:'RESUME_NUMBER_CLAIM',method:'POST',path:'/api/number/resume'};
const localNumber=n=>/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(n);
export function forwardingPurchase({db,client,accountSid,incoming,retained,caller}){
 const policy=protectedLines();
 const choices=db.collection('journeynumberchoices'),operations=db.collection('c6forwardingpurchases');
 const protectedNumber=n=>[caller,retained].includes(n)||policy.purchaseExcludedSuffixes.some(end=>n.endsWith(end));
 async function sourceEligible(id,n){
  if(!localNumber(n)||[caller,retained].includes(n)||
   await choices.findOne({_id:{$ne:id},'selected.publicNumber':n})||
   await db.collection('barbers').findOne({forwardFromNumber:n,accountDeletedAt:null,$expr:{$ne:[{$toString:'$_id'},id]}})||
   await db.collection('journeynumberreleases').findOne({publicNumber:n,publicClaimClosedAt:{$exists:false},status:{$ne:'RELEASED'}})||
   (await client.incomingPhoneNumbers.list({phoneNumber:n,limit:1})).length)blocked('BUSINESS_LINE_UNAVAILABLE');
 }
 async function option(id,input){
  const saved=await choices.findOne({_id:id});
  if(saved?.selected)return {optionId:saved.selected.optionId,number:saved.selected.number};
  const isolated=db.databaseName===signupDatabase;
  if(isolated&&!localNumber(input.confirmedDestination))blocked('CONFIRM_DESTINATION_PURCHASE');
  const available=await listChoices(id,input.publicNumber,1,isolated?input.confirmedDestination:undefined);
  const number=isolated ? input.confirmedDestination : available[0];
  if(!number || !available.includes(number))blocked('FORWARDING_INVENTORY_UNAVAILABLE');
  return {optionId:'forward-'+randomUUID(),number};
 }
 async function listChoices(id,publicNumber,limit=12,exactNumber){
  await sourceEligible(id,publicNumber);
  const candidates=await client.availablePhoneNumbers('US').local.list({voiceEnabled:true,limit:12,
   ...(exactNumber?{contains:exactNumber.slice(2)}:{})});
  const available=[];
  for(const candidate of candidates){
   const n=candidate.phoneNumber;
   if((!exactNumber||n===exactNumber)&&localNumber(n)&&n!==publicNumber&&!protectedNumber(n)&&!await choices.findOne({forwardingInventoryKey:n})&&
     !await db.collection('phonenumberassignments').findOne({$or:[{numberKey:n},{phoneNumber:n}]}))
    available.push(n);
   if(available.length===limit)break;
  }
  return available;
 }
 async function record(id,session){return operations.findOne({ownerId:id},{session});}
 async function acquire(id,choice){
  const common={optionId:choice.optionId,publicNumber:choice.publicNumber,number:choice.number};
  const waiting=(state,reasonCode)=>({...common,state,reasonCode,nextAction:retry});
  if(!localNumber(choice.number)||protectedNumber(choice.number))blocked('FORWARDING_CONFIGURATION_CHANGED');
  const binding=await choices.findOne({_id:id,forwardingInventoryKey:choice.number,'selected.optionId':choice.optionId,'selected.publicNumber':choice.publicNumber});
  if(!binding)blocked('FORWARDING_CONFIGURATION_CHANGED');
  if(db.databaseName===signupDatabase){
   if(binding.confirmedDestination!==choice.number)blocked('CONFIRM_DESTINATION_PURCHASE');
   // One paid number across the entire isolated signup. Keep this fence on ambiguous provider replies.
   try{
    await db.collection('signupoperationlimits').updateOne({_id:'purchase',ownerId:id,optionId:choice.optionId},
      {$setOnInsert:{number:choice.number}},{upsert:true});
   }catch(e){if(e.code===11000)blocked('SIGNUP_PURCHASE_LIMIT');throw e;}
  }
  await sourceEligible(id,choice.publicNumber);
  let winner=false;
  const marker='Glo C6 '+choice.optionId;
  await operations.createIndex({ownerId:1},{unique:true});
  let op=await record(id);
  if(!op){
   try{
    await operations.insertOne({_id:'forwarding-owner:'+id,ownerId:id,...common,marker,state:'DISPATCH_CLAIMED',createdAt:new Date()});
    winner=true;
   }catch(e){if(e.code!==11000)throw e;}
   op=await record(id);
  }
  if(!op||op.optionId!==choice.optionId||op.number!==choice.number||op.publicNumber!==choice.publicNumber)blocked('FORWARDING_CONFIGURATION_CHANGED');
  try{
   // The one insert winner dispatches. Every retry reads Twilio by the original E.164 and unique operation marker.
   if(winner)await client.incomingPhoneNumbers.create({phoneNumber:choice.number,friendlyName:marker,voiceUrl:incoming,voiceMethod:'POST'});
   const [line]=await client.incomingPhoneNumbers.list({phoneNumber:choice.number,limit:1});
   if(!line)return waiting('CLAIM_PENDING','TWILIO_PURCHASE_UNCONFIRMED');
   if(line.phoneNumber!==op.number||line.friendlyName!==marker||line.accountSid!==accountSid||!line.capabilities?.voice||
     (op.providerSid&&op.providerSid!==line.sid))return waiting('PROVISIONING_RECOVERY','PROVIDER_OWNERSHIP_UNCONFIRMED');
   await operations.updateOne({_id:op._id,ownerId:id,state:{$ne:'ROUTED'}},{$set:{providerSid:line.sid,state:'ACQUIRED'}});
   if(line.voiceUrl!==incoming||line.voiceMethod!=='POST')await client.incomingPhoneNumbers(line.sid).update({voiceUrl:incoming,voiceMethod:'POST'});
   const read=await client.incomingPhoneNumbers(line.sid).fetch();
   if(read.phoneNumber!==op.number||read.sid!==line.sid||read.accountSid!==accountSid||read.voiceUrl!==incoming||read.voiceMethod!=='POST')
    return waiting('PROVISIONING_RECOVERY','ROUTE_READBACK_REQUIRED');
   await operations.updateOne({_id:op._id,ownerId:id,providerSid:line.sid},{$set:{state:'ROUTED'}});
   return null;
  }catch{return waiting('PROVISIONING_RECOVERY','TWILIO_RECONCILIATION_REQUIRED');}
 }
 async function review(id,choice){
  const op=await record(id);
  if(op&&(op.ownerId!==id||op.optionId!==choice.optionId))blocked('FORWARDING_CONFIGURATION_CHANGED');
  if(!op){
   await sourceEligible(id,choice.publicNumber);
   const exact=await client.availablePhoneNumbers('US').local.list({voiceEnabled:true,contains:choice.number.slice(2),limit:20});
   if(!exact.some(line=>line.phoneNumber===choice.number))blocked('FORWARDING_INVENTORY_UNAVAILABLE');
  }
 }
 return {option,listChoices,record,acquire,review};
}
