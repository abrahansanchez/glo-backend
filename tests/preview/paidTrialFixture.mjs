import {createHash} from 'node:crypto';
import {commercialOffer,JOURNEY_OFFER_VERSION} from '../../c6/services/billing/CommercialPolicy.js';

export function paidTrialFixture(fields) {
  const product='individual';
  const terms=commercialOffer(product,{version:JOURNEY_OFFER_VERSION});
  return {product,terms,acceptedAt:new Date(),termsHash:createHash('sha256').update(JSON.stringify(terms)).digest('hex'),
    status:'ACTIVE',launchState:'STANDARD',paidCycles:0,trialUsed:true,includedRemaining:0,reserved:0,debt:0,packs:[],...fields};
}
