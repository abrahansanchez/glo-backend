import {savedForwardingChoice} from '../services/phone/JourneyForwarding.js';
import Barber from '../models/Barber.js';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { createBusinessCanary } from '../services/booking/BusinessCanary.js';
import {forwardingBindingInvalidation} from '../services/phone/ForwardingConfirmation.js';

// Configuration only: no provisioning, verification, billing or provider dispatch.
export const saveForwardingConfiguration = async (req, res) => {
  const reject = (status, code) => res.status(status).json({ code });
  try {
    if (!req.user?._id) return reject(401, 'UNAUTHORIZED');
    const body = req.body;
    if (!body || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body.forwardFromNumber !== 'string') return reject(400, 'INVALID_FORWARDING_CONFIGURATION');
    const input = body.forwardFromNumber.trim();
    // International prefix is explicit. No country/contact/routing-number fallback.
    const phone = input.length <= 40 && /^\+[0-9 ()-]+$/.test(input) ? parsePhoneNumberFromString(input) : null;
    if (!phone?.isValid() || phone.ext) return reject(400, 'INVALID_FORWARDING_PHONE');
    const barber = await Barber.findById(req.user._id).lean();
    if (!barber) return reject(404, 'BARBER_NOT_FOUND');
    if (barber.staffOnlyAccount) return reject(403, 'STAFF_OWNER_SETUP_NOT_REQUIRED');
    if (!['individual', 'shop'].includes(barber.productType)) return reject(409, 'PRODUCT_SELECTION_REQUIRED');
    if (barber.productType === 'shop') {
      if (process.env.GLO_SHOP_ONBOARDING_ENABLED !== 'true') return reject(409, 'SHOP_SETUP_NOT_AVAILABLE');
      await createBusinessCanary({connection: Barber.db}).assert(String(barber._id), 'BOOKING');
    }
    if ((barber.numberStrategy || barber.phoneNumberStrategy) !== 'forward_existing') return reject(409, 'FORWARDING_STRATEGY_REQUIRED');
    if(req.app?.locals?.commercialBilling?.service){
      const selected=await savedForwardingChoice(Barber.db.db,barber._id);
      if(selected&&phone.number!==selected.publicNumber)return reject(409,'FORWARDING_CONFIGURATION_CHANGED');
    }
    if (phone.number === barber.forwardToNumber || phone.number === barber.inboundRoutingNumber) return reject(400, 'SOURCE_EQUALS_ROUTING_NUMBER');
    if (phone.number === barber.forwardFromNumber) return res.json({forwardFromNumber: phone.number, changed:false, verificationInvalidated:false,ownerConfirmationInvalidated:false});
    const filter = {_id:barber._id};
    for (const key of ['productType','staffOnlyAccount','numberStrategy','phoneNumberStrategy','forwardFromNumber','forwardToNumber','inboundRoutingNumber','forwardingStatus','verificationSessionId','forwardingVerifiedAt','forwardingConfigurationVersion']) {
      filter[key] = barber[key] === undefined ? {$exists:false} : barber[key];
    }
    const previous = await Barber.findOneAndUpdate(filter, {$set:{
      ...forwardingBindingInvalidation(),forwardFromNumber:phone.number,
    }}, {new:false});
    if (!previous) return reject(409, 'FORWARDING_CONFIGURATION_CHANGED');
    return res.json({forwardFromNumber:phone.number, changed:true, verificationInvalidated:Boolean(previous.forwardingVerifiedAt || previous.verificationSessionId || previous.forwardingStatus === 'verified'),ownerConfirmationInvalidated:!!previous.forwardingOwnerConfirmation});
  } catch (err) {
    if (err?.code === 'CANARY_NOT_ADMITTED' || err?.status === 403 || err?.statusCode === 403) return reject(403, 'BUSINESS_NOT_ADMITTED');
    return reject(500, 'FORWARDING_CONFIGURATION_FAILED');
  }
};
