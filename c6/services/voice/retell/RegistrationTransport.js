import {validOpeningAgent} from './OpeningVoice.js';
const endpoint = 'https://api.retellai.com/v2/register-phone-call';
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const safeError = code => Object.assign(new Error(code), { code });

// Explicit opt-in only; no environment reads or SDK retry machinery. Native fetch
// follows no redirects here. Neither request nor response envelopes are logged.
export function createRetellRegistrationTransport({ enabled = false, allowGreetingOverride = false, apiKey, http = globalThis.fetch, deadlineMs = 3000, hostedTools } = {}) {
  if (enabled !== true) return Object.freeze({ registerPhoneCall: async () => { throw safeError('RETELL_TRANSPORT_DISABLED'); } });
  if (typeof apiKey !== 'string' || !apiKey.length || /[\r\n]/.test(apiKey) || typeof http !== 'function'
    || !Number.isInteger(deadlineMs) || deadlineMs < 10 || deadlineMs > 10000) throw safeError('RETELL_TRANSPORT_CONFIGURATION_INVALID');
  return Object.freeze({
    async registerPhoneCall(payload, { signal } = {}) {
      const hasOverride = payload && Object.hasOwn(payload,'agent_override');
      const keys = hasOverride ? 'agent_id,agent_override,agent_version,direction,metadata' : 'agent_id,agent_version,direction,metadata';
      if (hasOverride) {
        const override = payload.agent_override;
        const message = override?.retell_llm?.begin_message;
        if (!allowGreetingOverride || Object.keys(override || {}).sort().join(',') !== 'agent,retell_llm'
          || !validOpeningAgent(override.agent)
          || Object.keys(override.retell_llm || {}).join(',') !== 'begin_message'
          || typeof message !== 'string' || !message.trim() || message.length > 240)
          throw safeError('RETELL_REGISTRATION_REQUEST_INVALID');
      }
      if (!payload || Object.keys(payload).sort().join(',') !== keys
        || !identifier(payload.agent_id) || !Number.isSafeInteger(payload.agent_version) || payload.agent_version < 0
        || payload.direction !== 'inbound' || !payload.metadata
        || Object.keys(payload.metadata).join(',') !== 'glo_registration_attempt'
        || !/^[a-f\d-]{36}$/.test(payload.metadata.glo_registration_attempt || '')) throw safeError('RETELL_REGISTRATION_REQUEST_INVALID');
      const controller = new AbortController();
      if (hostedTools) {
        const root='https://glo-backend-yaho.onrender.com/c6/api/voice/retell';
        const routes={read_business_context:'context',check_bundle_availability:'availability',prepare_booking:'prepare-booking',commit_booking:'commit-booking'};
        const tools=hostedTools[payload.agent_id+'@'+payload.agent_version];
        if(!Array.isArray(tools)||tools.length!==5||new Set(tools.map(t=>t.name)).size!==5||
          !tools.every(t=>t.name==='end_call'?t.type==='end_call':Object.hasOwn(routes,t.name)&&t.type==='custom'&&t.url===root+'/tools/'+routes[t.name]))
          throw safeError('HOSTED_RETELL_TOOLSET_INVALID');
        const waitingMessages={
          check_bundle_availability:"Briefly tell the caller you are checking the requested time, in the caller's current language. Availability is still unknown.",
          commit_booking:"Briefly tell the caller you are saving the appointment, in the caller's current language. Wait for the result before saying it is booked."
        };
        const conversationTools=tools.map(tool=>Object.hasOwn(waitingMessages,tool.name)?{
          ...tool,speak_before_execution:false,speak_during_execution:true,speak_after_execution:true,
          execution_message_type:'prompt',execution_message_description:waitingMessages[tool.name]
        }:tool);
        payload={...payload,agent_override:{
          agent:{...payload.agent_override?.agent,webhook_url:root+'/events'},
          retell_llm:{...payload.agent_override?.retell_llm,general_tools:conversationTools}}};
      }
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      let timer, reader;
      try {
        if (signal?.aborted) throw safeError('RETELL_REGISTRATION_ABORTED');
        return await Promise.race([
          (async () => {
            const response = await http(endpoint, { method: 'POST', redirect: 'error', signal: controller.signal,
              headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
            if (controller.signal.aborted) throw safeError('RETELL_REGISTRATION_ABORTED');
            if (response.status !== 201 && response.status !== 200) throw safeError('RETELL_REGISTRATION_HTTP_ERROR');
            if (!response.body?.getReader) throw safeError('RETELL_REGISTRATION_RESPONSE_INVALID');
            reader = response.body.getReader();
            const chunks = []; let size = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (controller.signal.aborted) throw safeError('RETELL_REGISTRATION_ABORTED');
              if (done) break;
              size += value.byteLength;
              if (size > 65536) throw safeError('RETELL_REGISTRATION_RESPONSE_INVALID');
              chunks.push(Buffer.from(value));
            }
            const r = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (r?.call_type !== 'phone_call' || !identifier(r.call_id) || r.agent_id !== payload.agent_id
              || r.agent_version !== payload.agent_version || r.call_status !== 'registered') throw safeError('RETELL_REGISTRATION_RESPONSE_INVALID');
            // Only validated identity leaves the transport, never arbitrary fields.
            return Object.freeze({ call_id: r.call_id, agent_id: r.agent_id, agent_version: r.agent_version, call_status: r.call_status });
          })(),
          new Promise((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(safeError('RETELL_REGISTRATION_ABORTED')), { once: true });
            timer = setTimeout(() => { controller.abort(); }, deadlineMs);
          }),
        ]);
      } catch { throw safeError('RETELL_REGISTRATION_OUTCOME_UNKNOWN'); }
      finally {
        clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.abort();
        // A cancellation failure must not expose its arbitrary error or mask ours.
        try { void reader?.cancel().catch(() => {}); } catch {}
      }
    },
  });
}
