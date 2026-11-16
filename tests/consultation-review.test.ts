import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { TarvenRuntime } from './helpers/runtime.ts';
import { TarvenService } from '../plugins/dsh-tarven-plugin/src/service.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';
async function fixture(phase: 'co_creation' | 'playing' = 'playing') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
  const ctx = new Context();
  ctx.provide('workspaceRegistry' as any, { create: async () => ({id:'workspace'}) } as any);
  const runtime = new TarvenRuntime(dir,{llmDriver:new FixtureLlmDriver()});
  const service = new TarvenService(ctx,runtime);
  const {game} = await service.gamesCoCreateStart({skipInitialLlmGreeting:true,dshSessionId:'guide'});
  await service.gamesCoCreateDraft({gameId:game.gameId,worldSummary:'世界',playerName: '阿舟', protagonistSummary:'主角',openingSummary:'开场'});
  if (phase === 'playing') {
    await service.gamesConfirmCoCreation({gameId:game.gameId});
    await service.bind({gameId:game.gameId,dshSessionId:'story'});
  }
  const sessionId = phase === 'co_creation' ? 'guide' : 'story';
  const controller=new AbortController();
  const input={...service.resolve(sessionId),parentSessionId:sessionId,nativeCallId:'native-call',signal:controller.signal,worldContext:'世界',roleInStory:'朋友',name:'大厅',spaceType:'大厅',parentSceneId:null,context:'规则'};
  const state=()=>service.consultationsState({dshSessionId:sessionId})[0];
  async function ready() { for(let i=0;i<100;i++){const r=state();if(r && ['pending','failed'].includes(r.status))return r;await new Promise(r=>setImmediate(r));}throw Error('not ready'); }
  const decide=(action:string,preference='')=>{const r=state();return service.consultationsDecide({dshSessionId:sessionId,id:r.id,version:r.version,action,preference});};
  return {runtime,service,controller,input,state,ready,decide,cleanup:()=>fs.rmSync(dir,{recursive:true,force:true})};
}
for(const tool of ['design_character','consult_scene'] as const) test(`${tool} waits, retries without publication and accepts once`,async()=>{
 const f=await fixture();try{
  const method=tool==='design_character'?'design':'consultScene';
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

test('character acceptance replaces the simple subject with a new character',async()=>{
 const f=await fixture();try{
  const {StoryStore}=await import('../src/tarven/story-store.ts');
  const store=new StoryStore(f.runtime.workspaceRoot);
  store.upsert(f.input.gameId,{id:'simple-subject',name:'城镇门口一个胖胖的男人',kind:'individual',knownFacts:'在城镇门口卖水果，身材胖胖的'});
  store.transaction(f.input.gameId,data=>{data.chapters.push({id:'past',kind:'mainline',number:0,title:'此前',status:'archived',revision:0,characterIds:[],events:[{id:'past-event',chapterId:'past',text:'门口的男人帮助玩家挑选水果',ownerIds:['simple-subject'],participantIds:['simple-subject'],sourceRanges:[{startLine:1,endLine:1}]}]});});
  let request:any;
  const pending=f.service.reviews.run('design_character',{...f.input,subjectId:'simple-subject'},async a=>{const result=await f.service.design(a);request=a;return result;});
  await f.ready();assert.match(request.knownFacts,/在城镇门口卖水果，身材胖胖的/);assert.ok(store.subjects(f.input.gameId).find(s=>s.id==='simple-subject'));
  f.decide('accept');const result=await pending;
  assert.notEqual(result.characterId,'simple-subject');assert.equal(store.subjects(f.input.gameId).find(s=>s.id==='simple-subject'),undefined);assert.ok(store.subjects(f.input.gameId).find(s=>s.id===result.characterId));
  assert.deepEqual(store.events(f.input.gameId,'simple-subject'),[]);
  assert.equal(store.events(f.input.gameId,result.characterId)[0].text,'门口的男人帮助玩家挑选水果');
  assert.deepEqual(store.events(f.input.gameId,result.characterId)[0].participantIds,[result.characterId]);
  assert.match(f.runtime.world.listEntityCards(f.input.gameId).find(c=>c.id===result.characterId)!.content,/在城镇门口卖水果，身材胖胖的/);
  await assert.rejects(f.service.design({...f.input,subjectId:result.characterId}),/已有档案/);
 }finally{f.cleanup();}
});

test('scene consultant selects an existing simple owner from confirmed context without character design',async()=>{
 const f=await fixture();try{
  const {StoryStore}=await import('../src/tarven/story-store.ts');const store=new StoryStore(f.runtime.workspaceRoot);
  store.upsert(f.input.gameId,{id:'guild',name:'城镇公会',kind:'collective',knownFacts:'管理城镇公共设施'});
  await f.service.entitiesUpsert({gameId:f.input.gameId,entityType:'character',name:'值守员',summary:'负责开门'});
  const context=f.service.readSceneContext('story',{section:'subjects'});
  assert.ok(context.items?.some(s=>s.id==='guild'));
  const character=f.runtime.world.listEntityCards(f.input.gameId).find(c=>c.type==='character')!;
  assert.match(f.service.readSceneContext('story',{section:'subject',subjectId:character.id}).character!.content,/负责开门/);
  assert.throws(()=>f.service.readSceneContext('other-story',{section:'world'}),/未绑定/);
  f.runtime.observers.designCharacter=async()=>{throw Error('场景不应设计人物');};
  f.runtime.observers.consultScene=async request=>{
    assert.ok(request.ownershipContext?.subjects.some(s=>s.id==='guild'));
    assert.match(request.ownershipContext!.world,/世界/);
    assert.ok(request.ownershipContext?.characters.some(c=>c.id===character.id));
    assert.equal('ownerId' in request,false);
    return {toolCallId:'scene-existing',ownerId:'guild',sceneTemplate:{structure:'大厅',atmosphere:'明亮'}};
  };
  const before=store.subjects(f.input.gameId).length;
  const pending=f.service.reviews.run('consult_scene',f.input,a=>f.service.consultScene(a));
  await f.ready();assert.equal(f.state().output.scene.owner,'城镇公会');assert.equal(f.runtime.world.scenes.list(f.input.gameId).length,0);
  f.decide('accept');const result=await pending;
  assert.equal(result.scene.ownerId,'guild');assert.equal(store.subjects(f.input.gameId).length,before);
  for(const field of ['owner','ownerId','newSubject'])await assert.rejects(f.service.consultScene({...f.input,[field]:'override'}),/场景顾问决定/);
 }finally{f.cleanup();}
});

test('scene proposals create only simple subjects on acceptance and reject invalid owner references',async()=>{
 const f=await fixture();try{
  const {StoryStore}=await import('../src/tarven/story-store.ts');const store=new StoryStore(f.runtime.workspaceRoot);
  const before=store.subjects(f.input.gameId).length;
  const pending=f.service.reviews.run('consult_scene',f.input,a=>f.service.consultScene(a));
  await f.ready();assert.equal(store.subjects(f.input.gameId).length,before);f.decide('accept');
  const result=await pending;const owner=store.subjects(f.input.gameId).find(s=>s.id===result.scene.ownerId)!;
  assert.equal(owner.name,'公会');assert.equal('characterId' in owner,false);
  f.runtime.observers.consultScene=async()=>({toolCallId:'bad',ownerId:'not-present',sceneTemplate:{structure:'大厅',atmosphere:'明亮'}});
  await assert.rejects(f.service.consultScene({...f.input,deferPersistence:true}),/主体不存在/);
  assert.equal(store.subjects(f.input.gameId).length,before+1);
 }finally{f.cleanup();}
});

test('retired world reviews stay on disk but cannot block the composer or publish settings', async () => {
  const f = await fixture();
  try {
    const file = path.join(f.runtime.workspaceRoot, 'consultation-reviews.json');
    fs.writeFileSync(file, JSON.stringify([{ id: 'old-world', sessionId: 'guide', callId: 'old-call',
      tool: 'consult_world', gameId: f.input.gameId, version: 1, status: 'pending',
      output: { proposals: [{ title: '未接受的世界' }] }, history: [] }]));
    const { ConsultationReviews } = await import('../plugins/dsh-tarven-plugin/src/consultation-review.ts');
    const restored = new ConsultationReviews(f.service);
    assert.deepEqual(restored.state({ dshSessionId: 'guide' }), []);
    assert.throws(() => restored.decide({ dshSessionId: 'guide', id: 'old-world', version: 1, action: 'accept' }), /不存在/);
    await assert.rejects(restored.run('consult_world' as any, f.input, async () => {
      assert.fail('removed tools must never generate');
    }), /未知构思工具/);
    assert.equal(f.runtime.world.listEntityCards(f.input.gameId).length, 0);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved[0].status, 'cancelled');
    assert.equal(saved[0].output.proposals[0].title, '未接受的世界');
  } finally { f.cleanup(); }
});
