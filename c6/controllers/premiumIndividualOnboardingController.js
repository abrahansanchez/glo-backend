import {createHash} from 'node:crypto';
import {SETUP_CONTRACT_VERSION} from '../services/onboardingReadinessService.js';
import Barber from "../models/Barber.js";
import PhoneNumberAssignment from "../models/PhoneNumberAssignment.js";
import { INBOUND_ROUTING_ROLE } from "../services/phoneNumberProvisioningService.js";
import {
  premiumCatalogueRevision,
  applyPremiumProfile,
  applyPremiumReceptionist,
  applyPremiumSchedule,
  buildPremiumIndividualOnboardingDto,
  disablePremiumService,
  reorderPremiumServices,
  replacePremiumServices,
  selectPremiumIndividualPlan,
  updatePremiumService,
  validatePremiumAccess,
} from "../services/premiumIndividualOnboardingService.js";

async function loadOwnedContext(barberId) {
  const barber = await Barber.findById(barberId);
  if (!barber) return { barber: null, assignment: null };
  const assignment = await PhoneNumberAssignment.findOne({
    barberId,
    role: INBOUND_ROUTING_ROLE,
  }).lean();
  return { barber, assignment };
}

function userId(req) {
  return req.user?._id || req.user?.id || null;
}

function sendFailure(res, result) {
  return res.status(result.status || 400).json({
    ok: false,
    code: result.code || "PREMIUM_ONBOARDING_FAILED",
    message: result.message || "Premium onboarding request failed.",
    incomplete: result.incomplete || undefined,
  });
}

export async function getPremiumIndividualOnboarding(req, res) {
  try {
    const barberId = userId(req);
    if (!barberId) return res.status(401).json({ code: "UNAUTHORIZED", message: "Authentication required" });
    const { barber, assignment } = await loadOwnedContext(barberId);
    const access = validatePremiumAccess(barber);
    if (!access.ok) return sendFailure(res, access);
    return res.json(buildPremiumIndividualOnboardingDto(barber, { assignment }));
  } catch (err) {
    console.error("getPremiumIndividualOnboarding error:", err?.message || err);
    return res.status(500).json({ code: "PREMIUM_ONBOARDING_READ_FAILED", message: "Failed to load onboarding setup." });
  }
}

export async function savePremiumPlanSelection(req, res) {
  return mutate(req, res, (barber) => selectPremiumIndividualPlan(barber, { planId: req.body?.planId }));
}

export async function savePremiumProfile(req, res) {
  return mutate(req, res, (barber) => applyPremiumProfile(barber, req.body || {}));
}

async function mutateCatalogue(req,res,apply,replace=false) {
  try {
    const id=userId(req);if(!id)return res.status(401).json({code:'UNAUTHORIZED',message:'Authentication required'});
    // Read persisted IDs, not hydrated defaults that could invent identities for legacy rows.
    const observed=await Barber.findById(id).lean();
    const access=validatePremiumAccess(observed);if(!access.ok)return sendFailure(res,access);
    if(observed.staffOnlyAccount)return sendFailure(res,{status:403,code:'OWNER_ACCOUNT_REQUIRED'});
    const stored=observed.services||[];
    if(!Array.isArray(stored)||stored.some(row=>!row._id&&!row.id)||new Set(stored.map(row=>String(row._id||row.id))).size!==stored.length)return sendFailure(res,{status:409,code:'SERVICE_ID_MIGRATION_REQUIRED'});
    const expected=req.body?.expectedRevision;
    if(expected!==undefined&&(typeof expected!=='string'||! /^[a-f0-9]{64}$/.test(expected)))return sendFailure(res,{status:400,code:'INVALID_CATALOGUE_REVISION'});
    const replayable=replace && Array.isArray(req.body.services) && req.body.services.some(s=>s && s.id==null && s._id==null);
    const digest=replayable?createHash('sha256').update(JSON.stringify([expected,req.body.services])).digest('hex'):null;
    async function replay(document){
      if(!digest || document?.catalogueReplay?.request!==digest ||
         document.catalogueReplay.revision!==premiumCatalogueRevision(document))return false;
      const assignment=await PhoneNumberAssignment.findOne({barberId:id,role:INBOUND_ROUTING_ROLE}).lean();
      const onboarding=buildPremiumIndividualOnboardingDto(document,{assignment});
      res.json({ok:true,result:{ok:true,services:onboarding.services.items,revision:onboarding.services.revision},onboarding});
      return true;
    }
    if(await replay(observed))return;
    if(expected!==undefined&&expected!==premiumCatalogueRevision(observed))return sendFailure(res,{status:409,code:'CATALOGUE_CHANGED'});
    const copy={...observed,services:(observed.services||[]).map(row=>({...row}))},result=apply(copy);if(!result.ok)return sendFailure(res,result);
    // Mongo-native expression equality avoids schema defaults changing a legacy comparison.
    const services=copy.services.map(row=>row._id||row.id?row:{...row,_id:new Barber.base.Types.ObjectId()});
    const catalogueReplay=digest?{request:digest,revision:premiumCatalogueRevision({services})}:null;
    const updated=await Barber.findOneAndUpdate({_id:id,productType:{$ne:'shop'},staffOnlyAccount:{$ne:true},$expr:{$eq:[{$ifNull:['$services',[]]},{$literal:observed.services||[]}]}},{$set:{services,catalogueReplay,onboardingContractVersion:observed.onboardingContractVersion||SETUP_CONTRACT_VERSION},$inc:{bookingConfigurationFence:1}},{new:true,runValidators:true});
    if(!updated && await replay(await Barber.findById(id).lean()))return;
    if(!updated)return sendFailure(res,{status:409,code:'CATALOGUE_CHANGED',message:'Reload the current catalogue before editing.'});
    const assignment=await PhoneNumberAssignment.findOne({barberId:id,role:INBOUND_ROUTING_ROLE}).lean();
    const onboarding=buildPremiumIndividualOnboardingDto(updated,{assignment});
    return res.json({ok:true,result:{...result,...(result.services?{services:onboarding.services.items}:{}),...(result.service?{service:onboarding.services.items.find(row=>row.id===result.service.id)}:{}),revision:onboarding.services.revision},onboarding});
  }catch{return res.status(500).json({ok:false,code:'ONBOARDING_SAVE_UNCONFIRMED',message:'Read the saved setup before retrying.'});}
}

export async function replacePremiumServiceCatalog(req,res){return mutateCatalogue(req,res,b=>replacePremiumServices(b,req.body?.services),true);}

export async function patchPremiumService(req, res) {
  return mutateCatalogue(req, res, (barber) => updatePremiumService(barber, req.params?.id, req.body || {}));
}

export async function disablePremiumServiceCatalogItem(req, res) {
  return mutateCatalogue(req, res, (barber) => disablePremiumService(barber, req.params?.id));
}

export async function reorderPremiumServiceCatalog(req, res) {
  return mutateCatalogue(req, res, (barber) => reorderPremiumServices(barber, req.body?.orderedIds));
}

export async function savePremiumSchedule(req, res) {
  return mutate(req, res, (barber) => applyPremiumSchedule(barber, req.body || {}));
}

export async function savePremiumReceptionist(req, res) {
  return mutate(req, res, (barber) => applyPremiumReceptionist(barber, req.body || {}));
}

async function mutate(req, res, apply) {
  try {
    const barberId = userId(req);
    if (!barberId) return res.status(401).json({ code: "UNAUTHORIZED", message: "Authentication required" });
    const { barber, assignment } = await loadOwnedContext(barberId);
    const access = validatePremiumAccess(barber);
    if (!access.ok) return sendFailure(res, access);
    const result = apply(barber);
    if (!result.ok) return sendFailure(res, result);
    await barber.save();
    return res.json({
      ok: true,
      result,
      onboarding: buildPremiumIndividualOnboardingDto(barber, { assignment }),
    });
  } catch (err) {
    console.error("premium onboarding mutation error:", err?.message || err);
    return res.status(500).json({ code:'ONBOARDING_SAVE_UNCONFIRMED',message:'Read the saved setup before retrying.' });
  }
}
