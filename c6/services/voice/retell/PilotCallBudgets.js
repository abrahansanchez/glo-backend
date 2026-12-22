// A new durable, per-parent call admission for the customer pilot. No sandbox runs.
export const pilotVoiceBudgetCollection='independentpilotcalladmissions';
export async function pilotVoiceIndexes(db,{apply=false}={}){
 const rows=db.collection(pilotVoiceBudgetCollection),key={businessId:1},options={name:'one_active_pilot_call',unique:true,partialFilterExpression:{active:true}};
 if(apply)await rows.createIndex(key,options);
 if(!(await rows.indexes()).some(i=>JSON.stringify(i.key)===JSON.stringify(key)&&i.unique&&i.partialFilterExpression?.active===true))
  throw Error('PILOT_CALL_INDEX_REQUIRED');
}
export function pilotCallBudgets({db,businessId,now=()=>new Date(),maxCallSeconds=120,abandonedBeforeAnswer}){
 if(![120,300].includes(maxCallSeconds))throw Error('CALL_BOUND_REQUIRED');
 const rows=db.collection(pilotVoiceBudgetCollection);
 const parentId=id=>/^CA[a-f0-9]{32}$/.test(id||'');
 const query=id=>({_id:id,businessId});
 return {
  async claim({parentCallSid,ownerEpoch}){
   if(!parentId(parentCallSid))return false;
   const at=now();
   await rows.updateMany({businessId,active:true,leaseUntil:{$lte:at}},{$set:{active:false,endedAt:at}});
   const insert=()=>rows.insertOne({...query(parentCallSid),parentCallSid,ownerEpoch,active:true,status:'CLAIMED',
    bridgeDurationSeconds:maxCallSeconds,setupExpiresAt:new Date(+at+25000),leaseUntil:new Date(+at+(maxCallSeconds+40)*1000)});
   try{await insert();return true;}catch(e){if(e?.code!==11000)throw e;}
   if(!abandonedBeforeAnswer)return false;
   const unbridged={businessId,active:true,status:'BRIDGE_RESERVED',childCallSid:{$exists:false}};
   const previous=await rows.findOne({...unbridged,_id:{$ne:parentCallSid}});
   if(!previous||!await abandonedBeforeAnswer(previous._id))return false;
   const released=await rows.updateOne({...unbridged,_id:previous._id,ownerEpoch:previous.ownerEpoch},
    {$set:{active:false,status:'ENDED',endedAt:now(),endReason:'TWILIO_PARENT_ENDED_BEFORE_ANSWER'}});
   if(!released.modifiedCount)return false;
   try{await insert();return true;}catch(e){if(e?.code===11000)return false;throw e;}
  },
  find:(_namespace,id)=>parentId(id)?rows.findOne(query(id)):null,
  async consume(id,attemptId,epoch){
   return (await rows.updateOne({...query(id),ownerEpoch:epoch,active:true,status:'CLAIMED',setupExpiresAt:{$gt:now()},
    registrationAttemptId:{$exists:false}},{$set:{registrationAttemptId:attemptId,providerDispatchClaimedAt:now()}})).modifiedCount===1;
  },
  reserve:(id,epoch,deadline)=>rows.findOneAndUpdate({...query(id),ownerEpoch:epoch,active:true,status:'CLAIMED',
   registrationAttemptId:{$exists:true},setupExpiresAt:{$gt:now()}},{$set:{status:'BRIDGE_RESERVED',bridgeExpiresAt:deadline}},
   {returnDocument:'after'}),
  screen:(_namespace,id,epoch,child,at)=>rows.findOneAndUpdate({...query(id),ownerEpoch:epoch,active:true,status:'BRIDGE_RESERVED',
   setupExpiresAt:{$gt:at},bridgeExpiresAt:{$gt:at},$or:[{childCallSid:{$exists:false}},{childCallSid:child}]},{$set:{childCallSid:child}},
   {returnDocument:'after'}),
  async releaseCompleted(parent,child){
   if(!parentId(parent)||!parentId(child))return;
   await rows.updateOne({...query(parent),childCallSid:child,status:'ENDED',active:true},{$set:{active:false}});
  },
  // Close the bridge immediately but keep the concurrency fence for the full
  // bounded lease. A delayed terminal callback must not overlap a new call.
  end:(_namespace,id,at)=>parentId(id)?rows.updateOne({...query(id),status:{$ne:'ENDED'}},{$set:{status:'ENDED',endedAt:at}}):null
 };
}
