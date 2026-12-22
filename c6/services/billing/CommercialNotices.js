// No timers/provider construction. Explicitly invoked by an authorized worker composition.
export async function drainCommercialNotices({db,email,enabled=false,now=()=>new Date(),limit=20,deadlineMs=10000,businessId}){
 if(!enabled)return {processed:0,dispatch:'DISABLED'};
 if(typeof email?.send!=='function')return {processed:0,dispatch:'EMAIL_TRANSPORT_REQUIRED'};
 if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('INVALID_LIMIT');if(!Number.isInteger(deadlineMs)||deadlineMs<1||deadlineMs>10000)throw Error('INVALID_DEADLINE');let processed=0;
 for(let i=0;i<limit;i++){
 const row=await db.collection('billingcommercialoutbox').findOneAndUpdate({status:'PENDING',...(businessId?{businessId}:{})},{$set:{status:'DISPATCHING',claimedAt:now()}},{sort:{createdAt:1,_id:1},returnDocument:'after'});if(!row)break;
 await db.collection('billingcommercialoutbox').updateOne({_id:row._id},{$set:{inAppVisible:true}});
 const controller=new AbortController();let timer;try{const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(Error('EMAIL_DEADLINE'));},deadlineMs);});const result=await Promise.race([email.send({businessId:row.businessId,template:row.kind,threshold:row.threshold,idempotencyKey:row._id,signal:controller.signal}),timeout]);await db.collection('billingcommercialoutbox').updateOne({_id:row._id,status:'DISPATCHING'},{$set:{status:result?.accepted===true?'EMAIL_ACCEPTED':'DELIVERY_UNCONFIRMED',emailDelivered:false}});}catch{await db.collection('billingcommercialoutbox').updateOne({_id:row._id,status:'DISPATCHING'},{$set:{status:'DELIVERY_UNKNOWN',emailDelivered:false}});}finally{clearTimeout(timer);}processed++;
 }
 return {processed};
}
