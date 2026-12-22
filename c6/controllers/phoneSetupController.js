import {savedForwardingChoice} from '../services/phone/JourneyForwarding.js';
import {JOURNEY_OFFER_VERSION} from '../services/billing/CommercialPolicy.js';
import Barber from '../models/Barber.js';import Assignment from '../models/PhoneNumberAssignment.js';import Subscription from '../models/Subscription.js';
import {projectPhoneSetup,requirePhoneStrategy} from '../services/phone/PhoneSetupProjection.js';
import {mobileErrorBody} from '../services/mobileErrors.js';
import {ownerSubscription} from '../services/billing/SubscriptionOffer.js';
export function createPhoneSetupHandler({BarberModel=Barber,AssignmentModel=Assignment,SubscriptionModel=Subscription,synthetic}={}){return async function(req,res){try{
 const b=await BarberModel.findById(req.user._id).lean();if(!b||b.staffOnlyAccount)return res.status(b?403:404).json({code:b?'OWNER_ACCOUNT_REQUIRED':'ACCOUNT_NOT_FOUND'});const [assignment,subscription]=await Promise.all([AssignmentModel.findOne({barberId:b._id,role:'inbound_routing'}).lean(),ownerSubscription(SubscriptionModel,b)]);
 const service=req.app.locals.commercialBilling?.service,commercial=service&&await service.repository.account(String(b._id))?await service.status(String(b._id)):null;
 const view=req.app.locals.guidedForwardingView?await req.app.locals.guidedForwardingView(BarberModel.db.db,b,assignment):b;
 const projection=projectPhoneSetup(view,{assignment,subscription,commercial,env:process.env,synthetic:synthetic??(process.env.NODE_ENV!=='production'||process.env.GLO_DEDICATED_GOOGLE_ACCEPTANCE==='true'||process.env.GLO_ALLOW_REAL_PHONE_SETUP!=='true')});
 if(commercial?.offerVersion===JOURNEY_OFFER_VERSION&&projection.forwarding){
  projection.forwarding.guidance={path:'/api/phone/verification/activation/guidance',restorationPath:'/api/phone/verification/restoration/guidance'};
  projection.forwarding.confirmationAction=null;
 }
 const answering=commercial?.answering||(req.app.locals.answeringControl?await req.app.locals.answeringControl.read(String(b._id),String(b._id)):null);projection.answering=answering;projection.service.answeringEnabled=answering?.answeringEnabled===true;return res.json({data:projection});
 }catch(e){return res.status(e.status||503).json(mobileErrorBody(e.code||'PHONE_SETUP_UNAVAILABLE',req.get('Accept-Language')));}};}
export const getPhoneSetup=createPhoneSetupHandler();
export async function savePhoneCarrier(req,res){try{
 const body=req.body;if(!body||Object.keys(body).sort().join(',')!=='carrier,mode'||!['T_MOBILE_US','OTHER'].includes(body.carrier)||body.carrier==='T_MOBILE_US'&&body.mode!=='UNCONDITIONAL'||body.carrier==='OTHER'&&body.mode!==null)return res.status(400).json({code:'INVALID_CARRIER_CONFIGURATION'});
 const b=await Barber.findById(req.user._id).lean();requirePhoneStrategy(b,'forward_existing');const filter={_id:b._id};for(const k of ['numberStrategy','phoneNumberStrategy'])filter[k]=b[k]===undefined?{$exists:false}:b[k];
 if(req.app?.locals?.commercialBilling?.service){
  const selected=await savedForwardingChoice(Barber.db.db,b._id);
  if(selected&&(body.carrier!==selected.carrier||body.mode!==selected.mode))return res.status(409).json({code:'FORWARDING_CONFIGURATION_CHANGED'});
 }
 const result=await Barber.updateOne(filter,{$set:{forwardingCarrier:body.carrier}});if(result.matchedCount!==1)return res.status(409).json({code:'PHONE_STRATEGY_CHANGED'});return res.json({data:{carrier:body.carrier,mode:body.mode,source:'OWNER_SELECTED',carrierVerified:false,forwardingVerificationUnchanged:true}});
 }catch(e){return res.status(e.status||503).json(mobileErrorBody(e.code||'CARRIER_CONFIGURATION_FAILED',req.get('Accept-Language')));}}
