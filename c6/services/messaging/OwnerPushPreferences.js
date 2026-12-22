const groups={AI_CALL_SUMMARY:'calls',MISSED_CALL:'calls',NEW_VOICEMAIL:'calls',APPOINTMENT_CREATED:'appointments',APPOINTMENT_CANCELLED:'appointments',APPOINTMENT_RESCHEDULED:'appointments',SUBSCRIPTION_ISSUE:'billing',USAGE_THRESHOLD:'billing'};
// Ordinary owner notifications only. Never governs VoIP/PushKit/CallKit or
// customer SMS consent. Call sites supply their existing authenticated owner ID.
export async function ownerPushDecision({db,accountId,type}){
 const group=groups[type];if(!group)return {allowed:true,reasonCode:null};
 if(typeof accountId!=='string'||!/^[a-f0-9]{24}$/.test(accountId))return {allowed:false,reasonCode:'OWNER_PUSH_BINDING_REQUIRED'};
 const row=await db.collection('accountpreferences').findOne({accountId});return {allowed:row?.ownerPush?.[group]!==false,reasonCode:row?.ownerPush?.[group]===false?'OWNER_PUSH_DISABLED':null};
}
