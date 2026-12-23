// The saved opening language selects a voice once, before the SIP bridge.
export function openingAgent(language) {
  const legacy = {language: language === 'es' ? 'es-419' : 'en-US'};
  const leoni = process.env.C6_RETELL_LEONI_VOICE_ID;
  if (!leoni || !['en', 'es'].includes(language)) return legacy;
  if (!/^custom_voice_[A-Za-z0-9_-]+$/.test(leoni)) throw Error('C6_OPENING_VOICE_CONFIGURATION_INVALID');
  return {
    language: language === 'es' ? ['es-419', 'en-US'] : ['en-US', 'es-419'],
    voice_id: language === 'es' ? leoni : 'retell-Kate'
  };
}

export function validOpeningAgent(agent) {
  if (!agent) return false;
  if (Object.keys(agent).sort().join(',') === 'language') {
    return ['en-US', 'es-419'].includes(agent.language);
  }
  if (Object.keys(agent).sort().join(',') !== 'language,voice_id' || !Array.isArray(agent.language)) return false;
  const expected = openingAgent(agent.language[0] === 'es-419' ? 'es' : 'en');
  return Boolean(expected.voice_id) && agent.voice_id === expected.voice_id &&
    agent.language.length === 2 && agent.language.every((lang, i) => lang === expected.language[i]);
}
