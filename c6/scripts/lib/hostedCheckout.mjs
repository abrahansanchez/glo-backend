import {Types} from 'mongoose';
import {supportedForwarding,forwardingProvidersAvailable,sameForwardingLine} from '../../services/phone/JourneyForwarding.js';
export async function hostedClaim(db,locals,ownerId,session){
  const row=await db.collection('journeynumberchoices').findOne({_id:ownerId},{session,projection:{selected:1,forwardingInventoryKey:1,activationKey:1}});
  const choice=row?.selected;
  if((choice?.strategy==='forward_existing'||row?.forwardingInventoryKey)){
    if(!row.activationKey||choice?.strategy!=='forward_existing'||row.forwardingInventoryKey!==choice.number)
      return {reasonCode:'FORWARDING_CONFIGURATION_CHANGED'};
    if(!supportedForwarding(choice))return {reasonCode:'FORWARDING_SUPPORT_EXPIRED'};
    if(!locals?.forwardingInventory||!forwardingProvidersAvailable(locals))return {reasonCode:'LINE_VERIFICATION_UNAVAILABLE'};
    try{
      // option() verifies the configured Twilio account, voice capability and exact inbound route.
      if(choice.optionId?.startsWith('forward-')){
        if(!locals.forwardingInventory.purchase)return {reasonCode:'FORWARDING_CONFIGURATION_CHANGED'};
        await locals.forwardingInventory.purchase.review(ownerId,choice);
      }
      const inventory=await locals.forwardingInventory.option(ownerId,choice);
      if(inventory.number!==choice.number||inventory.optionId!==choice.optionId)return {reasonCode:'FORWARDING_CONFIGURATION_CHANGED'};
      const proof=await locals.journeyCarrierEligibility.check({ownerId,destination:choice.number,publicNumber:choice.publicNumber,
        carrier:choice.carrier,mode:choice.mode,simRef:choice.simRef,country:choice.country,lineType:choice.lineType,deviceModel:choice.deviceModel});
      if(proof.ownerId!==ownerId||proof.destination!==choice.number||!sameForwardingLine(proof,choice)||proof.activationSupported!==true||proof.restorationSupported!==true)
        return {reasonCode:'FORWARDING_CONFIGURATION_CHANGED'};
      const conflict=await db.collection('phonenumberassignments').findOne({barberId:{$ne:new Types.ObjectId(ownerId)},
        $or:[{numberKey:choice.number},{phoneNumber:choice.number},{providerSid:choice.optionId}]},{session,projection:{_id:1}});
      if(conflict)return {reasonCode:'FORWARDING_CONFIGURATION_CHANGED'};
      return {reasonCode:supportedForwarding(choice)?null:'FORWARDING_SUPPORT_EXPIRED'};
    }catch{return {reasonCode:'FORWARDING_CONFIGURATION_CHANGED'};}
  }
  return {reasonCode:'NUMBER_SELECTION_REQUIRED'};
}
