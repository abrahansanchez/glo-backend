import {supportedForwarding} from './phone/JourneyForwarding.js';
import {JOURNEY_OFFER_VERSION} from './billing/CommercialPolicy.js';
import {hasBookableCatalogueFacts} from './onboardingReadinessService.js';
import {provisionDedicatedInboundRoutingNumber} from './phoneNumberProvisioningService.js';
import {validatePaymentFirstProvisioningGate} from './paymentFirstProvisioningGate.js';
import {effectiveOwnerSubscription,ownerSubscription} from './billing/SubscriptionOffer.js';
import {createBusinessCanary} from './booking/BusinessCanary.js';
import {forwardingBindingInvalidation} from './phone/ForwardingConfirmation.js';
const fail=code=>Object.assign(Error(code),{code,reasonCode:code});
export async function assignOwnerPhone(barberId,{BarberModel,AssignmentModel,SubscriptionModel,env={},canary,commercial,provision=provisionDedicatedInboundRoutingNumber,provisioningOptions={},now=()=>new Date()}={}){
 const authorize=async()=>{
  const b=await BarberModel.findById(barberId);if(!b)throw fail('BARBER_NOT_FOUND');if(b.staffOnlyAccount)throw fail('OWNER_ACCOUNT_REQUIRED');if(!b.phoneSetupIntentId)throw fail('PHONE_SETUP_NOT_STARTED');if(!hasBookableCatalogueFacts(b))throw fail('BUSINESS_SETUP_INCOMPLETE');
  const sub=await ownerSubscription(SubscriptionModel,b),assignment=await AssignmentModel.findOne({barberId,role:'inbound_routing'}).lean();
  if(!assignment&&[b.twilioNumber,b.assignedTwilioNumber,b.inboundRoutingNumber].some(Boolean))throw fail('LEGACY_NUMBER_RECONCILIATION_REQUIRED');
  const business=b.toObject?b.toObject():{...b};if(b.productType==='shop')await (canary||createBusinessCanary({connection:BarberModel.db,now})).assert(String(barberId),'BOOKING');else business.subscriptionStatus=effectiveOwnerSubscription(b,sub,now()).status;
  const strategy=b.numberStrategy||b.phoneNumberStrategy,gate=validatePaymentFirstProvisioningGate(business,{strategy,assignment,subscription:sub,env,preactivation:await commercial?.provisioningAuthority(String(barberId))});if(!gate.ok)throw fail(gate.code);
  if(assignment?.status==='failed'&&assignment.failureClass==='terminal')throw fail('PROVISIONING_TERMINAL_FAILURE');
  if(assignment?.retryAfter&&+new Date(assignment.retryAfter)>+now())throw fail('PROVISIONING_RETRY_PENDING');
  return {b,strategy};
 };
 const first=await authorize();
 if(commercial?.repository&&(await commercial.repository.account(String(barberId)))?.terms?.version===JOURNEY_OFFER_VERSION){
  const row=await BarberModel.db.db.collection('journeynumberchoices').findOne({_id:String(barberId)});
  if(!row?.selected?.number||first.strategy!==(row.selected.strategy||'new_number')||first.strategy==='forward_existing'&&(first.b.forwardFromNumber!==row.selected.publicNumber||first.b.forwardingCarrier!==row.selected.carrier))throw fail('NUMBER_SELECTION_REQUIRED');
  if(first.strategy==='forward_existing'&&!supportedForwarding(row.selected,commercial.now()))throw fail('FORWARDING_SUPPORT_EXPIRED');
  provisioningOptions={...provisioningOptions,selectedNumber:row.selected.number,neverRepeatPurchase:true};
 }
 const routing=await provision(barberId,{...provisioningOptions,BarberModel,AssignmentModel,env,now,authorize});
 const current=await authorize();if(current.strategy!==first.strategy)throw fail('PHONE_STRATEGY_CHANGED');
 if(routing.status!=='assigned')return {status:routing.status,number:null};
 const a=routing.assignment;if(String(a.barberId)!==String(barberId)||a.role!=='inbound_routing'||a.status!=='assigned'||a.numberKey!==a.phoneNumber||!/^\+[1-9]\d{7,14}$/.test(a.phoneNumber||''))throw fail('ASSIGNMENT_NOT_ASSIGNED');
 const forwardingChanged=first.strategy==='forward_existing'&&current.b.forwardToNumber!==a.phoneNumber;
 const fields=first.strategy==='new_number'?{twilioNumber:a.phoneNumber,assignedTwilioNumber:a.phoneNumber,twilioSid:a.providerSid}:{...(forwardingChanged?forwardingBindingInvalidation():{}),forwardToNumber:a.phoneNumber,...(forwardingChanged||['not_started','routing_ready',undefined,null].includes(current.b.forwardingStatus)?{forwardingStatus:'routing_ready'}:{})};
 // Do not overwrite a conflicting historical assignment or a concurrently replaced strategy.
 if(first.strategy==='new_number'&&[current.b.twilioNumber,current.b.assignedTwilioNumber].some(v=>v&&v!==a.phoneNumber))throw fail('BARBER_ROUTING_NUMBER_CONFLICT');
 const updated=await BarberModel.updateOne({_id:barberId,numberStrategy:first.strategy,inboundRoutingNumber:a.phoneNumber,inboundRoutingSid:a.providerSid},{$set:fields});
 if(updated.matchedCount!==1)throw fail('PHONE_STRATEGY_CHANGED');
 return {status:'assigned',number:a.phoneNumber,sid:a.providerSid,nextAction:'REFRESH_READINESS'};
}
