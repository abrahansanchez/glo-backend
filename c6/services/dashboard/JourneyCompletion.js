import {journeyCalendarProgress} from '../journeyCalendarProgress.js';
import {JOURNEY_OFFER_VERSION} from '../billing/CommercialPolicy.js';
import {lineBinding} from '../phone/JourneyLineVerification.js';

const contract='independent-dashboard-v1';
export const dashboardAction=id=>({type:'READY',method:'GET',path:'/api/booking/v1/businesses/'+id+'/dashboard'});
const eligibleOwner=b=>Boolean(b && b.productType==='individual' && !b.staffOnlyAccount && !b.accountDeletedAt);
export function savedCompletion(owner) {
 const receipt=owner?.journeyDashboardReceipt;
 return eligibleOwner(owner) && receipt?.version===contract && receipt.ownerId===String(owner._id) && receipt.completedAt ? receipt : null;
}

// Historical proof that this owner reached first home. Every subsequent
// Dashboard data read still goes through the current workspace and billing gates.
export async function completionEvidence({Barber,owner,account,calendar,credential=process.env.TWILIO_PUSH_CREDENTIAL_SID,allowSimulated=false,guidedRequired=false,now=new Date()}) {
 if(!eligibleOwner(owner)||account?.businessId!==String(owner._id)||account.terms?.version!==JOURNEY_OFFER_VERSION||
    !['TRIALING','ACTIVE'].includes(account.status)||!account.journeyLine?.assignmentId)return null;
 const id=String(owner._id), db=Barber.db.db;
 const currentCalendar=calendar||await journeyCalendarProgress(db,id);
 if(currentCalendar.nextAction.type!=='CHECK_DEVICE_REGISTRATION'||(!currentCalendar.calendarId&&!currentCalendar.calendarSkipped))return null;
 if(!credential)return null;
 const [line,device]=await Promise.all([
  db.collection('phonenumberassignments').findOne({_id:account.journeyLine.assignmentId,barberId:owner._id,
   phoneNumber:account.journeyLine.phoneNumber,providerSid:account.journeyLine.providerSid,role:'inbound_routing',status:'assigned'}),
  db.collection('journeyvoicedevices').findOne({ownerId:id,state:'SDK_REGISTERED',credential,expiresAt:{$gt:now}})
 ]);
 if(!line||!device)return null;
 const binding=lineBinding(owner,line,'activation');
 if(!binding.configured||(binding.bridgeNumber && account.journeyLine.publicNumber!==binding.publicNumber))return null;
 const probe=await db.collection('journeylineprobes').findOne({ownerId:id,revision:binding.revision},{sort:{createdAt:-1,_id:-1}});
 if(probe?.state!=='VERIFIED'||probe.direction!=='activation'||probe.publicNumber!==binding.publicNumber||
    probe.bridgeNumber!==binding.bridgeNumber||probe.providerSid!==line.providerSid||!probe.callId||
    !(probe.evidenceMode==='CARRIER_OBSERVED'||allowSimulated&&probe.evidenceMode==='SIMULATED'))return null;
 if(binding.bridgeNumber && (probe.simRef!==account.journeyLine.simRef||probe.carrier!==account.journeyLine.carrier||
    probe.mode!==account.journeyLine.mode))return null;
 if(guidedRequired){
  if(!probe.guided||!probe.outboundSid||!probe.verifiedAt)return null;
  return {version:contract,ownerId:id,completedAt:now,publicNumber:binding.publicNumber,calendarId:currentCalendar.calendarId??null,
   assignmentId:String(line._id),probeId:String(probe._id),callOutcome:'AI_CALL_ENDED',evidenceMode:probe.evidenceMode};
 }
 const call={barberId:owner._id,callSid:probe.callId};
 const [human,assistant]=await Promise.all([
  db.collection('calltranscripts').findOne({...call,outcome:'HUMAN_ANSWERED',callEndedAt:{$type:'date'}},{projection:{_id:1}}),
  db.collection('voicecallrecords').findOne({...call,finalized:true,finalizedAt:{$type:'date'},outcome:'CALL_ENDED',
   'metadata.provider':'retell'},{projection:{_id:1}})
 ]);
 if(!human&&!assistant)return null;
 return {version:contract,ownerId:id,completedAt:now,publicNumber:binding.publicNumber,calendarId:currentCalendar.calendarId,
  assignmentId:String(line._id),probeId:String(probe._id),callOutcome:human?'HUMAN_ANSWERED':'AI_CALL_ENDED',evidenceMode:probe.evidenceMode};
}

export function journeyDashboard({Barber,workspace}) {
 return async(req,res)=>{
  const id=String(req.user?._id);
  if(id!==req.params.businessId||!eligibleOwner(req.user))return res.status(403).json({code:'OWNER_ACCOUNT_REQUIRED'});
  let receipt=savedCompletion(req.user);
  try{
   const service=req.app.locals.commercialBilling?.service;
   if(!service)return res.status(503).json({code:'DASHBOARD_UNAVAILABLE'});
   const account=await service.repository.account(id);
   if(account?.terms?.version!==JOURNEY_OFFER_VERSION)return res.status(404).json({code:'JOURNEY_NOT_AVAILABLE'});
   const from=workspace.now();
   const [context,schedule]=await Promise.all([
    workspace.context(id,id),
    workspace.range(id,id,{from:from.toISOString(),to:new Date(+from+86400000).toISOString(),calendarId:'OWNER'})
   ]);
   if(context.role!=='owner'||context.accountId!==id||context.businessId!==id)return res.status(403).json({code:'OWNER_ACCOUNT_REQUIRED'});
   if(!receipt){
    if(context.calendarIdentity?.state!=='READY'||context.ownerCalendarId!=='OWNER')return res.status(409).json({code:'OWNER_CALENDAR_REQUIRED'});
    const owner=await Barber.findById(id).lean();
    const proof=await completionEvidence({Barber,owner,account,credential:await req.app.locals.journeyVoiceCredential?.(id),guidedRequired:req.app.locals.guidedLineRequired===true,allowSimulated:req.app.locals.journeySimulatedCompletion===true});
    if(!proof)return res.status(409).json({code:'JOURNEY_EVIDENCE_INCOMPLETE'});
    const filter={_id:owner._id,productType:'individual',staffOnlyAccount:{$ne:true},accountDeletedAt:null,journeyDashboardReceipt:null,
     inboundRoutingNumber:owner.inboundRoutingNumber,inboundRoutingSid:owner.inboundRoutingSid,forwardFromNumber:owner.forwardFromNumber??null,
     forwardingConfigurationVersion:owner.forwardingConfigurationVersion??null};
    const saved=await Barber.findOneAndUpdate(filter,{$set:{journeyDashboardReceipt:proof}},{new:true,timestamps:false}).lean();
    receipt=savedCompletion(saved||await Barber.findById(id).lean());
    if(!receipt)return res.status(409).json({code:'JOURNEY_STATE_CHANGED'});
   }
   return res.json({data:{businessId:id,completion:receipt,context,schedule}});
  }catch(error){
   const denied=['FORBIDDEN','CANARY_NOT_ADMITTED','OWNER_ACCOUNT_REQUIRED'].includes(error?.code||error?.reasonCode);
   return res.status(denied?403:503).json({code:denied?'FORBIDDEN':'DASHBOARD_UNAVAILABLE',...(receipt&&!denied?{completion:receipt}:{})});
  }
 };
}
