import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Context} from '@deepseek-ai/cordis';
import {TarvenService} from '../plugins/dsh-tarven-plugin/src/service.ts';
import {TarvenRuntime} from '../src/tarven/runtime.ts';
import {FixtureLlmDriver} from './helpers/fixture-llm-driver.ts';
async function fixture(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'player-character-'));
 const ctx=new Context();ctx.provide('workspaceRegistry' as any,{create:async()=>({id:'workspace'})} as any);
 const runtime=new TarvenRuntime(dir,{llmDriver:new FixtureLlmDriver()});const service=new TarvenService(ctx,runtime);
 const {game}=await service.gamesCoCreateStart({skipInitialLlmGreeting:true,dshSessionId:'guide'});
 await service.gamesCoCreateDraft({gameId:game.gameId,worldSummary:'海港',protagonistSummary:'钟表匠',openingSummary:'修理钟楼'});
 return{dir,runtime,service,id:game.gameId};
}
test('co-creation requires a player name, creates a separate editable profile and no NPC',async()=>{
 const f=await fixture();try{
  await assert.rejects(f.service.gamesConfirmCoCreation({gameId:f.id}),/名字/);
  await f.service.gamesCoCreateDraft({gameId:f.id,playerName:' 阿舟 '});
  await f.service.gamesConfirmCoCreation({gameId:f.id});await f.service.bind({gameId:f.id,dshSessionId:'story'});
  assert.deepEqual(f.runtime.world.getPlayerCharacter(f.id),{name:'阿舟',description:'钟表匠',revision:1});
  assert.equal(f.runtime.world.listEntityCards(f.id).length,0);
  assert.equal(fs.existsSync(path.join(f.runtime.world.getWorldDir(f.id),'characters/protagonist.md')),false);
  const before=f.runtime.store.listEvents(f.runtime.world.getGame(f.id).playerId).length;
  f.service.playerCharacterUpdate({dshSessionId:'story',name:'小舟',description:'旅行中的钟表匠',revision:1});
  assert.equal(f.runtime.store.listEvents(f.runtime.world.getGame(f.id).playerId).length,before);
  assert.match(f.runtime.getDshPromptBundle(f.id).runtimeContextText,/小舟/);
  assert.match(f.runtime.getDshPromptBundle(f.id).runtimeContextText,/旅行中的钟表匠/);
  assert.throws(()=>f.service.playerCharacterUpdate({dshSessionId:'story',name:'过期',description:'',revision:1}),/已更新/);
  assert.throws(()=>f.service.playerCharacterUpdate({dshSessionId:'story',name:'  ',description:'',revision:2}),/名字/);
  await assert.rejects(f.service.feedback({gameId:f.id,target:{type:'character',id:'protagonist'},freeText:'test'}),/直接编辑/);
  const reloaded=new TarvenRuntime(f.dir,{llmDriver:new FixtureLlmDriver()});assert.equal(reloaded.world.getPlayerCharacter(f.id).name,'小舟');
 }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('legacy player files remain intact, are excluded from NPCs and editable without guessed names',async()=>{
 const f=await fixture();try{
  const game=f.runtime.world.getGame(f.id);game.coCreation.confirmed=true;game.phase='playing';f.runtime.world.saveGame(game);
  const file=path.join(f.runtime.world.getWorldDir(f.id),'characters/protagonist.md');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'# 主角\n\n保留的玩家资料');
  f.runtime.world.upsertEntityCardRecord(f.id,{id:'protagonist',name:'主角',type:'character',filePath:'characters/protagonist.md',summary:'旧资料',content:'旧资料',keywords:[]});
  assert.equal(f.runtime.world.listEntityCards(f.id).length,0);
  assert.deepEqual(f.runtime.world.getPlayerCharacter(f.id),{name:'',description:'保留的玩家资料',revision:0});
  f.service.playerCharacterUpdate({dshSessionId:'guide',name:'阿宁',description:'我修改的资料',revision:0});
  assert.equal(f.runtime.world.getPlayerCharacter(f.id).description,'我修改的资料');assert.equal(fs.readFileSync(file,'utf8'),'# 主角\n\n保留的玩家资料');
 }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
