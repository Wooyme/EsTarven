import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
test('native review cards render public fields and composer submits optional preferences',async()=>{
 let plugin:any, slotSelect:any; const slots=new Map<string,any>(), effects:any[]=[], requests:any[]=[];
 const values:any[]=[];let cursor=0;
 const react={createElement:(type:any,props:any,...children:any[])=>({type,props,children}),
  useState:(value:any)=>{const i=cursor++;if(!(i in values))values[i]=value;return[values[i],(v:any)=>{values[i]=typeof v==='function'?v(values[i]):v;}];},
  useEffect:(fn:any)=>effects.push(fn),useRef:(v:any)=>({current:v})};
 const row={id:'review',sessionId:'story',callId:'call',version:1,tool:'consult_scene',status:'pending',history:[],output:{scene:{name:'港湾',owner:'港务局'},sceneTemplate:{atmosphere:'宁静',structure:'堤岸与码头'},hypothesisRefs:['private-id']}};
 vm.runInNewContext(fs.readFileSync('plugins/dsh-tarven-plugin/src/client.js','utf8'),{window:{__ModuleLoader__:{load:(entry:any)=>{plugin=entry.factory((name:string)=>name==='react'?react:name==='dsh-tarven-plugin/remote'?{default:{}}:{});}}},setInterval:()=>1,clearInterval:()=>{}});
 let published:any;
 const ctx:any={inject:async(_:any,fn:any)=>fn(ctx),effect:(fn:any)=>fn(),
  remote:{$mount:async()=>{},tarven:{workspaceGames:async()=>({ok:true,value:[]}),consultationsState:async()=>({ok:true,value:[row]}),consultationsDecide:async(input:any)=>{requests.push(input);return{ok:true,value:{ok:true}};}}},
  uiSession:{registerPendingInteraction:()=> (carrier:any)=>{published=carrier;return()=>{};}},
  uiConversation:{events:{register(){}}},contextMenus:{register(){}},slots:{inject:(_:any,fn:any)=>fn(),register:(spec:any,component:any)=>{slots.set(spec.key||spec.id||spec.name,component);if(spec.name==='conversation.composer')slotSelect=spec.select;}}};
 await plugin.apply(ctx);
 const render=(component:any,props:any)=>{cursor=0;return component(props);};
 render(slots.get('consult_scene'),{sessionId:'story',callId:'call',toolName:'consult_scene',phase:'start',block:{}});
 effects.splice(0).forEach(fn=>fn());await new Promise(r=>setImmediate(r));
 const card=render(slots.get('consult_scene'),{sessionId:'story',callId:'call'});
 assert.match(JSON.stringify(card),/港湾/);assert.doesNotMatch(JSON.stringify(card),/private-id/);
 assert.equal(slotSelect({pendingInteraction:published}),published);
 assert.equal(slotSelect({pendingInteraction:{kind:'approval'}}),null);
 values.length=0;effects.length=0;
 let composer=render(slots.get('conversation.composer'),{sessionId:'story',matched:published});
 function find(tree:any,predicate:any):any{if(!tree||typeof tree!=='object')return; if(predicate(tree))return tree;for(const child of (tree.children||[]).flat(Infinity)){const hit=find(child,predicate);if(hit)return hit;}}
 const textarea=find(composer,(n:any)=>n.type==='textarea');assert.ok(textarea);
 textarea.props.onChange({target:{value:'希望更开阔'}});
 composer=render(slots.get('conversation.composer'),{sessionId:'story',matched:published});
 for(const label of ['接受','重试','拒绝'])assert.ok(find(composer,(n:any)=>n.children?.includes(label)));
 const accept=find(composer,(n:any)=>n.children?.includes('接受'));accept.props.onClick();
 await new Promise(r=>setImmediate(r));
 assert.equal(requests[0].action,'accept');assert.equal(requests[0].preference,'希望更开阔');assert.equal(requests[0].version,1);
 values.length=0;effects.length=0;
 (row as any).processingPreference=true;
 composer=render(slots.get('conversation.composer'),{sessionId:'story',matched:published});
 assert.equal(find(composer,(n:any)=>n.type==='textarea').props.disabled,true);
 const waiting=find(composer,(n:any)=>n.children?.includes('正在处理…'));
 assert.equal(waiting.props.disabled,true);
 (row as any).processingPreference=false;
 composer=render(slots.get('conversation.composer'),{sessionId:'story',matched:published});
 assert.equal(find(composer,(n:any)=>n.type==='textarea').props.disabled,false);
 values.length=0;effects.length=0;
 const legacy=render(slots.get('design_character'),{sessionId:'old',callId:'old',toolName:'design_character',phase:'result',block:{content:[{type:'text',text:JSON.stringify({template:{suggestedName:'旧人物'}})}]}});
 assert.match(JSON.stringify(legacy),/旧人物/);
});
