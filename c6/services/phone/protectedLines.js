// Read from the trusted process environment only. No mobile request can supply this policy.
export function protectedLines() {
  let policy;
  try { policy = JSON.parse(process.env.C6_PROTECTED_LINES_JSON); } catch {}
  const isLine = n => typeof n === 'string' && /^\+1[2-9]\d{9}$/.test(n);
  const suffixes = policy?.purchaseExcludedSuffixes;
  if (!isLine(policy?.borrowedLine) || !isLine(policy?.authorizedCaller) ||
      policy.borrowedLine === policy.authorizedCaller || !Array.isArray(suffixes) ||
      suffixes.length < 4 || suffixes.some(s => typeof s !== 'string' || !/^\d{4}$/.test(s)) ||
      new Set(suffixes).size !== suffixes.length || !suffixes.includes(policy.borrowedLine.slice(-4))) {
    throw Object.assign(new Error('PROTECTED_LINE_CONFIGURATION_REQUIRED'), { code: 'PROTECTED_LINE_CONFIGURATION_REQUIRED' });
  }
  return policy;
}
