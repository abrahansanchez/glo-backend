import {createHash} from 'node:crypto';
const clean=s=>s.replace(/\bBearer\s+\S+/gi,'[REDACTED]').replace(/\bsk-[A-Za-z0-9_-]{8,}/g,'[REDACTED]');
// Called only after authenticated webhook identity verification or an explicit
// server-authenticated provider read. Does not run lifecycle/usage/booking tools.
export async function retainRetellCallEvidence({row,call,event,Model,now=new Date(),origin='SIGNED_WEBHOOK',notifyOwner=false,session}){
 if(!row||row.providerCallId!==call?.call_id||row.agentId!==call.agent_id||(call.agent_version!==undefined&&row.agentVersion!==call.agent_version)||(call.metadata?.glo_registration_attempt!==undefined&&row.attemptId!==call.metadata.glo_registration_attempt))throw Error('CALL_EVIDENCE_IDENTITY_INVALID');
 if(call.data_storage_setting!=='everything')return {status:'STORAGE_NOT_AUTHORIZED'};
 if(notifyOwner&&!session)return Model.db.transaction(tx=>retainRetellCallEvidence({row,call,event,Model,now,origin,notifyOwner,session:tx}));
 const query=Model.findOne({callSid:row._id,barberId:row.businessId});
 const record=await (session?query.session(session):query).lean();
 if(notifyOwner&&!record&&event==='call_analyzed'&&call.call_analysis?.call_summary&&Number(call.end_timestamp)>+now-86400000)
  throw Error('FINALIZED_CALL_NOT_AVAILABLE_YET');
 if(!record||record.metadata?.provider!=='retell'||!record.retellExpiresAt||+new Date(record.retellExpiresAt)<=+now)return {status:'RETAINED_RECORD_UNAVAILABLE'};
 const customMessage=call.call_analysis?.custom_analysis_data?.confirmed_barber_message;
 const message=typeof customMessage==='string'?clean(customMessage.trim().slice(0,2000)):'';
 const set={};
 if(['call_ended','call_analyzed'].includes(event)||origin==='PROVIDER_READ'){
  const reason=/^[a-z][a-z0-9_]{0,79}$/.test(call.disconnection_reason||'')?call.disconnection_reason:null;
  set.retellTerminal={status:'ENDED',reasonCode:reason||record.retellTerminal?.reasonCode||null};
 }
 if(event==='call_analyzed'||origin==='PROVIDER_READ'&&call.call_analysis&&typeof call.call_analysis==='object'){
  const summary=typeof call.call_analysis?.call_summary==='string'&&call.call_analysis.call_summary.trim()?clean(call.call_analysis.call_summary.trim().slice(0,12000)):null;
  const confirmedMessage=message||record.retellAnalysis?.confirmedMessage;
  const displayed=confirmedMessage?[confirmedMessage,summary].filter(Boolean).join('\n\n'):summary;
  const payload={status:displayed?'AVAILABLE':'COMPLETE_NO_SUMMARY',summary:displayed,source:'RETELL',...(confirmedMessage?{confirmedMessage}:{})};
  const evidenceHash=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  if(record.retellAnalysis?.evidenceHash!==evidenceHash&&!(record.retellAnalysis?.status==='AVAILABLE'&&!summary&&!message))set.retellAnalysis={...payload,evidenceHash,observedAt:now,origin};
 }
 if(!Object.keys(set).length)return {status:'NO_ANALYSIS_EVIDENCE'};
 await Model.updateOne({_id:record._id,barberId:row.businessId,'metadata.provider':'retell',retellExpiresAt:{$gt:now}},{$set:set},{runValidators:true,...(session?{session}:{})});
 const analysis=set.retellAnalysis||record.retellAnalysis;
 if(notifyOwner&&record.finalized&&analysis?.status==='AVAILABLE'&&analysis.summary){
  const transcriptId=String(record._id),accountId=String(record.barberId);
  await Model.db.db.collection('ownerpushoutbox').updateOne({_id:`owner:${accountId}:call:${record.callSid}:AI_CALL_SUMMARY`},
   {$setOnInsert:{kind:'AI_CALL_SUMMARY',accountId,transcriptId,status:'PENDING',attempts:0,createdAt:now,nextAttemptAt:now}},{session,upsert:true});
 }
 return {status:'EVIDENCE_RETAINED',analysisStatus:set.retellAnalysis?.status||record.retellAnalysis?.status||'NOT_RECEIVED'};
}
