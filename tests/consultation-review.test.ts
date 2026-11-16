import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { TarvenRuntime } from './helpers/runtime.ts';
import { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';
import { parseWorldConsultation } from '../src/tarven/llm-driver.ts';
async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
  const ctx = new Context();
  ctx.provide('workspaceRegistry' as any, { create: async () => ({id:'workspace'}) } as any);
  const runtime = new TarvenRuntime(dir,{llmDriver:new FixtureLlmDriver()});
  const service = new TarvenService(ctx,runtime);
  const {game} = await service.gamesCoCreateStart({skipInitialLlmGreeting:true,dshSessionId:'guide'});
  await service.gamesCoCreateDraft({gameId:game.gameId,worldSummary:'世界',playerName: '阿舟', protagonistSummary:'主角',openingSummary:'开场'});
  await service.gamesConfirmCoCreation({gameId:game.gameId});
  await service.bind({gameId:game.gameId,dshSessionId:'story'});
  const controller=new AbortController();
  const input={...service.resolve('story'),parentSessionId:'story',nativeCallId:'native-call',signal:controller.signal,worldContext:'世界',roleInStory:'朋友',name:'大厅',spaceType:'大厅',owner:'公会',parentSceneId:null,context:'规则'};
  const state=()=>service.consultationsState({dshSessionId:'story'})[0];
  async function ready() { for(let i=0;i<100;i++){const r=state();if(r && ['pending','failed'].includes(r.status))return r;await new Promise(r=>setImmediate(r));}throw Error('not ready'); }
  const decide=(action:string,preference='')=>{const r=state();return service.consultationsDecide({dshSessionId:'story',id:r.id,version:r.version,action,preference});};
  return {runtime,service,controller,input,state,ready,decide,cleanup:()=>fs.rmSync(dir,{recursive:true,force:true})};
}
for(const tool of ['design_character','consult_scene','consult_world']) test(`${tool} waits, retries without publication and accepts once`,async()=>{
 const f=await fixture();try{
  const method=tool==='design_character'?'design':tool==='consult_scene'?'consultScene':'consultWorld';
  const inputs:any[]=[];
  const pending=f.service.reviews.run(tool,f.input,async a=>{inputs.push(a);return f.service[method](a);});
  let settled=false;pending.then(()=>{settled=true;});
  await f.ready();assert.equal(settled,false);assert.equal(f.runtime.world.listEntityCards(f.input.gameId).length,0);
  if(tool==='consult_scene') assert.equal(f.runtime.world.scenes.position(f.input.gameId,f.input.chapterId).current,null);
  assert.equal(inputs[0].revisionContext,undefined);
  f.decide('retry');await f.ready();assert.equal(f.state().version,2);assert.match(inputs[1].revisionContext,/retry/);
  assert.equal(f.runtime.world.listEntityCards(f.input.gameId).length,0);
  f.decide('accept');f.decide('accept');
  const result=await pending;assert.equal(result.reviewStatus,'accepted');assert.equal(f.runtime.world.listEntityCards(f.input.gameId).length,1);
  if(tool==='consult_scene'){const scene=f.runtime.world.scenes.get(f.input.gameId,result.toolCallId);assert.equal(scene.owner,'公会');assert.equal(scene.parentSceneId,null);assert.equal(f.runtime.world.scenes.position(f.input.gameId,f.input.chapterId).current,result.toolCallId);}
  assert.throws(()=>f.decide('reject'),/更新|中断/);
 }finally{f.cleanup();}
});
test('failure can retry; rejection and cancellation never publish',async()=>{
 const f=await fixture();try{
  let fail=true;
  const pending=f.service.reviews.run('consult_scene',f.input,a=>{if(fail)throw Error('failure');return f.service.consultScene(a);});
  await f.ready();assert.equal(f.state().status,'failed');assert.throws(()=>f.decide('accept'),/有效/);
  fail=false;f.decide('retry');await f.ready();f.decide('reject');assert.equal((await pending).reviewStatus,'rejected');
  assert.equal(f.runtime.world.listEntityCards(f.input.gameId).length,0);
  const next=f.service.reviews.run('consult_scene',{...f.input,nativeCallId:'next'},a=>f.service.consultScene(a));
  const rejected=assert.rejects(next);f.controller.abort();await rejected;
  assert.equal(f.service.consultationsState({dshSessionId:'story'})[1].status,'cancelled');
 }finally{f.cleanup();}
});
test('world parser rejects zero and multiple candidates',async()=>{
 const out=await new FixtureLlmDriver().consultWorld({agentPrompt:'',worldSummary:'',characterSummary:'',plotSummary:'',input:{gameId:'game',context:'world'}});
 assert.equal(parseWorldConsultation(out).proposals.length,1);
 assert.throws(()=>parseWorldConsultation({...out,proposals:[]}));
 assert.throws(()=>parseWorldConsultation({...out,proposals:[...out.proposals,...out.proposals]}));
});
test('preferences persist with the exact proposal, and restored waits are inert',async()=>{
 const f=await fixture();try{
  const process=f.runtime.observers.processFeedback.bind(f.runtime.observers);
  f.runtime.observers.processFeedback=async(event,execution)=>{assert.equal(execution?.parentSessionId,'story');assert.ok(execution?.signal instanceof AbortSignal);return process(event,execution);};
  const pending=f.service.reviews.run('consult_scene',f.input,a=>f.service.consultScene(a));
  await f.ready();const r=f.state();
  assert.throws(()=>f.service.consultationsDecide({dshSessionId:'guide',id:r.id,version:1,action:'accept'}),/不存在/);
  f.decide('reject','希望空间更加开阔');await pending;
  for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));
  const player=f.runtime.world.getGame(f.input.gameId).gameId;
  const feedback=f.runtime.store.listEvents(player,{kind:'Feedback'}).at(-1)!;
  assert.equal((feedback.payload as any).scope,'long_term');
  assert.equal(feedback.target.id,`${r.id}:1`);
  assert.match((feedback.payload as any).freeText,/空间更加开阔/);
  const {ConsultationReviews}=await import('../plugins/dsh-tarven-plugin/src/consultation-review.ts');
  const restored=new ConsultationReviews(f.service);
  assert.equal(restored.state({dshSessionId:'story'})[0].status,'rejected');
  const next=f.service.reviews.run('consult_scene',{...f.input,nativeCallId:'next'},a=>f.service.consultScene(a));
  for(let i=0;i<20;i++)await new Promise(r=>setImmediate(r));
  const interrupted=new ConsultationReviews(f.service);
  assert.equal(interrupted.state({dshSessionId:'story'})[1].status,'cancelled');
  const stopped=assert.rejects(next);f.service.reviews.dispose();await stopped;
 }finally{f.cleanup();}
});

test('preference retry waits for success, retains proposal on failure and reuses feedback', async () => {
  const f = await fixture();
  try {
    let generated = 0, release!: (result: any) => void;
    const seen: string[] = [];
    f.runtime.observers.processFeedback = async event => {
      seen.push(event.eventId);
      return new Promise(resolve => { release = resolve; });
    };
    const run = f.service.reviews.run('consult_scene', f.input, a => { generated++; return f.service.consultScene(a); });
    const original = await f.ready();
    const retry = f.decide('retry', '更开阔');
    assert.equal(f.decide('retry', '更开阔'), retry);
    assert.equal(f.state().processingPreference, true);
    assert.equal(generated, 1);
    const failure = assert.rejects(retry, /偏好/);
    release({ result: 'failed' }); await failure;
    assert.equal(f.state().version, 1);
    assert.deepEqual(f.state().output, original.output);
    assert.equal(f.state().processingPreference, false);
    const next = f.decide('retry', '更开阔');
    release({ result: 'updated' }); await next;
    await f.ready();
    assert.equal(generated, 2);
    assert.equal(seen[0], seen[1]);
    f.decide('reject'); await run;
  } finally { f.cleanup(); }
});

test('background feedback acknowledges before analysis and failures remain session-local without replay', async () => {
  const f = await fixture();
  try {
    (f.service as any).host.agents = { get: () => ({}) };
    const releases: ((result: any) => void)[] = [];
    let calls = 0;
    f.runtime.observers.processFeedback = async () => { calls++; return new Promise(resolve => releases.push(resolve)); };
    const ack = await f.service.feedback({ dshSessionId: 'story', gameId: f.input.gameId, freeText: '更开阔' });
    assert.equal(ack.accepted, true);
    assert.ok(f.runtime.store.listEvents(f.input.gameId, { kind: 'Feedback' }).some(e => e.eventId === ack.feedbackEventId));
    const correction = await f.service.preferenceCorrection({ dshSessionId: 'story', gameId: f.input.gameId, scope: 'long_term', directive: '更细腻' });
    assert.ok('accepted' in correction && correction.accepted);
    releases[0]({ result: 'failed' }); releases[1]({ result: 'updated' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await f.service.state({ dshSessionId: 'story' })).feedbackFailures.length, 1);
    assert.equal((await f.service.state({ dshSessionId: 'guide' })).feedbackFailures.length, 0);
    f.state(); f.state(); assert.equal(calls, 2);
    const restored = new TarvenService(new Context(), f.runtime);
    assert.equal((await restored.state({ dshSessionId: 'story' })).feedbackFailures.length, 0);
    assert.equal(calls, 2);
    await assert.rejects(f.service.feedback({ dshSessionId: 'story', gameId: 'wrong' }));
    assert.equal(calls, 2);
  } finally { f.cleanup(); }
});

test('accept and reject with preferences settle while their background analysis is pending', async () => {
  for (const action of ['accept', 'reject']) {
    const f = await fixture();
    try {
      let release!: (value: any) => void;
      f.runtime.observers.processFeedback = async () => new Promise(resolve => { release = resolve; });
      const run = f.service.reviews.run('consult_scene', f.input, a => f.service.consultScene(a));
      await f.ready(); f.decide(action, '更开阔');
      assert.equal((await run).reviewStatus, action === 'accept' ? 'accepted' : 'rejected');
      release({ result: 'updated' });
      await new Promise(resolve => setImmediate(resolve));
    } finally { f.cleanup(); }
  }
});
