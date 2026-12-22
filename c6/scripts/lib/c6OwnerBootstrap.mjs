/** C6 admits Independent owners only. Resolve an omitted initial product choice
 * on the normal authenticated bootstrap, including existing app sessions.
 */
export function c6OwnerBootstrap({Barber,Admission,resume,emit=record=>console.info(JSON.stringify(record))}) {
 return async function status(q,r,next){
  const owner=q.user;
  const mobile=q.query?.contract==='mobile-v1';
  if(mobile){
   const send=r.json.bind(r);
   r.json=body=>{
    const action=body?.data?.nextAction||body?.nextAction;
    emit({operation:'C6_MOBILE_STATUS',at:new Date().toISOString(),owner:String(owner._id).slice(-6),
     http:r.statusCode,nextAction:action?.type??null,reason:action?.reasonCode??body?.code??null});
    return send(body);
   };
  }
  try{
   if(owner.staffOnlyAccount||owner.accountDeletedAt)return r.status(403).json({code:'OWNER_ACCOUNT_REQUIRED'});
   if(mobile && owner.productType==null){
    const filter={_id:owner._id,productType:null,staffOnlyAccount:{$ne:true},accountDeletedAt:null};
    const result=await Barber.updateOne(filter,{$set:{productType:'individual'}},{runValidators:true});
    if(!result.matchedCount && !await Barber.exists({...filter,productType:'individual'}))
     return r.status(409).json({code:'PRODUCT_SELECTION_CONFLICT'});
   }else if(owner.productType!=='individual')return r.status(403).json({code:'OWNER_ACCOUNT_REQUIRED'});
   await Admission.updateOne({_id:String(owner._id)},{$setOnInsert:{enabled:true,revision:1,capabilities:['BOOKING','CALENDAR'],expiresAt:new Date(Date.now()+30*86400000)}},{upsert:true});
   return resume(q,r,next);
  }catch(e){return next(e);}
 };
}
