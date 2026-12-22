import Stripe from "stripe";

const pilotNoEffects=process.env.GLO_INDEPENDENT_PILOT_ENABLED==='true'&&process.env.GLO_COMMERCIAL_PROVIDER_EXECUTION_ENABLED!=='true';
if (!process.env.STRIPE_SECRET_KEY&&!pilotNoEffects) {
  throw new Error("STRIPE_SECRET_KEY missing");
}

export const stripe = pilotNoEffects?Object.freeze({}):new Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: "2023-10-16",
});
