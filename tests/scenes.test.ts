import {createRequire} from 'node:module';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {SceneStore, type Scene} from '../src/tarven/scenes.ts';
import {buildConsultScenePrompt} from '../src/tarven/prompts.ts';
import {parseSceneConsultation} from '../src/tarven/llm-driver.ts';
function fixture(t:any){const root=fs.mkdtempSync(path.join(os.tmpdir(),'tarven-scenes-'));fs.mkdirSync(path.join(root,'games/g/world'),{recursive:true});t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return {root,store:new SceneStore(root)};}
const scene=(id:string,parentSceneId:string|null=null):Scene=>({id,name:id,spaceType:'空间',owner:'自然',parentSceneId,structure:'常见结构',atmosphere:'通常氛围'});
test('scene hierarchy, acceptance, movement, chapter isolation and restart',t=>{
 const {store,root}=fixture(t);
 store.create('g',scene('city'),'main',0,1);
 store.create('g',scene('house','city'),'main',1,2);
 store.create('g',scene('room','house'),'main',2,3);
 assert.deepEqual(store.context('g','main','house').currentPath.map(s=>s.id),['city','house','room']);
 store.initialize('g','episode','house');
 store.enter('g','main','city','move',4);
 assert.equal(store.position('g','episode').current,'house');
 store.initialize('g','next',store.position('g','main').current);
 assert.equal(store.position('g','next').current,'city');
 assert.equal(new SceneStore(root).position('g','main').current,'city');
 store.rewind('g','main',3);
 assert.equal(store.position('g','main').current,'house');
 assert.equal(store.list('g').length,3);
});
test('stale acceptance, missing parents and duplicate operations do not corrupt state',t=>{
 const {store}=fixture(t);store.create('g',scene('city'),'main',0);
 assert.throws(()=>store.create('g',scene('other'),'main',0),/变化/);
 assert.throws(()=>store.create('g',scene('bad','missing'),'main',1),/父空间/);
 assert.throws(()=>store.enter('g','main','missing','move'),/不存在/);
 assert.equal(store.list('g').length,1);
 store.create('g',scene('city'),'main',0);
 assert.equal(store.position('g','main').revision,1);
 store.enter('g','main','city','move');store.enter('g','main','city','move');
 assert.equal(store.position('g','main').revision,2);
});
test('scene prompt exposes spatial state and preferences but no incidental narrative',()=>{
 const prompt=buildConsultScenePrompt({agentPrompt:'STALE NARRATIVE RULE',sceneSummary:'偏爱开阔',input:{name:'大厅',spaceType:'建筑',owner:'PRIVATE OWNER',parentSceneId:null,sceneState:{currentPath:[{name:'城市'}]},spatialConstraints:'石材建造',revisionContext:'光线柔和',storyContext:'SECRET PLOT',participatingCharacters:['SECRET PERSON']} as any});
 assert.match(prompt,/偏爱开阔/);assert.match(prompt,/城市/);assert.match(prompt,/石材建造/);assert.match(prompt,/光线柔和/);
 assert.doesNotMatch(prompt,/SECRET|STALE|PRIVATE/);
 assert.deepEqual(parseSceneConsultation({structure:'梁柱',atmosphere:'明亮',ownerId:'guild'}),{sceneTemplate:{structure:'梁柱',atmosphere:'明亮'},ownerId:'guild'});
 assert.throws(()=>parseSceneConsultation({structure:'',atmosphere:'明亮'}));
});

test('scene input compiles with native DSH and accepts a null root parent',async()=>{
 const {defineTool}=createRequire(new URL('../plugins/dsh-tarven-plugin/package.json',import.meta.url))('@deepseek-ai/dsh-tools');
 const {SCENE_INPUT_SCHEMA}=await import('../plugins/dsh-tarven-plugin/src/consultation.ts');
 const tool=defineTool({name:'scene_contract',description:'test',output:{schema:{type:'string'},render:()=>[]},parameters:SCENE_INPUT_SCHEMA as any,execute:async(a:any)=>a});
 const input={name:'城镇',spaceType:'城镇',parentSceneId:null};
 assert.deepEqual(await tool.execute(input,{} as any),input);
 await assert.rejects(tool.execute({...input,parentSceneId:123},{} as any));
});

test('scene output requires one ownership choice and only permits simple subject proposals',()=>{
 const base={structure:'梁柱',atmosphere:'明亮'};
 const proposed={name:'居民',kind:'collective',knownFacts:''};
 assert.throws(()=>parseSceneConsultation(base),/归属/);
 assert.throws(()=>parseSceneConsultation({...base,ownerId:'residents',newSubject:proposed}),/归属/);
 assert.deepEqual(parseSceneConsultation({...base,newSubject:proposed}).newSubject,proposed);
 for(const field of ['characterId','appearance','personality','id'])assert.throws(()=>parseSceneConsultation({...base,newSubject:{...proposed,[field]:'unexpected'}}),/简单主体/);
});
