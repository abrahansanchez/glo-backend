import {commercialError as fail} from './CommercialPolicy.js';
// Called only from the existing raw-byte authenticated lifecycle route.
export async function ingestCommercialRetell({commercial,repository,event}){
 if(!commercial||!['call_ended','call_analyzed'].includes(event?.event))return;
 const call=event.call;if(!/^[A-Za-z0-9_-]{1,128}$/.test(call?.call_id||''))throw fail('USAGE_CALL_ID_REQUIRED');
 const row=await repository.Model.findOne({providerCallId:call.call_id}).lean();
 if(!row||row.agentId!==call.agent_id||call.agent_version!==undefined&&call.agent_version!==row.agentVersion)return;
 if(!await commercial.service.repository.account(row.businessId))return;
 if(!row.bridgeScreenedAt)throw fail('SCREENED_CALL_REQUIRED');
 if(!Number.isSafeInteger(call.start_timestamp)||!Number.isSafeInteger(call.end_timestamp))throw fail('USAGE_FACTS_REQUIRED');
 // Transfer recovery/accounting has not been approved: do not guess which seconds were AI.
 if(call.disconnection_reason==='call_transfer'){
  // Durable hold, not guessed AI seconds, a refunded allowance or a retry loop.
  await commercial.service.repository.db.collection('billingusageholds').updateOne({_id:'retell:'+call.call_id},{$setOnInsert:{businessId:row.businessId,callId:row._id,providerCallId:call.call_id,status:'RECONCILIATION_REQUIRED',reasonCode:'TRANSFER_USAGE_RECONCILIATION_REQUIRED'}},{upsert:true});
  return {status:'RECONCILIATION_REQUIRED',reasonCode:'TRANSFER_USAGE_RECONCILIATION_REQUIRED'};
 }
 await commercial.usage.settle({businessId:row.businessId,callId:row._id,providerCallId:call.call_id,connectedStartMs:call.start_timestamp,connectedEndMs:call.end_timestamp});
 const cost=call.call_cost;if(cost&&Number.isFinite(cost.combined_cost)&&cost.combined_cost>=0){const facts={combinedCostRaw:cost.combined_cost,unit:'PROVIDER_REPORTED',productCosts:Array.isArray(cost.product_costs)?cost.product_costs.slice(0,30).filter(p=>typeof p.product==='string'&&/^[a-z0-9_-]{1,80}$/i.test(p.product)&&Number.isFinite(p.cost)&&p.cost>=0).map(p=>({product:p.product,cost:p.cost,isTransferLeg:p.is_transfer_leg_cost===true})):[]};await commercial.service.repository.db.collection('billingusageevents').updateOne({_id:'retell:'+call.call_id,businessId:row.businessId},{$set:{providerCost:facts,costReconciliation:'CARRIER_AND_INVOICE_PENDING'}});}
}
