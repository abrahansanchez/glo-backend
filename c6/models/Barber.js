import mongoose from "mongoose";

const BarberSchema = new mongoose.Schema(
  {
    passwordLoginEnabled:{type:Boolean,default:true},
    sessionVersion:{type:Number,default:0},
    authIdentityRevision:{type:Number,default:0},
    accountProfileRevision:{type:Number,default:0},
    accountDeletedAt:{type:Date},
    staffOnlyAccount:{type:Boolean,default:false},
    activeWorkspaceId:{type:String,default:null},
    shopSetupRevision:{type:Number,default:0},
    shopBillingEventCreated:{type:Number,default:0},
    shopSubscriptionCreated:{type:Number,default:0},
    name: {
      type: String,
      required: true,
    },

    appleSubjectOnlySignup: {type:Boolean},
    email: {
      type: String,
      required() { return !(this.appleSubjectOnlySignup && this.passwordLoginEnabled === false && this.productType === "individual" && !this.staffOnlyAccount); },
    },

    phone: {
      type: String,
      default: null,
    },

    password: {
      type: String,
      required: true,
    },

    twilioNumber: {
      type: String,
      default: null,
    },

    assignedTwilioNumber: {
      type: String,
      default: null,
    },

    interimTwilioNumber: {
      type: String,
      default: null,
    },

    twilioSid: {
      type: String,
      default: null,
    },

    inboundRoutingNumber: {
      type: String,
      set: normalizeOptionalRoutingIdentity,
    },

    inboundRoutingSid: {
      type: String,
      set: normalizeOptionalRoutingIdentity,
    },

    pendingInboundRoutingNumber: {
      type: String,
      set: normalizeOptionalRoutingIdentity,
    },

    pendingInboundRoutingSid: {
      type: String,
      set: normalizeOptionalRoutingIdentity,
    },

    expoPushToken: {
      type: String,
      default: null,
    },

    expoPushUpdatedAt: {
      type: Date,
      default: null,
    },

    aiMode: {
      type: Boolean,
      default: true,
    },
    preferredLanguage: {
      type: String,
      enum: ["en", "es"],
      default: null,
    },

    voiceModel: {
      provider: { type: String, default: "ElevenLabs" },
      voiceId: { type: String, default: null },
    },

    // (kept for backward compatibility)
    voiceId: {
      type: String,
      default: null,
    },

    voiceSampleUrl: {
      type: String,
      default: null,
    },

    // ============================
    // 🔐 STRIPE SUBSCRIPTION FIELDS
    // ============================
    stripeCustomerId: {
      type: String,
      default: null,
    },

    stripeSubscriptionId: {
      type: String,
      default: null,
    },

    subscriptionStatus: {
      type: String,
      enum: ["active", "past_due", "canceled", "incomplete", "trialing"],
      default: "incomplete",
    },
    // ============================

    appointmentNotificationPolicyEnabled:{type:Boolean,default:false},
    notificationPolicyRevision:{type:Number,default:0},
    staffSchedulingEnabled:{type:Boolean,default:false},
    externalCalendarsRequired: {type:Boolean,default:false},
    externalCalendarExportConfigured: {type:Boolean,default:false},
    catalogueReplay: {type: new mongoose.Schema({request:String,revision:String},{_id:false}),default:undefined},
    bookingConfigurationFence: {type:Number,default:0},
    availability: {
      timezone: {
        type: String,
        default: "America/New_York",
      },

      businessHours: {
        mon: {
          open: { type: String, default: "09:00" },
          close: { type: String, default: "18:00" },
          isClosed: { type: Boolean, default: false },
        },
        tue: {
          open: { type: String, default: "09:00" },
          close: { type: String, default: "18:00" },
          isClosed: { type: Boolean, default: false },
        },
        wed: {
          open: { type: String, default: "09:00" },
          close: { type: String, default: "18:00" },
          isClosed: { type: Boolean, default: false },
        },
        thu: {
          open: { type: String, default: "09:00" },
          close: { type: String, default: "18:00" },
          isClosed: { type: Boolean, default: false },
        },
        fri: {
          open: { type: String, default: "09:00" },
          close: { type: String, default: "18:00" },
          isClosed: { type: Boolean, default: false },
        },
        sat: {
          open: { type: String, default: "10:00" },
          close: { type: String, default: "16:00" },
          isClosed: { type: Boolean, default: false },
        },
        sun: {
          open: { type: String, default: null },
          close: { type: String, default: null },
          isClosed: { type: Boolean, default: true },
        },
      },

      defaultServiceDurationMinutes: {
        type: Number,
        default: 30,
      },

      bufferMinutes: {
        type: Number,
        default: 0,
      },

      blackoutDates: [
        {
          date: { type: Date, required: true },
          reason: { type: String },
        },
      ],
    },

    journeyDashboardReceipt: {
      type: new mongoose.Schema({version:String,ownerId:String,completedAt:Date,publicNumber:String,calendarId:String,
        assignmentId:String,probeId:String,callOutcome:String,evidenceMode:String},{_id:false}),
      default: undefined,
    },
    onboarding: {
      stepMap: {
        type: Map,
        of: Boolean,
        default: {},
      },
      lastStep: {
        type: String,
        default: "welcome",
      },
      completedAt: {
        type: Date,
        default: null,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
    },

    onboardingContractVersion: {
      type: String,
      default: null,
    },

    productType: {
      type: String,
      enum: ["individual", "shop", null],
      default: null,
    },

    selectedIndividualPlanId: {
      type: String,
      default: null,
    },

    phoneSetupIntentId: {
      type: String,
      default: null,
    },

    phoneSetupStartedAt: {
      type: Date,
      default: null,
    },

    phoneNumberStrategy: {
      type: String,
      enum: ["new_number", "port_existing", "forward_existing"],
      default: null,
    },

    numberStrategy: {
      type: String,
      enum: ["new_number", "port_existing", "forward_existing"],
      default: null,
    },

    forwardFromNumber: {
      type: String,
      default: null,
    },

    forwardToNumber: {
      type: String,
      default: null,
    },

    forwardingEnabled: {
      type: Boolean,
      default: false,
    },

    forwardingLastToggledAt: {
      type: Date,
      default: null,
    },

    forwardingCarrier: {
      type: String,
      default: "",
    },

    forwardingConfigurationVersion: { type: String, default: null },
    forwardingOwnerConfirmation: {
      type: new mongoose.Schema({revision:String,confirmedAt:Date},{_id:false}),
      default: null,
    },

    forwardingStatus: {
      type: String,
      enum: [
        "not_started",
        "routing_ready",
        "activation_started",
        "verification_pending",
        "verified",
        "activation_failed",
      ],
      default: "not_started",
    },

    forwardingVerifiedAt: {
      type: Date,
      default: null,
    },

    verificationSessionId: {
      type: String,
      default: null,
    },

    verificationWindowExpiresAt: {
      type: Date,
      default: null,
    },

    verificationCodeDigest: {
      type: String,
      default: null,
    },

    verificationCodeAttempts: {
      type: Number,
      default: 0,
    },

    verificationMaxAttempts: {
      type: Number,
      default: 5,
    },

    verificationCallSid: {
      type: String,
      default: null,
    },

    porting: {
      status: {
        type: String,
        enum: ["draft", "submitted", "carrier_review", "approved", "completed", "rejected"],
        default: "draft",
      },
      submittedAt: {
        type: Date,
        default: null,
      },
      updatedAt: {
        type: Date,
        default: null,
      },
      rejectionReason: {
        type: String,
        default: "",
      },
      details: {
        type: mongoose.Schema.Types.Mixed,
        default: {},
      },
    },

    barberName: {
      type: String,
      default: null,
    },

    services: [
      {
        name: { type: String, required: true },
        price: { type: Number, default: null },
        priceMode: {type:String,enum:["VARIABLE","FIXED"]},
        durationMinutes: { type: Number, default: null },
        description: { type: String, default: "" },
        enabled: { type: Boolean, default: true },
        bookable: { type: Boolean, default: true },
        displayOrder: { type: Number, default: 0 },
      },
    ],

    receptionist: {
      greetingMode: { type: String, enum: ["default", "custom", null], default: null },
      greeting: {
        type: String,
        default: "",
      },
      instructions: {
        type: String,
        default: "",
      },
      liveTransferPreference: {
        type: String,
        enum: ["disabled", "pending", null],
        default: "disabled",
      },
    },

    setupCompletedViaCall: {
      type: Boolean,
      default: false,
    },

    setupCallCompletedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Federated owners may have no mailbox. Every actual email retains its uniqueness constraint.
BarberSchema.index({email:1},{name:'unique_contact_email',unique:true,partialFilterExpression:{email:{$type:'string'}}});
BarberSchema.index({ forwardToNumber: 1 });
BarberSchema.index(
  { inboundRoutingNumber: 1 },
  {
    unique: true,
    partialFilterExpression: { inboundRoutingNumber: { $type: "string", $gt: "" } },
  }
);
BarberSchema.index(
  { inboundRoutingSid: 1 },
  {
    unique: true,
    partialFilterExpression: { inboundRoutingSid: { $type: "string", $gt: "" } },
  }
);
BarberSchema.index(
  { pendingInboundRoutingNumber: 1 },
  {
    unique: true,
    partialFilterExpression: { pendingInboundRoutingNumber: { $type: "string", $gt: "" } },
  }
);
BarberSchema.index(
  { pendingInboundRoutingSid: 1 },
  {
    unique: true,
    partialFilterExpression: { pendingInboundRoutingSid: { $type: "string", $gt: "" } },
  }
);

const Barber = mongoose.model("Barber", BarberSchema);
export default Barber;

function normalizeOptionalRoutingIdentity(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed || undefined;
}
