import {assignOwnerPhone} from '../services/ownerPhoneAssignment.js';
import PhoneNumberAssignment from '../models/PhoneNumberAssignment.js';
import Subscription from '../models/Subscription.js';
import Barber from "../models/Barber.js";

export const createAssignNumberHandler=({BarberModel=Barber,AssignmentModel=PhoneNumberAssignment,SubscriptionModel=Subscription,env=process.env,assign=assignOwnerPhone}={})=>async(req,res)=>{
 const id=req.user?._id||req.user?.id;if(!id)return res.status(401).json({code:'UNAUTHORIZED'});
 try{const result=await assign(id,{BarberModel,AssignmentModel,SubscriptionModel,env,commercial:req.app?.locals?.commercialBilling?.service});return res.status(result.status==='assigned'?200:202).json({message:result.status==='assigned'?'Number assigned':'Number assignment pending',status:result.status,number:result.status==='assigned'?{number:result.number,sid:result.sid}:null,data:result});}
 catch(e){const code=['BARBER_NOT_FOUND','OWNER_ACCOUNT_REQUIRED','NEW_ONBOARDING_NOT_ENABLED','PAYMENT_REQUIRED','SHOP_SETUP_NOT_AVAILABLE','SHOP_COMMERCIAL_CONFIGURATION_UNAVAILABLE','PHONE_SETUP_NOT_STARTED','BUSINESS_SETUP_INCOMPLETE','RECOVERY_REQUIRED','PROVISIONING_TERMINAL_FAILURE','PROVISIONING_RETRY_PENDING','PHONE_STRATEGY_CHANGED','BARBER_ROUTING_NUMBER_CONFLICT','LEGACY_NUMBER_RECONCILIATION_REQUIRED','CANARY_NOT_ADMITTED'].includes(e.code)?e.code:'NUMBER_ASSIGNMENT_FAILED';return res.status(code==='PAYMENT_REQUIRED'?402:code==='BARBER_NOT_FOUND'?404:code==='OWNER_ACCOUNT_REQUIRED'||code==='CANARY_NOT_ADMITTED'?403:409).json({code});}
};
export const assignNumberController=createAssignNumberHandler();

export const releaseNumberController = async (req, res) => {
  try {
    console.warn("[DIRECT_NUMBER_RELEASE_DISABLED]");

    const barberId = req.user?.id || req.user?._id;
    if (!barberId) {
      return res.status(401).json({ message: "Authentication required" });
    }

    return res.status(404).json({ error: "PHONE_NUMBER_RELEASE_UNAVAILABLE" });
  } catch (error) {
    console.error("❌ Release Controller Error:", error.message);
    res.status(500).json({ message: "Failed to release number", error: error.message });
  }
};
