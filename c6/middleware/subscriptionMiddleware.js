import {effectiveOwnerSubscription} from '../services/billing/SubscriptionOffer.js';
import {shopEntitlement} from '../services/booking/staff/ShopPolicy.js';
import Barber from "../models/Barber.js";
import Subscription from "../models/Subscription.js";

/**
 * Ensures the authenticated barber has a valid subscription
 * Handles:
 * - active -> allowed
 * - trialing -> allowed
 * - past_due -> allowed ONLY within grace period
 * - incomplete -> blocked with INCOMPLETE
 * - canceled / missing -> blocked with SUBSCRIPTION_REQUIRED
 */
export const requireActiveSubscription = async (req, res, next) => {
  try {
    const barberId =
      req.barber?._id ||
      req.user?._id ||
      req.user?.id ||
      req.userId;

    console.log("[subscription] barberId resolved:", String(barberId));

    if (!barberId) {
      return res.status(401).json({
        code: "UNAUTHORIZED",
        message: "Authentication required",
      });
    }

    const barber =
      req.barber ||
      (await Barber.findById(barberId));

    console.log("[subscription] barber found:", String(barber._id), barber.email);

    if (!barber) {
      return res.status(404).json({
        code: "BARBER_NOT_FOUND",
        message: "Barber account not found",
      });
    }

    const subscription = await Subscription.findOne({
      barber: barber._id,
    }).sort({ createdAt: -1 });

    console.log("[subscription] subscription lookup result:", subscription ? subscription.status : "none");

    if (!subscription) {
      if (process.env.NODE_ENV === "development") {
        console.log(
          "[subscription] blocked",
          String(barber._id),
          "none"
        );
      }
      return res.status(403).json({
        code: "SUBSCRIPTION_REQUIRED",
        message: "Active subscription required to access this feature",
      });
    }

    if(subscription.commercialOfferVersion){
      const now=req.app?.locals?.commercialBilling?.service?.now?.()||new Date(),access=effectiveOwnerSubscription(barber,subscription,now);
      const lifecycle=req.app?.locals?.commercialBilling?.service;if(lifecycle){const state=await lifecycle.repository.account(String(barber._id));if(state){const current=await lifecycle.status(String(barber._id));if(!current.commercialReady)return res.status(403).json({code:current.accessReasonCode||'BILLING_RECONCILIATION_REQUIRED',reasonCode:current.accessReasonCode||'BILLING_RECONCILIATION_REQUIRED'});}}
      if(!access.commercialReady)return res.status(403).json({code:access.authority==='PAID_INVOICE_PENDING'?'PAID_INVOICE_PENDING':access.authority==='EXPIRED_TRIAL'?'TRIAL_EXPIRED':access.authority==='EXPIRED_SERVICE_PERIOD'?'SERVICE_PERIOD_EXPIRED':'SUBSCRIPTION_RECONCILIATION_REQUIRED',reasonCode:access.authority});
      if(barber.productType==='shop'&&!shopEntitlement(barber,subscription,process.env,now))return res.status(403).json({code:'SHOP_ENTITLEMENT_REQUIRED'});
      return next();
    }
    if(barber.productType==='shop'&&!shopEntitlement(barber,subscription))return res.status(403).json({code:'SHOP_ENTITLEMENT_REQUIRED'});
    if(subscription.commercialOfferVersion&&!subscription.commercialPaidPeriodVerified)return res.status(403).json({code:'PAID_INVOICE_PENDING'});
    if(subscription.commercialOfferVersion&&+new Date(subscription.currentPeriodEndsAt)<=Date.now())return res.status(403).json({code:'SERVICE_PERIOD_EXPIRED'});
    const { status, gracePeriodEndsAt } = subscription;

    if(subscription.reconciliationRequired)return res.status(403).json({code:'SUBSCRIPTION_RECONCILIATION_REQUIRED'});
    if(status==='trialing'&&(!gracePeriodEndsAt||+new Date(gracePeriodEndsAt)<=Date.now()))return res.status(403).json({code:'TRIAL_EXPIRED'});
    if (status === "active" || status === "trialing") {
      return next();
    }

    if (status === "past_due") {
      if (gracePeriodEndsAt && new Date() < gracePeriodEndsAt) {
        return next();
      }

      if (process.env.NODE_ENV === "development") {
        console.log(
          "[subscription] blocked",
          String(barber._id),
          status
        );
      }
      return res.status(403).json({
        code: "SUBSCRIPTION_PAST_DUE",
        message: "Payment overdue. Please update billing.",
      });
    }

    if (status === "incomplete") {
      if (process.env.NODE_ENV === "development") {
        console.log(
          "[subscription] blocked",
          String(barber._id),
          status
        );
      }
      return res.status(403).json({
        code: "INCOMPLETE",
        message: "Subscription setup incomplete. Please finish checkout.",
      });
    }

    if (process.env.NODE_ENV === "development") {
      console.log(
        "[subscription] blocked",
        String(barber._id),
        status
      );
    }
    return res.status(403).json({
      code: "SUBSCRIPTION_REQUIRED",
      message: "Active subscription required to access this feature",
    });
  } catch (err) {
    console.error("❌ Subscription middleware error:", err);
    return res.status(500).json({
      code: "SUBSCRIPTION_CHECK_FAILED",
      message: "Failed to verify subscription status",
    });
  }
};
