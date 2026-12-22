import Idempotency from '../../models/IdempotencyKey.js';import {createHash} from 'node:crypto';
const fail=reasonCode=>Object.assign(Error(reasonCode),{reasonCode,code:reasonCode});
export function billingLedger(connection){if(connection.models.IdempotencyKey)return connection.models.IdempotencyKey;const schema=Idempotency.schema.clone();schema.set('autoCreate',false);schema.set('autoIndex',false);return connection.model('IdempotencyKey',schema);}
export async function billingCommand({Model,barberId,scope,key,facts,execute}){
 if(!/^[A-Za-z0-9_-]{16,128}$/.test(key||''))throw fail('IDEMPOTENCY_KEY_REQUIRED');
 const indexes=await Model.collection.indexes();if(!indexes.some(i=>JSON.stringify(i.key)===JSON.stringify({barberId:1,scope:1,key:1})&&i.unique&&!i.sparse&&!i.partialFilterExpression))throw fail('BILLING_INDEX_REQUIRED');
 const requestHash=createHash('sha256').update(JSON.stringify(facts)).digest('hex'),query={barberId,scope,key};let claimed=false;
 try{await Model.create({...query,statusCode:202,responseBody:{state:'PENDING',requestHash}});claimed=true;}catch(e){if(e.code!==11000)throw e;}
 if(!claimed){const old=await Model.findOne(query).lean();if(old?.responseBody?.requestHash!==requestHash)throw fail('IDEMPOTENCY_CONFLICT');if(old.responseBody.state==='READY')return {...old.responseBody.result,idempotentReplay:true};throw fail('BILLING_RECONCILIATION_REQUIRED');}
 try{const result=await execute();await Model.updateOne(query,{$set:{statusCode:200,responseBody:{state:'READY',requestHash,result}}});return result;}catch(e){await Model.updateOne(query,{$set:{statusCode:409,responseBody:{state:'UNKNOWN',requestHash}}}).catch(()=>{});throw fail('BILLING_RECONCILIATION_REQUIRED');}
}
