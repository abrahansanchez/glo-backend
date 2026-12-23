import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {openingAgent,validOpeningAgent} from '../../c6/services/voice/retell/OpeningVoice.js';
import {createRetellRegistrationTransport} from '../../c6/services/voice/retell/RegistrationTransport.js';

test('overlapping calls keep their own opening, attempt and pinned agent', async t => {
  const previous=process.env.C6_RETELL_LEONI_VOICE_ID;
  t.after(()=>{if(previous===undefined)delete process.env.C6_RETELL_LEONI_VOICE_ID;else process.env.C6_RETELL_LEONI_VOICE_ID=previous;});
  delete process.env.C6_RETELL_LEONI_VOICE_ID;
  assert.deepEqual(openingAgent('es'),{language:'es-419'});
  process.env.C6_RETELL_LEONI_VOICE_ID=previous || 'custom_voice_fixtureLeoni';
  assert.deepEqual(openingAgent(null),{language:'en-US'});
  assert.equal(validOpeningAgent({voice_id:'unapproved',language:['es-419','en-US']}),false);
  let release;
  const overlap=new Promise(resolve=>{release=resolve;});
  const wire=new Map();
  const transport=createRetellRegistrationTransport({enabled:true,allowGreetingOverride:true,apiKey:'fixture',http:async(_url,request)=>{
    const data=JSON.parse(request.body),id=data.metadata.glo_registration_attempt;
    wire.set(id,data);
    if(wire.size===2)release();
    await overlap;
    return Response.json({call_type:'phone_call',call_id:'call_'+id,agent_id:data.agent_id,agent_version:data.agent_version,call_status:'registered'});
  }});
  const owners=[['en','Hello from Pine Street.','retell-Kate'],['es','Hola, gracias por llamar a Sol.',process.env.C6_RETELL_LEONI_VOICE_ID]];
  await Promise.all(owners.map(async ([language,greeting,voice])=>{
    const id=randomUUID();
    await transport.registerPhoneCall({agent_id:'fixture_booking_agent',agent_version:1,direction:'inbound',metadata:{glo_registration_attempt:id},
      agent_override:{agent:openingAgent(language),retell_llm:{begin_message:greeting}}});
    assert.deepEqual(wire.get(id).agent_override,{agent:{voice_id:voice,language:language==='en'?['en-US','es-419']:['es-419','en-US']},retell_llm:{begin_message:greeting}});
  }));
});
