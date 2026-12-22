import {validPreactivation} from './billing/CommercialPolicy.js';
import {shopConfiguration} from './booking/staff/ShopPolicy.js';
import {
  deriveSetupReadiness,
  isNewIndividualOnboardingEnabled,
} from "./onboardingReadinessService.js";

export const LAUNCH_NUMBER_STRATEGIES = Object.freeze(["new_number", "forward_existing"]);

export function validatePaymentFirstProvisioningGate(barber, {
  strategy,
  assignment = null,
  env = process.env,
  subscription,
  preactivation,
} = {}) {
  const normalizedStrategy = String(strategy || "").trim().toLowerCase();

  if (!normalizedStrategy || !["new_number", "forward_existing", "port_existing"].includes(normalizedStrategy)) {
    return fail("INVALID_STRATEGY", 400, "strategy must be 'new_number' or 'forward_existing'");
  }

  if (!LAUNCH_NUMBER_STRATEGIES.includes(normalizedStrategy)) {
    return fail("STRATEGY_UNAVAILABLE", 409, "This number strategy is not available in this launch flow.");
  }

  const shop=barber?.productType==='shop';
  if (!shop&&!isNewIndividualOnboardingEnabled(barber, env)) {
    return fail("NEW_ONBOARDING_NOT_ENABLED", 404, "New Individual onboarding is not enabled for this account.");
  }

  if(shop&&env.GLO_SHOP_ONBOARDING_ENABLED!=='true')return fail("SHOP_SETUP_NOT_AVAILABLE",409,"Shop setup is not enabled.");
  if(shop&&!shopConfiguration(env).configured)return fail("SHOP_COMMERCIAL_CONFIGURATION_UNAVAILABLE",409,"Shop commercial configuration is unavailable.");

  const readiness = deriveSetupReadiness(barber, { assignment, env, productTypeOverride:shop?"shop":"individual",subscription });
  if (!readiness.billing.commercialReady && !validPreactivation(barber,preactivation)) {
    return fail("PAYMENT_REQUIRED", 402, "A trialing or active subscription is required before phone provisioning.");
  }

  if (!readiness.business.complete) {
    return fail("BUSINESS_SETUP_INCOMPLETE", 409, "Complete business setup before choosing a number strategy.", {
      incomplete: readiness.business.incomplete,
    });
  }

  if (!readiness.phone.phoneSetupIntentId) {
    return fail("PHONE_SETUP_NOT_STARTED", 409, "Start phone setup before choosing a number strategy.");
  }

  if (readiness.phone.strategyConflict) {
    return fail("RECOVERY_REQUIRED", 409, "Resolve phone recovery before choosing a number strategy.");
  }

  return { ok: true, strategy: normalizedStrategy, readiness };
}

function fail(code, status, message, details = {}) {
  return { ok: false, code, status, message, ...details };
}
