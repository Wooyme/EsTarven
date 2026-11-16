import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SceneStore } from '../src/tarven/scenes.ts';
import { ChapterStore } from '../src/tarven/chapters.ts';
import { effectiveDialogue, installChapterSessions } from '../plugins/dsh-tarven-plugin/src/chapter-session.ts';
import { createRequire } from 'node:module';
const requireDsh = createRequire(new URL('../../deepseek-harness/packages/core/session/package.json', import.meta.url));
const { Session, SessionId } = requireDsh('@deepseek-ai/dsh-session');
const { createUserMessage, createAssistantMessage, createSystemMessage } = requireDsh('@deepseek-ai/dsh-llm');
function fixture() {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-chapters-'));
 fs.mkdirSync(path.join(root,'games','g'),{recursive:true});
 const store = new ChapterStore(root); store.initialize('g');
 return {root,store};
}
test('each kind is serial, kinds coexist, drafts stay private and publication survives restart', () => {
 const {root,store}=fixture(); try {
 const main=store.create('g',{kind:'mainline'},[]);
 const episode=store.create('g',{kind:'episode',characterIds:['a'],locationId:'b'},[{id:'a',type:'character'},{id:'b',type:'location'}]);
 assert.throws(()=>store.create('g',{kind:'mainline'},[]),/上一章/);
 assert.throws(()=>store.create('g',{kind:'episode'},[]),/上一章/);
 store.update('g',episode.id,c=>{c.status='review';c.draft='秘密';});
 assert.equal(store.archives('g').total,0);
 const draft=store.get('g',episode.id);
 assert.throws(()=>store.publish('g',episode.id,draft.revision-1,'修改后的总结'),/变化/);
 store.publish('g',episode.id,draft.revision,'修改后的总结');
 assert.equal(new ChapterStore(root).get('g',episode.id).archive,'修改后的总结');
 assert.equal(fs.readFileSync(path.join(root,'games/g/chapters',episode.id,'ARCHIVE.md'),'utf8'),'修改后的总结');
 assert.equal(store.get('g',main.id).status,'playing');
 assert.equal(store.archives('g').total,1);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test('episode rejects nonexistent characters and locations without creating a chapter',()=>{
 const {root,store}=fixture();try{
 assert.throws(()=>store.create('g',{kind:'episode',characterIds:['x'],locationId:'y'},[]));
 assert.equal(store.list('g').length,0);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('undo replaces the native surface in the same session without observer calls or file changes',async()=>{
 const {root,store}=fixture();try{
 const c=store.create('g',{kind:'mainline'},[]);store.bind('g',c.id,'s');
 const session=Session.create(SessionId('s'));
 session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'原操作'}]}),{surfaceOp:'append'});
 session.append('assistant/message',{turn:1,step:1,stream:[],message:createAssistantMessage({source:{provider:'test',model:'test'},content:[{type:'text',text:'旧正文'}]})},{surfaceOp:'append'});
 const before=fs.readFileSync(path.join(root,'games/g/chapters.json'),'utf8');
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id}),runtime:{world:{scenes:new SceneStore(root)},observers:{processFeedback:()=>{throw new Error('must not observe undo');}}}};
 const agent={session,id:'s',runMaintenance:async(fn:any)=>fn(new AbortController().signal)};
 installChapterSessions({on:()=>{},agents:{get:()=>agent},parallel:async()=>{}},service);
 await service.sessionEdit({dshSessionId:'s',action:'undo'});
 assert.equal(session.id,'s');assert.equal(effectiveDialogue(session).length,0);
 assert.equal(session.surface.nodes.length,1);
 assert.equal(fs.readFileSync(path.join(root,'games/g/chapters.json'),'utf8'),before);
 assert.equal(session.snapshotEvents().filter((e:any)=>e.type==='assistant/message').length,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('regeneration awaits the selected observer and feeds its result to the new native turn',async()=>{
 const {root,store}=fixture();try{
 const c=store.create('g',{kind:'mainline'},[]);store.bind('g',c.id,'s');
 const session=Session.create(SessionId('s'));
 session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'同一个动作'}]}),{surfaceOp:'append'});
 session.append('assistant/message',{turn:1,step:1,stream:[],message:createAssistantMessage({source:{provider:'test',model:'test'},content:[{type:'text',text:'不满意的回复'}]})},{surfaceOp:'append'});
 const calls:string[]=[];
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id}),runtime:{world:{scenes:new SceneStore(root),getGame:()=>({gameId:'p'})},store:{recordFeedback:(f:any)=>{calls.push('feedback');return f;}},observers:{processFeedback:async(f:any,execution:any)=>{assert.equal(execution.parentSessionId,'s');assert.ok(execution.signal instanceof AbortSignal);assert.equal(f.explicitDomain,'writing');calls.push('observed');return {result:'updated'};},readObserverFiles:()=>({summaryMd:'更简洁的文笔'})}}};
 const agent={session,id:'s',runMaintenance:async(fn:any)=>fn(new AbortController().signal),send:(message:any)=>{assert.equal(calls.at(-1),'observed');assert.match(JSON.stringify(session.deriveMessages()),/更简洁的文笔/);assert.equal(message.content[0].text,'同一个动作');calls.push('send');}};
 installChapterSessions({on:()=>{},agents:{get:()=>agent},parallel:async()=>{}},service);
 await service.sessionEdit({dshSessionId:'s',action:'regenerate',domain:'writing',reason:'简练一些'});
 assert.deepEqual(calls,['feedback','observed','send']);
 assert.equal(effectiveDialogue(session).length,0);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('failed observer leaves effective narrative intact and retry reuses feedback evidence',async()=>{
 const {root,store}=fixture();try{
 const c=store.create('g',{kind:'mainline'},[]);store.bind('g',c.id,'s');
 const session=Session.create(SessionId('s'));
 session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'动作'}]}),{surfaceOp:'append'});
 session.append('assistant/message',{turn:1,step:1,stream:[],message:createAssistantMessage({source:{provider:'test',model:'test'},content:[{type:'text',text:'保留原回复'}]})},{surfaceOp:'append'});
 let recorded=0;
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id}),runtime:{world:{scenes:new SceneStore(root),getGame:()=>({gameId:'p'})},store:{recordFeedback:(f:any)=>{recorded++;return f;}},observers:{processFeedback:async()=>({result:'failed'})}}};
 const agent={session,id:'s',runMaintenance:async(fn:any)=>fn(new AbortController().signal),send:()=>assert.fail('must not generate')};
 installChapterSessions({on:()=>{},agents:{get:()=>agent},parallel:async()=>{}},service);
 for(let i=0;i<2;i++) await assert.rejects(service.sessionEdit({dshSessionId:'s',action:'regenerate',domain:'plot'}),/分析失败/);
 assert.equal(recorded,1);assert.equal(effectiveDialogue(session).length,2);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('undo still removes the latest action after native context compaction',async()=>{
 const {root,store}=fixture();try{
 const c=store.create('g',{kind:'mainline'},[]);store.bind('g',c.id,'s');
 const session=Session.create(SessionId('s'));
 session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'最后动作'}]}),{surfaceOp:'append'});
 session.append('assistant/message',{turn:1,step:1,stream:[],message:createAssistantMessage({source:{provider:'test',model:'test'},content:[{type:'text',text:'最后事件'}]})},{surfaceOp:'append'});
 const old=[...session.surface.nodes];
 session.append('user/message',createUserMessage({source:{kind:'compact-checkpoint',compactionId:'test'},content:[{type:'text',text:'压缩后仍包含最后事件'}]}),{surfaceOp:{op:'replace',startSeq:old[0],endSeq:old.at(-1)},sourceEventSeqs:old});
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id}),runtime:{world:{scenes:new SceneStore(root)}}};
 const agent={session,id:'s',runMaintenance:async(fn:any)=>fn(new AbortController().signal)};
 installChapterSessions({on:()=>{},agents:{get:()=>agent},parallel:async()=>{}},service);
 const result=await service.sessionEdit({dshSessionId:'s',action:'undo'});
 assert.equal(result.draft,'最后动作');assert.equal(effectiveDialogue(session).length,0);
 assert.equal(JSON.stringify(session.deriveMessages()).includes('最后事件'),false);
 assert.match(JSON.stringify(session.deriveMessages()),/上一轮操作已撤回/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('archive files own their text and external edits invalidate an editor save', () => {
 const {root,store}=fixture();try{
 const c=store.create('g',{kind:'mainline'},[]);
 const published=store.publish('g',c.id,c.revision,'第一版');
 const file=path.join(root,'games/g/chapters',c.id,'ARCHIVE.md');
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'games/g/chapters.json'),'utf8')).chapters[0].archive,undefined);
 fs.writeFileSync(file,'文件外部更新');
 assert.equal(store.get('g',c.id).archive,'文件外部更新');
 assert.throws(()=>store.editArchive('g',c.id,published.revision,'第一版','过期修改'),/变化/);
 const updated=store.editArchive('g',c.id,published.revision,'文件外部更新','最终总结');
 assert.equal(fs.readFileSync(file,'utf8'),'最终总结');
 assert.equal(updated.archive,'最终总结');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('ending opens one durable child immediately, keeps summaries in session, and publishes only confirmed version',async()=>{
 const {root,store}=fixture();try{
 const c=store.create('g',{kind:'mainline'},[]);store.bind('g',c.id,'parent');
 const parentSession=Session.create(SessionId('parent'));
 parentSession.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'出发'}]}),{surfaceOp:'append'});
 const live=new Map<string,any>();
 const durable=new Map<string,any>();
 const parent={id:'parent',session:parentSession,runMaintenance:async(fn:any)=>fn(new AbortController().signal)};
 live.set('parent',parent);let starts=0;
 const service:any={chapters:store,runtime:{workspaceRoot:root,world:{listEntityCards:()=>[]}},resolve:(id:string)=>{
  const chapter=store.list('g').find(c=>c.sessionId===id||c.summarySessionId===id);
  if(!chapter)throw new Error('会话未绑定');return {gameId:'g',chapterId:chapter.id};
 }};
 const ctx:any={agents:{get:(id:string)=>live.get(id)},on:()=>{},parallel:async(_name:string,session:any)=>{durable.set(session.id,session.snapshotEvents());},
 sessionPersistence:{open:async(id:string)=>({read:async()=>({events:durable.get(id)}),close:async()=>{}})},
 subagents:{startActivation:async(spec:any)=>{
  starts++;assert.equal(store.get('g',c.id).summarySessionId,spec.childId);
  const child={id:spec.childId,session:Session.create(SessionId(spec.childId))};live.set(child.id,child);
  return {childId:child.id,result:new Promise(()=>{})};
 }}};
 installChapterSessions(ctx,service);
 const address=await service.chaptersEnd({dshSessionId:'parent'});
 assert.deepEqual(await service.chaptersEnd({dshSessionId:'parent'}),address);assert.equal(starts,1);
 const child=live.get(address.childSessionId);
 const source=await service.readSummarySource(child.id,0);assert.equal(source.lines.length,1);
 await service.saveSummary(child,{sourceId:source.sourceId,events:[{id:'event',chapterId:c.id,text:'已出发',ownerIds:['player'],sourceRanges:[{startLine:1,endLine:1}]}],subjects:[{id:'player',name:'玩家',kind:'individual',knownFacts:''}],changes:[]});
 assert.equal(store.get('g',c.id).archive,undefined);assert.equal(store.get('g',c.id).draft,undefined);
 assert.equal(fs.existsSync(path.join(root,'games/g/chapters',c.id,'ARCHIVE.md')),false);
 const state=await service.archiveState(child.id);
 assert.equal(state.ready,true);
 live.delete(child.id);
 assert.equal((await service.archiveState(child.id)).draft.events[0].text,'已出发');
 await assert.rejects(service.confirmSummary({dshSessionId:child.id,version:state.version+1}),/更新/);
 await service.confirmSummary({dshSessionId:child.id,version:state.version});
 assert.equal(store.get('g',c.id).events?.[0].text,'已出发');
 assert.equal((await service.confirmSummary({dshSessionId:child.id,version:state.version})).status,'archived');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('legacy archive migration preserves filesystem edits and removes JSON copies',()=>{
 const {root,store}=fixture();try{
 const c=store.create('g',{kind:'mainline'},[]);
 const ledger=path.join(root,'games/g/chapters.json');
 fs.writeFileSync(ledger,JSON.stringify({version:1,chapters:[{...c,status:'archived',archive:'旧副本'}]}));
 const file=path.join(root,'games/g/chapters',c.id,'ARCHIVE.md');
 fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'用户编辑的文件');
 store.initialize('g');
 assert.equal(store.get('g',c.id).archive,'用户编辑的文件');
 assert.equal(JSON.parse(fs.readFileSync(ledger,'utf8')).chapters[0].archive,undefined);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('opening context is admitted after the native system head and survives a full step reload',async()=>{
 const {root,store}=fixture();try{
 const c=store.create('g',{kind:'mainline',opening:'进入城镇'},[]);store.bind('g',c.id,'opening');
 const session=Session.create(SessionId('opening'));
 const requireCatalog=createRequire(new URL('../../deepseek-harness/packages/session/session-format-catalog/package.json',import.meta.url));
 const {sessionFormatCatalog}=await import(requireCatalog.resolve('@deepseek-ai/dsh-session-format-catalog'));
 let restored:any;
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id}),runtime:{world:{scenes:new SceneStore(root)}}};
 const ctx:any={on:()=>{},sessions:{get:()=>session},agents:{get:()=>({id:session.id,session})},parallel:async()=>{
   const reader=sessionFormatCatalog.createRestore(sessionFormatCatalog.encodeCurrentHeader({...session.header,delegationDepth:0},0),{recovery:'strict',validation:'current'});
   for(const event of session.snapshotEvents())reader.decodeRow(sessionFormatCatalog.encodeCurrentEvent(event));
   restored=reader.finish();
 }};
 installChapterSessions(ctx,service);
 const opening=await service.initializeStorySession(session.id);
 assert.equal(session.snapshotEvents().length,0,'pre-step must not append a surface before the system head');
 assert.equal(store.get('g',c.id).opening,'进入城镇','retain opening until native admission is durable');
 session.append('turn/start',{turn:1});
 session.append('step/start',{turn:1,step:1});
 session.append('system/message',{turn:1,step:1,message:createSystemMessage('故事正文')},{surfaceOp:'append'});
 session.append('user/message',opening,{surfaceOp:'append'});
 session.append('step/end',{turn:1,step:1});
 session.append('turn/end',{turn:1,reason:{kind:'completed'}});
 await service.initializeStorySession(session.id);
 assert.equal(restored.events[2].type,'system/message');
 assert.equal(restored.events[3].data.source.opening,'进入城镇');
 assert.equal(store.get('g',c.id).opening,undefined);
 await service.initializeStorySession(session.id);
 assert.equal(session.snapshotEvents().length,6);
 assert.equal(effectiveDialogue(session).length,0);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
