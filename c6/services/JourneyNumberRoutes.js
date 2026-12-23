import {signupDatabase} from './hostedSignupScope.js';
import {journeyCalendarProgress} from './journeyCalendarProgress.js';
import {checkForwardingSupport,forwardingProvidersAvailable,sameForwardingLine,supportedForwarding} from './phone/JourneyForwarding.js';
import {persistedConfigurationCompletion} from './premiumIndividualOnboardingService.js';
import {hasBookableCatalogueFacts} from './onboardingReadinessService.js';
import express from 'express';
import {randomUUID} from 'node:crypto';
import {createTwilioProvisioningProvider} from './phoneNumberProvisioningService.js';
import {JOURNEY_OFFER_VERSION} from './billing/CommercialPolicy.js';
import {assignOwnerPhone} from './ownerPhoneAssignment.js';
import {carrierSuggestion} from './phone/CarrierLookup.js';
import {forwardingFacts,forwardingBindingInvalidation} from './phone/ForwardingConfirmation.js';

export function journeyNumberRoutes({Barber,Assignment,Subscription,optionsForOwner=()=>({})}){
 const router=express.Router();
 const run=fn=>async(q,r)=>{
  r.set('Cache-Control','no-store');
  if(q.user?.productType!=='individual'||q.user.staffOnlyAccount||q.user.accountDeletedAt)return r.status(403).json({code:'OWNER_ACCOUNT_REQUIRED'});
  const id=String(q.user._id), choices=Barber.db.db.collection('journeynumberchoices');
  try{
   const service=q.app.locals.commercialBilling?.service;
   if(!service) return r.status(503).json({code:'COMMERCIAL_UNAVAILABLE'});
   const owner=await service.owner(id);
   const account=await service.repository.account(id);
   if(account?account.terms?.version!==JOURNEY_OFFER_VERSION:service.offerEnvironment?.GLO_JOURNEY_V1_ENABLED!=='true'||owner.stripeSubscriptionId)
    return r.status(409).json({code:'JOURNEY_OFFER_REQUIRED'});
   if(!account && (!Object.values(persistedConfigurationCompletion(owner)).every(Boolean)||!hasBookableCatalogueFacts(owner)))
    return r.status(409).json({code:'BUSINESS_PREREQUISITES_INCOMPLETE'});
   return r.json({data:await fn({q,id,choices,service})});
  }
  catch(e){const code=e.journeyCode||(['OWNER_ACCOUNT_REQUIRED','CANARY_NOT_ADMITTED'].includes(e.code)?e.code:'JOURNEY_RECONCILIATION_REQUIRED');
   if(q.method==='POST'&&q.path==='/options/keep'&&Barber.db.name===signupDatabase)
    console.info(JSON.stringify({operation:'C6_KEEP_SELECTION',owner:id.slice(-6),http:e.status||409,code}));
   return r.status(e.status||409).json({code,...(['FORWARDING_MODE_UNSUPPORTED','FORWARDING_SUPPORT_UNVERIFIED'].includes(code)?{action:{label:'Get setup help'}}:{})});}
 };
 const fail=code=>{throw Object.assign(Error(code),{journeyCode:code});};
 router.post('/options/keep/lookup',run(async({q,id})=>{
  const {publicNumber,confirmed}=q.body??{};
  if(confirmed!==true||!/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(publicNumber))fail('CONFIRM_ORIGINAL_NUMBER');
  const rows=Barber.db.db.collection('journeycarrierlookups'),now=new Date();
  const saved=await rows.findOne({_id:id});
  if(saved?.result?.publicNumber===publicNumber&&saved.expiresAt>now)return saved.result;
  if(!q.app.locals.forwardingInventory?.lookup)fail('CARRIER_LOOKUP_UNAVAILABLE');
  try{
   const lock=await rows.updateOne({_id:id,$or:[{lookupAfter:{$lte:now}},{lookupAfter:{$exists:false}}]},
    {$set:{lookupAfter:new Date(+now+60000)}},{upsert:!saved});
   if(!lock.matchedCount&&!lock.upsertedCount)fail('CARRIER_LOOKUP_RETRY_LATER');
  }catch(e){if(e.code===11000)fail('CARRIER_LOOKUP_RETRY_LATER');throw e;}
  let raw;try{raw=await q.app.locals.forwardingInventory.lookup(publicNumber);}catch{fail('CARRIER_LOOKUP_UNAVAILABLE');}
  const result=carrierSuggestion(raw,publicNumber);
  await rows.updateOne({_id:id},{$set:{result,expiresAt:new Date(+now+86400000)}});
  return result;
 }));
 router.get('/options',run(async({id,choices})=>{
  const old=await choices.findOne({_id:id});
  if(old?.selected)return {selected:old.selected,options:[old.selected]};
  // The isolated flow lists forwarding destinations only after the original line lookup.
  if(Barber.db.name===signupDatabase)return {options:[]};
  if(old?.expiresAt>new Date())return {options:old.options};
  const provider=optionsForOwner(id).provider||createTwilioProvisioningProvider();
  const items=await provider.searchAvailableNumbers({limit:5});
  const options=items.filter(x=>/^\+[1-9]\d{7,14}$/.test(x.phoneNumber)).map(x=>({optionId:randomUUID(),number:x.phoneNumber}));
  if(!options.length)fail('INVENTORY_UNAVAILABLE');
  try{await choices.updateOne({_id:id,selected:{$exists:false},...(old?{expiresAt:old.expiresAt}:{expiresAt:{$exists:false}})},
   {$set:{options,expiresAt:new Date(Date.now()+600000)}},{upsert:!old});}catch(e){if(e.code!==11000)throw e;}
  const row=await choices.findOne({_id:id});return row.selected?{selected:row.selected,options:[row.selected]}:{options:row.options};
 }));
 router.post('/options/keep/all-calls',run(async({q,id,choices,service})=>{
  if(Object.keys(q.body??{}).join(',')!=='confirm'||q.body.confirm!==true)fail('CONFIRMATION_REQUIRED');
  const previous=(await choices.findOne({_id:id}))?.selected;
  if(previous?.strategy!=='forward_existing'||!['BUSY_NO_REPLY','UNCONDITIONAL'].includes(previous.mode))fail('FORWARDING_CONFIGURATION_REQUIRED');
  const option=await q.app.locals.forwardingInventory?.option(id,previous);
  if(option?.optionId!==previous.optionId||option.number!==previous.number)fail('FORWARDING_CONFIGURATION_CHANGED');
  const selected=await checkForwardingSupport(q.app.locals.journeyCarrierEligibility,id,option,{...previous,mode:'UNCONDITIONAL'},service.now());
  await Barber.db.transaction(async session=>{
   const owner=await Barber.findById(id).session(session).lean();
   const line=await Assignment.findOne({barberId:id,role:'inbound_routing'}).session(session).lean();
   const purchaseRecord=option.optionId.startsWith('forward-')?await q.app.locals.forwardingInventory.purchase?.record(id,session):null;
   const providerSid=purchaseRecord?.state==='ROUTED'&&purchaseRecord.optionId===option.optionId&&purchaseRecord.number===option.number?purchaseRecord.providerSid:option.optionId;
   if(!forwardingFacts(owner,line).configured||line.phoneNumber!==selected.number||line.providerSid!==providerSid||
      owner.forwardFromNumber!==selected.publicNumber||owner.forwardingCarrier!==selected.carrier)fail('FORWARDING_CONFIGURATION_CHANGED');
   const saved=(await choices.findOne({_id:id,forwardingInventoryKey:selected.number},{session}))?.selected;
   const accounts=Barber.db.db.collection('billingcommercialaccounts');
   const billing=await accounts.findOne({businessId:id,status:{$in:['TRIALING','ACTIVE']}},{session});
   const bound=billing?.journeyLine;
   if(!saved||!bound||String(bound.assignmentId)!==String(line._id)||bound.providerSid!==line.providerSid||
      bound.phoneNumber!==saved.number||bound.publicNumber!==saved.publicNumber||bound.simRef!==saved.simRef||bound.carrier!==saved.carrier||
      bound.mode!==saved.mode||!sameForwardingLine({...saved,mode:'UNCONDITIONAL'},selected))fail('FORWARDING_CONFIGURATION_CHANGED');
   if(saved.mode==='UNCONDITIONAL')return;
   await choices.updateOne({_id:id},{$set:{selected:{...selected,previousMode:saved.mode}}},{session});
   await accounts.updateOne({_id:billing._id},{$set:{'journeyLine.mode':'UNCONDITIONAL'}},{session});
   await Barber.updateOne({_id:id},{$set:forwardingBindingInvalidation()},{session});
  });
  return {mode:'UNCONDITIONAL',publicNumber:selected.publicNumber,bridgeNumber:selected.number,nextAction:{type:'REVIEW_FORWARDING',method:'GET',path:'/api/phone/verification/activation/guidance'}};
 }));
 if(Barber.db.name===signupDatabase){
  router.post('/options/keep/destinations',run(async({q,id})=>{
   const {publicNumber}=q.body??{};
   const lookup=await Barber.db.db.collection('journeycarrierlookups').findOne({_id:id,'result.publicNumber':publicNumber,expiresAt:{$gt:new Date()}});
   if(!lookup)fail('CONFIRM_ORIGINAL_NUMBER');
   return {numbers:await q.app.locals.forwardingInventory.purchase.listChoices(id,publicNumber)};
  }));
  router.post('/options/select',(_q,r)=>r.status(409).json({code:'KEEP_NUMBER_REQUIRED'}));
 }
 router.post('/options/keep',run(async({q,id,choices,service})=>{
  const choice=await choices.findOne({_id:id});
  const input=q.body && {...q.body};
  if(input&&q.app.locals.forwardingInventory?.lookup&&!choice?.selected&&!Object.hasOwn(input,'optionId')){
   const saved=await Barber.db.db.collection('journeycarrierlookups').findOne({_id:id,'result.publicNumber':input.publicNumber,expiresAt:{$gt:new Date()}});
   if(!saved||input.providerConfirmed!==true)fail('CONFIRM_PROVIDER');
   if(saved.result.nextAction!=='CONFIRM_PROVIDER'||(input.country&&input.country!==saved.result.country)||
    (input.lineType&&input.lineType!==saved.result.lineType))fail('FORWARDING_MODE_UNSUPPORTED');
   Object.assign(input,{country:saved.result.country,lineType:saved.result.lineType});
  }
  if(input)delete input.providerConfirmed;
  const isolated=Barber.db.name===signupDatabase;
  const confirmedDestination=isolated && input?.confirmedDestination;
  if(isolated){
   if(!/^\+1[2-9]\d{9}$/.test(confirmedDestination)||input?.confirmPurchase!==true||Object.hasOwn(input,'optionId'))
    fail('CONFIRM_DESTINATION_PURCHASE');
   if(choice?.selected && choice.selected.number!==confirmedDestination)fail('NUMBER_SELECTION_CHANGED');
   delete input.confirmedDestination;
   delete input.confirmPurchase;
  }
  if(choice?.selected&&input)for(const field of ['country','lineType','deviceModel']){
   if(!Object.hasOwn(input,field)&&choice.selected[field]!==undefined)input[field]=choice.selected[field];
  }
  if(input&&!Object.hasOwn(input,'mode'))input.mode=choice?.selected?.mode??'UNCONDITIONAL';
  if(input&&!choice?.selected&&input.mode==='BUSY_NO_REPLY')input.mode='UNCONDITIONAL';
  if(input && !Object.hasOwn(input,'optionId')){
   if(Object.keys(input).filter(k=>!['country','lineType','deviceModel'].includes(k)).sort().join(',')!=='carrier,mode,publicNumber,simRef')fail('INVALID_FORWARDING_CHOICE');
   const inventory=q.app.locals.forwardingInventory;
   if(!inventory)fail('FORWARDING_INVENTORY_UNAVAILABLE');
   const previous=choice?.selected;
   if(previous && (previous.strategy!=='forward_existing'||!sameForwardingLine(previous,input)))fail('NUMBER_SELECTION_CHANGED');
   if(previous && supportedForwarding(previous,service.now()))return previous;
   const option=await inventory.option(id,isolated?{...input,confirmedDestination}:input);
   const selected=await checkForwardingSupport(q.app.locals.journeyCarrierEligibility,id,option,input,service.now());
   if(previous?.previousMode)selected.previousMode=previous.previousMode;
   if(!forwardingProvidersAvailable(q.app.locals))fail('LINE_VERIFICATION_UNAVAILABLE');
   // A unique inventory key fences owners. The choice and reservation commit in one document.
   await choices.createIndex({forwardingInventoryKey:1},{unique:true,sparse:true});
   if(inventory.purchase)await choices.createIndex({'selected.publicNumber':1},{unique:true,partialFilterExpression:{'selected.strategy':'forward_existing'}});
   try{
    await choices.updateOne({_id:id,...(previous?{'selected.optionId':previous.optionId}:{selected:{$exists:false}})},
     {$set:{selected,...(isolated?{confirmedDestination}:{}),forwardingInventoryKey:option.number,...(!previous?{activationKey:randomUUID()}:{})}},{upsert:true});
   }catch(e){if(e.code!==11000)throw e;}
   const stored=(await choices.findOne({_id:id}))?.selected;
   if(isolated && stored && stored.number!==confirmedDestination)fail('NUMBER_SELECTION_CHANGED');
   if(stored && (stored.optionId===option.optionId||inventory.purchase) && sameForwardingLine(stored,input))return stored;
   fail(stored?'NUMBER_SELECTION_CHANGED':'FORWARDING_INVENTORY_UNAVAILABLE');
  }
  if(!input||Object.keys(input).sort().join(',')!=='carrier,mode,optionId,publicNumber,simRef')fail('INVALID_FORWARDING_CHOICE');
  const row=choice;
  if(!row)fail('NUMBER_SELECTION_UNAVAILABLE');
  const saved=row.selected;
  if(saved && (saved.strategy!=='forward_existing'||saved.optionId!==input.optionId||!sameForwardingLine(saved,input)))
   fail('NUMBER_SELECTION_CHANGED');
  if(saved && supportedForwarding(saved,service.now()))return saved;
  const option=saved||row.options?.find(o=>o.optionId===input.optionId);
  if(!option||(!saved && row.expiresAt<=new Date()))fail('NUMBER_SELECTION_UNAVAILABLE');
  const selected=await checkForwardingSupport(q.app.locals.journeyCarrierEligibility,id,option,input,service.now());
  if(!forwardingProvidersAvailable(q.app.locals))throw Object.assign(Error(),{journeyCode:'LINE_VERIFICATION_UNAVAILABLE',status:503});
  const filter=saved?{'selected.optionId':saved.optionId,'selected.supportExpiresAt':saved.supportExpiresAt}:
   {selected:{$exists:false},'options.optionId':option.optionId,expiresAt:{$gt:new Date()}};
  const result=await choices.updateOne({_id:id,...filter},{$set:{selected,...(!saved?{activationKey:randomUUID()}:{})}});
  if(!result.matchedCount){
   const stored=(await choices.findOne({_id:id}))?.selected;
   if(stored?.optionId===selected.optionId&&sameForwardingLine(stored,selected)&&supportedForwarding(stored,service.now()))return stored;
   fail('NUMBER_SELECTION_CHANGED');
  }
  return selected;
 }));
 router.post('/options/select',run(async({q,id,choices})=>{
  const row=await choices.findOne({_id:id});
  if(row?.selected?.strategy==='forward_existing')fail('NUMBER_SELECTION_CHANGED');
  if(row?.selected?.optionId===q.body?.optionId&&row?.selected)return row.selected;
  const option=row?.options.find(x=>x.optionId===q.body?.optionId);
  if(!option||row.selected||row.expiresAt<=new Date())fail('NUMBER_SELECTION_UNAVAILABLE');
  const updated=await choices.updateOne({_id:id,selected:{$exists:false},'options.optionId':option.optionId,expiresAt:{$gt:new Date()}},
   {$set:{selected:option,activationKey:randomUUID()}});
  if(!updated.modifiedCount){
   const stored=(await choices.findOne({_id:id}))?.selected;
   if(stored?.optionId===option.optionId && stored.strategy!=='forward_existing')return stored;
   fail('NUMBER_SELECTION_CHANGED');
  }
  return option;
 }));
 router.post('/resume',run(async({q,id,choices,service})=>{
  const row=await choices.findOne({_id:id});
  if(!row?.selected)fail('NUMBER_SELECTION_REQUIRED');
  let account=await service.repository.account(id);
  if(account?.terms.version!==JOURNEY_OFFER_VERSION)fail('JOURNEY_OFFER_REQUIRED');
  if(account.status==='PREACTIVATION' && account.journeySetupIntentId){
   try{await service.confirmPayment(id,{setupIntentId:account.journeySetupIntentId});}
   catch(error){
    if(error.code!=='PAYMENT_METHOD_REQUIRED')throw error;
    return {state:'PAYMENT_METHOD_PENDING',optionId:row.selected.optionId,nextAction:{type:'RESUME_PAYMENT_METHOD',method:'POST',path:'/api/billing/payment-method/setup'}};
   }
   account=await service.repository.account(id);
  }
  if(account.status==='PAYMENT_METHOD_VERIFIED'){
   const authority=await service.provisioningAuthority(id);
   if(!authority.authorized)fail('PAYMENT_CONFIRMATION_REQUIRED');
   const selection=row.selected,keep=selection.strategy==='forward_existing',strategy=keep?'forward_existing':'new_number';
   if(keep&&!supportedForwarding(selection,service.now()))fail('FORWARDING_SUPPORT_EXPIRED');
   const sourceFilter=keep?{forwardFromNumber:{$in:[null,selection.publicNumber]},forwardingCarrier:{$in:[null,'',selection.carrier]}}:{};
   const ownerFilter={_id:id,productType:'individual',staffOnlyAccount:{$ne:true},accountDeletedAt:null,
     ...sourceFilter,numberStrategy:{$in:[null,strategy]},phoneNumberStrategy:{$in:[null,strategy]}};
   await Barber.updateOne({...ownerFilter,phoneSetupIntentId:null},{$set:{phoneSetupIntentId:row.activationKey,
    phoneSetupStartedAt:new Date(),numberStrategy:strategy,phoneNumberStrategy:strategy,...(keep?{forwardFromNumber:selection.publicNumber,forwardingCarrier:selection.carrier}:{})}});
   const owner=await Barber.findOne(ownerFilter).select('numberStrategy phoneSetupIntentId').lean();
   if(owner?.phoneSetupIntentId!==row.activationKey||owner.numberStrategy!==strategy)fail('PHONE_STRATEGY_CHANGED');
   const purchase=keep&&selection.optionId?.startsWith('forward-')&&q.app.locals.forwardingInventory?.purchase;
   if(purchase){
    const pending=await purchase.acquire(id,selection);
    if(pending)return pending;
   }
   let assigned;
   try{assigned=await assignOwnerPhone(id,{BarberModel:Barber,AssignmentModel:Assignment,SubscriptionModel:Subscription,
    env:process.env,commercial:service,provisioningOptions:keep&&row.forwardingInventoryKey?q.app.locals.forwardingInventory.options(id):optionsForOwner(id)});}catch(error){
    if(!purchase)throw error;
    return {state:'PROVISIONING_RECOVERY',reasonCode:'ASSIGNMENT_RECONCILIATION_REQUIRED',optionId:selection.optionId,
     nextAction:{type:'RESUME_NUMBER_CLAIM',method:'POST',path:'/api/number/resume'}};
   }
   if(assigned.status!=='assigned')return {state:'CLAIM_PENDING',optionId:row.selected.optionId,
    ...(purchase?{nextAction:{type:'RESUME_NUMBER_CLAIM',method:'POST',path:'/api/number/resume'}}:{})};
   if(assigned.number!==row.selected.number)fail('ASSIGNMENT_MISMATCH');
   await service.activate(id,row.activationKey);
  }
  const current=await service.status(id);
  if(current.status==='TRIALING'||current.status==='ACTIVE'){
   const progress=await journeyCalendarProgress(Barber.db.db,id);
   return {state:current.status,optionId:row.selected.optionId,...(row.selected.strategy==='forward_existing'?{publicNumber:row.selected.publicNumber,forwardingDestination:row.selected.number}:{}),...progress};
  }
  const nextAction=current.status==='ACTIVATION_PENDING'
   ? {type:'WAIT_FOR_SERVER_CONFIRMATION',method:'GET',path:'/api/billing/subscription/lifecycle'}:null;
  return {state:current.status,optionId:row.selected.optionId,nextAction};
 }));
 return router;
}
