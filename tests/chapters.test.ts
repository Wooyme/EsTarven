import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChapterStore } from '../src/tarven/chapters.ts';
import { effectiveDialogue, installChapterSessions } from '../plugins/dsh-tarven-plugin/src/chapter-session.ts';
import { createRequire } from 'node:module';
const requireDsh = createRequire(new URL('../../deepseek-harness/packages/core/session/package.json', import.meta.url));
const { Session, SessionId } = requireDsh('@deepseek-ai/dsh-session');
const { createUserMessage, createAssistantMessage } = requireDsh('@deepseek-ai/dsh-llm');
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
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id}),runtime:{observers:{processFeedback:()=>{throw new Error('must not observe undo');}}}};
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
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id}),runtime:{world:{getGame:()=>({playerId:'p'})},store:{recordFeedback:(f:any)=>{calls.push('feedback');return f;}},observers:{processFeedback:async(f:any)=>{assert.equal(f.explicitDomain,'writing');calls.push('observed');return {result:'updated'};},readObserverFiles:()=>({summaryMd:'更简洁的文笔'})}}};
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
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id}),runtime:{world:{getGame:()=>({playerId:'p'})},store:{recordFeedback:(f:any)=>{recorded++;return f;}},observers:{processFeedback:async()=>({result:'failed'})}}};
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
 const service:any={chapters:store,resolve:()=>({gameId:'g',chapterId:c.id})};
 const agent={session,id:'s',runMaintenance:async(fn:any)=>fn(new AbortController().signal)};
 installChapterSessions({on:()=>{},agents:{get:()=>agent},parallel:async()=>{}},service);
 const result=await service.sessionEdit({dshSessionId:'s',action:'undo'});
 assert.equal(result.draft,'最后动作');assert.equal(effectiveDialogue(session).length,0);
 assert.equal(session.deriveMessages().length,0);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
