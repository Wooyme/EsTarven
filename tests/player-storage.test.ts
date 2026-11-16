import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TarvenRuntime } from '../src/tarven/runtime.ts';
import { OBSERVER_DOMAINS } from '../src/tarven/types.ts';
import { FixtureLlmDriver } from './helpers/fixture-llm-driver.ts';
import { migratePlayers, playerDirectory } from '../src/tarven/player-storage.ts';

function fixture(t: any, runner?: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tarven-player-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const runtime = new TarvenRuntime(root, {llmDriver:new FixtureLlmDriver(), feedbackAnalysisRunner:runner});
  const start = (gameId: string, inheritFromGameId?: string) => runtime.startCoCreationSession({gameId,inheritFromGameId,skipInitialLlmGreeting:true});
  return {root,runtime,start};
}

test('empty state has no player; inheritance copies only preferences including exact PROFILE', async t => {
  const f=fixture(t);
  assert.equal(f.runtime.getDashboardState().game,null);
  assert.equal(fs.existsSync(path.join(f.root,'players')),false);
  assert.deepEqual(fs.readdirSync(path.join(f.root,'games')),[]);
  await f.start('a');
  const a=playerDirectory(f.root,'a');
  fs.writeFileSync(path.join(a,'PROFILE.md'),'custom profile\n');
  for (const d of OBSERVER_DOMAINS) {
    const dir=path.join(a,'observers',d);
    for (const file of ['MEMORY.md','HYPOTHESES.md','SUMMARY.md']) fs.writeFileSync(path.join(dir,file),d+' '+file+'\n');
    fs.writeFileSync(path.join(dir,'AGENT.md'),'ignored');
    fs.writeFileSync(path.join(dir,'processed-events.json'),'["old"]');
    fs.writeFileSync(path.join(dir,'observations','old.md'),'old');
  }
  fs.writeFileSync(path.join(a,'observer-events','events.jsonl'),'old');
  await f.start('b','a');
  const b=playerDirectory(f.root,'b');
  assert.equal(fs.readFileSync(path.join(b,'PROFILE.md'),'utf8'),'custom profile\n');
  assert.deepEqual(f.runtime.store.readAllRaw('b'),[]);
  for (const d of OBSERVER_DOMAINS) {
    for (const file of ['MEMORY.md','HYPOTHESES.md','SUMMARY.md']) assert.equal(fs.readFileSync(path.join(b,'observers',d,file),'utf8'),d+' '+file+'\n');
    assert.equal(fs.existsSync(path.join(b,'observers',d,'AGENT.md')),false);
    assert.equal(fs.existsSync(path.join(b,'observers',d,'processed-events.json')),false);
    assert.deepEqual(fs.readdirSync(path.join(b,'observers',d,'observations')),[]);
    const state=f.runtime.observers.getSessionState('b',d);
    assert.equal(state.generation,1); assert.equal(state.turnCount,0);
    assert.notEqual(state.sessionId,f.runtime.observers.getSessionState('a',d).sessionId);
  }
  await f.start('c');
  assert.equal(f.runtime.observers.readObserverFiles('c','plot').memoryMd,'');
  assert.equal(new TarvenRuntime(f.root).getDashboardState('b').profileMd,'custom profile\n');
  await assert.rejects(f.start('b','a'),/存在/);
  await assert.rejects(f.start('../escape'),/编号/);
});

test('native file edits survive failure; copy waits for active observer and events remain local', async t => {
  let release!:()=>void, arrived!:()=>void;
  const gate=new Promise<void>(r=>{release=r;}), ready=new Promise<void>(r=>{arrived=r;});
  const f=fixture(t,async (p:any)=>{
    fs.writeFileSync(path.join(p.directory,'MEMORY.md'),'agent memory');
    arrived(); await gate;
    fs.writeFileSync(path.join(p.directory,'SUMMARY.md'),'agent summary');
    throw new Error('interrupted');
  });
  await f.start('a');
  const feedback=f.runtime.store.recordFeedback({gameId:'a',target:{type:'game',id:'a'},uiEntry:'message_plot',polarity:'like',freeText:'slow down'});
  const work=assert.rejects(f.runtime.observers.processFeedback(feedback),/interrupted/);
  await ready;
  let copied=false;
  const copy=f.start('b','a').then(()=>{copied=true;});
  await new Promise(r=>setImmediate(r)); assert.equal(copied,false);
  release(); await work; await copy;
  assert.equal(f.runtime.observers.readObserverFiles('b','plot').memoryMd,'agent memory');
  assert.match(f.runtime.getDashboardState('b').profileMd,/agent summary/);
  assert.equal(fs.existsSync(path.join(playerDirectory(f.root,'a'),'observers','plot','processed-events.json')),false);
  assert.equal(f.runtime.store.readAllRaw('a').length,1);
  assert.equal(f.runtime.store.readAllRaw('b').length,0);
});

test('legacy migration resets logs and queues, preserves Markdown verbatim, and resumes cleanup', async t=>{
  const f=fixture(t); await f.start('a'); await f.start('b');
  const legacy=path.join(f.root,'players','old');
  fs.mkdirSync(path.dirname(legacy),{recursive:true});
  fs.renameSync(playerDirectory(f.root,'a'),legacy);
  fs.rmSync(playerDirectory(f.root,'b'),{recursive:true});
  fs.writeFileSync(path.join(legacy,'PROFILE.md'),'legacy profile');
  fs.writeFileSync(path.join(legacy,'observers','plot','HYPOTHESES.md'),'## [hyp-plot-abc] Slow pace\n- **证据引用**：evt-old\n');
  fs.writeFileSync(path.join(legacy,'observer-events','events.jsonl'),'old log');
  for(const id of ['a','b']) {
    const meta=path.join(f.root,'games',id,'game.json');
    const game=JSON.parse(fs.readFileSync(meta,'utf8')); game.playerId='old';
    fs.writeFileSync(meta,JSON.stringify(game));
  }
  fs.writeFileSync(path.join(f.root,'consultation-reviews.json'),JSON.stringify([{gameId:'a',feedbackQueue:[{}]}]));
  migratePlayers(f.root);
  const restored=new TarvenRuntime(f.root);
  assert.equal(fs.existsSync(path.join(f.root,'players')),false);
  for(const id of ['a','b']) {
    assert.equal(restored.getDashboardState(id).profileMd,'legacy profile');
    assert.deepEqual(restored.store.readAllRaw(id),[]);
    assert.equal('playerId' in restored.world.getGame(id),false);
    assert.equal(restored.observers.readObserverFiles(id,'plot').hypothesesMd,'## [hyp-plot-abc] Slow pace\n- **证据引用**：evt-old\n');
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root,'consultation-reviews.json'),'utf8'))[0].feedbackQueue,[]);
  migratePlayers(f.root);
  assert.equal(restored.getDashboardState('a').profileMd,'legacy profile');
});

test('successful analysis records all event kinds without overwriting Agent edits',async t=>{
  const f=fixture(t,async (p:any)=>{
    for (const name of ['MEMORY.md','HYPOTHESES.md','SUMMARY.md']) fs.writeFileSync(path.join(p.directory,name),'Agent-authored '+name);
    return {analysis:await new FixtureLlmDriver().analyzeFeedback(p),nativeSessionId:'native'};
  });
  await f.start('a');
  f.runtime.store.recordExposure({gameId:'a',domain:'plot',turnId:'t',messageId:'m',contentVersion:'v',contentExcerpt:'story'});
  const feedback=f.runtime.store.recordFeedback({gameId:'a',target:{type:'story_message',id:'m'},uiEntry:'message_plot',polarity:'like',freeText:'analysis is different'});
  await f.runtime.observers.processFeedback(feedback);
  const files=f.runtime.observers.readObserverFiles('a','plot');
  assert.equal(files.memoryMd,'Agent-authored MEMORY.md');
  assert.equal(files.hypothesesMd,'Agent-authored HYPOTHESES.md');
  assert.equal(files.summaryMd,'Agent-authored SUMMARY.md');
  assert.deepEqual(new Set(f.runtime.store.readAllRaw('a').map(e=>e.kind)),new Set(['Exposure','Feedback','Inference','Hypothesis']));
  const count=f.runtime.store.readAllRaw('a').length;
  await f.runtime.observers.processFeedback(feedback);
  assert.equal(f.runtime.store.readAllRaw('a').length,count);
});

test('migration refuses conflicting targets and retains unassigned legacy data',async t=>{
  const f=fixture(t);await f.start('a');
  const meta=path.join(f.root,'games','a','game.json');
  const game=JSON.parse(fs.readFileSync(meta,'utf8'));game.playerId='old';fs.writeFileSync(meta,JSON.stringify(game));
  const legacy=path.join(f.root,'players','old');fs.mkdirSync(legacy,{recursive:true});fs.writeFileSync(path.join(legacy,'PROFILE.md'),'original');
  assert.throws(()=>migratePlayers(f.root),/已存在/);
  assert.equal(fs.readFileSync(path.join(legacy,'PROFILE.md'),'utf8'),'original');
  fs.rmSync(playerDirectory(f.root,'a'),{recursive:true});
  fs.mkdirSync(path.join(f.root,'players','orphan'));
  assert.throws(()=>migratePlayers(f.root),/无法归属/);
  assert.equal(fs.readFileSync(path.join(playerDirectory(f.root,'a'),'PROFILE.md'),'utf8'),'original');
  fs.writeFileSync(path.join(playerDirectory(f.root,'a'),'PROFILE.md'),'new edit');
  fs.rmSync(path.join(f.root,'players','orphan'),{recursive:true});
  migratePlayers(f.root);
  assert.equal(fs.existsSync(path.join(f.root,'players')),false);
  assert.equal(fs.readFileSync(path.join(playerDirectory(f.root,'a'),'PROFILE.md'),'utf8'),'new edit');
});
