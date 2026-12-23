const heartbeats = new Map();

export function recordSweep(name, ok) {
  heartbeats.set(name, { ok, at: Date.now() });
}

export async function hostedHealth({db, production, signup = false, revision, billing}) {
  const now = Date.now();
  const recent = timestamp => timestamp && now - Number(timestamp) < 120000;
  const required = production ? ['release', 'closeout', 'push', 'guided'] : signup ? ['closeout', 'push', 'guided'] : [];
  const workers = { billing: Boolean(billing.enabled && recent(billing.lastSuccessAt) && !billing.lastError) };
  for (const name of required) {
    const beat = heartbeats.get(name);
    workers[name] = Boolean(beat?.ok && recent(beat.at));
  }
  const worker = Object.values(workers).every(Boolean);
  let booking = false, database = false;
  try {
    await db.command({ping:1}, {timeoutMS:1500});
    database = true;
    // Count distinct persisted proposals, so duplicate delivery counts only once.
    const failures = await db.collection('retellbookingproposals').find({
      status: {$in:['FAILED','UNKNOWN']}, updatedAt: {$gte:new Date(now-600000)}
    }, {projection:{_id:1}, maxTimeMS:1500}).limit(3).toArray();
    booking = failures.length < 3;
  } catch { /* A failed read must not report healthy. */ }
  return {service:'glo-c6', environment:production?'production':'engineering', revision,
    checkedAt:new Date().toISOString(), ready:database && worker && booking, worker, workers,
    booking, database, billingWorker:billing.enabled?'enabled':'disabled', workerError:billing.lastError};
}
