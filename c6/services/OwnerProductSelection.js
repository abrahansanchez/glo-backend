import {isNewIndividualOnboardingEnabled} from './onboardingReadinessService.js';
const failure=(status,code)=>Object.assign(new Error(code),{status,code});
// Initial owner selection only. This is not a subscription, migration or business conversion.
export function createOwnerProductSelection({Barber,Subscription,env={}}){
 return async(req,res)=>{
  try{
   const id=req.user?._id||req.user?.id;if(!id)return res.status(401).json({code:'UNAUTHORIZED'});
   const input=req.body;
   if(!input||Array.isArray(input)||Object.keys(input).join(',')!=='productType'||!['individual','shop'].includes(input.productType))throw failure(400,'INVALID_PRODUCT_SELECTION');
   const b=await Barber.findById(id).lean();if(!b)throw failure(404,'BARBER_NOT_FOUND');
   if(b.staffOnlyAccount)throw failure(403,'OWNER_ACCOUNT_REQUIRED');
   const selected=b.productType||null;
   if(selected&&selected!==input.productType)throw failure(409,'PRODUCT_CHANGE_REQUIRES_OWNER_ASSISTANCE');
   if(input.productType==='individual'?!isNewIndividualOnboardingEnabled(b,env):env.GLO_SHOP_ONBOARDING_ENABLED!=='true')throw failure(404,'PRODUCT_SELECTION_NOT_ENABLED');
   const response=(productType,replayed)=>({data:{businessId:String(b._id),productType,replayed,commercialActivation:'NOT_GRANTED'}});
   if(selected===input.productType)return res.json(response(selected,true));
   // Unclassified historical businesses may retain individual progress, never silently convert it to shop.
   if(input.productType==='shop'&&(b.services?.length||b.barberName||b.shopName||b.stripeCustomerId||b.stripeSubscriptionId||b.twilioNumber||b.assignedTwilioNumber||b.inboundRoutingNumber||b.phoneSetupIntentId||b.selectedIndividualPlanId||b.receptionist?.greeting||Object.values(b.onboarding?.stepMap||{}).some(Boolean)||await Subscription.findOne({barber:b._id}).select('_id').lean()))throw failure(409,'EXISTING_BUSINESS_CONVERSION_REQUIRES_OWNER_ASSISTANCE');
   const result=await Barber.updateOne({_id:b._id,productType:null,staffOnlyAccount:{$ne:true},...(b.updatedAt?{updatedAt:b.updatedAt}:{updatedAt:{$exists:false}})},{$set:{productType:input.productType}},{runValidators:true});
   if(result.matchedCount!==1){const current=await Barber.findById(b._id).lean();if(current&&!current.staffOnlyAccount&&current.productType===input.productType)return res.json(response(current.productType,true));throw failure(409,'PRODUCT_SELECTION_CONFLICT');}
   return res.json(response(input.productType,false));
  }catch(e){return res.status(e.status||503).json({code:e.status?e.code:'PRODUCT_SELECTION_UNAVAILABLE'});}
 };
}
