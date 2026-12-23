# Isolated signup on Render

Use the regular mobile journey with the Render API base ending in `/c6/api`. Installation is held pending hosted acceptance and a signed build that supports the following actions.

1. On this engineering profile only, attach `x-glo-signup-invite` to registration and provider authentication POST requests. Supply the invite privately at runtime. Redact the header from logs.
2. In **Keep my existing number**, complete the ordinary carrier lookup. With the owner's session, send `POST /c6/api/number/options/keep/destinations` with `{"publicNumber":"+12025550160"}`. Display the returned `data.numbers`. If the list is empty, allow another lookup.
3. Show the chosen destination, its purpose and the purchase confirmation before checkout. On explicit confirmation submit the ordinary Keep request with two additional fields, for example `"confirmedDestination":"+12025550161","confirmPurchase":true`. The business number remains the public number clients call. The backend checks that the destination is still available. Preserve the original choice through retries.
4. Complete Stripe sandbox checkout. Follow the server's existing claim/resume action. Only the confirmed selection can be purchased. On reopen, use the same session and onboarding read, and follow the returned action. A pending claim must recover the existing operation.
5. Verify the signed build's Production Voice registration, incoming-call webhook and receptionist evidence, then Dashboard and reopen. Record actual device and hosted results independently of fixture results.

The example numbers are fictional. Keep customer provisioning, existing Windows workers, and customer credentials separate from the isolated signup database.
