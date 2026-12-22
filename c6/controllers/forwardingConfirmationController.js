import Barber from '../models/Barber.js';
import Assignment from '../models/PhoneNumberAssignment.js';
import {createBusinessCanary} from '../services/booking/BusinessCanary.js';
import {confirmOwnerForwarding,forwardingConfirmationError} from '../services/phone/ForwardingConfirmation.js';

export function createForwardingConfirmationHandler({BarberModel=Barber,AssignmentModel=Assignment,env=process.env,now=()=>new Date(),authorizeShop}={}){
 return async(req,res)=>{
  res.set?.('Cache-Control','no-store');
  try{
   const body=req.body;
   if(!req.user?._id)return res.status(401).json({code:'UNAUTHORIZED'});
   if(!body||Array.isArray(body)||Object.keys(body).sort().join(',')!=='businessId,confirmed,expectedRevision'||body.confirmed!==true)return res.status(400).json({code:'INVALID_FORWARDING_CONFIRMATION'});
   const f=await confirmOwnerForwarding({Barber:BarberModel,Assignment:AssignmentModel,accountId:req.user._id,businessId:body.businessId,expectedRevision:body.expectedRevision,now,authorizeShop:authorizeShop|| (async (id,session)=>{
    if(env.GLO_SHOP_ONBOARDING_ENABLED!=='true')throw forwardingConfirmationError('SHOP_SETUP_NOT_AVAILABLE');
    await createBusinessCanary({connection:BarberModel.db}).assert(id,'BOOKING',{session});
   })});
   return res.json({data:{contract:'owner-forwarding-confirmation-v1',businessId:body.businessId,forwarding:f,carrierForwardingChanged:false,answeringEstablished:false}});
  }catch(e){
   if(e.code==='CANARY_NOT_ADMITTED')return res.status(403).json({code:'BUSINESS_NOT_ADMITTED'});
   if(e.status&&/^[A-Z_]+$/.test(e.code||''))return res.status(e.status).json({code:e.code});
   return res.status(503).json({code:'FORWARDING_CONFIRMATION_UNAVAILABLE'});
  }
 };
}
export const confirmForwarding=createForwardingConfirmationHandler();
