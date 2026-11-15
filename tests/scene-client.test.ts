import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
test('codex renders scene hierarchy, location marker and browsing without movement',async()=>{
 let plugin:any;const slots=new Map<string,any>();const values:any[]=[];let cursor=0;
 const cards=[{id:'city',name:'城镇',parentSceneId:null},{id:'house',name:'建筑',parentSceneId:'city'},{id:'room',name:'房间',parentSceneId:'house'}].map(c=>({...c,type:'location',owner:'居民',spaceType:'空间',summary:'明亮',content:'归属：居民\n## 结构\n梁柱\n## 氛围\n明亮'}));
 const state={game:{gameId:'g',title:'测试',coCreation:{confirmed:true}},cards,sceneState:{current:'room'}};
 const react={createElement:(type:any,props:any,...children:any[])=>({type,props,children}),useState:(v:any)=>{const i=cursor++;if(!(i in values))values[i]=v && typeof v==='object' && 'activeModal' in v?{...v,state}:v==='character'?'location':v;return[values[i],(next:any)=>values[i]=typeof next==='function'?next(values[i]):next];},useEffect(){},useRef:(v:any)=>({current:v})};
 vm.runInNewContext(fs.readFileSync('plugins/dsh-tarven-plugin/src/client.js','utf8'),{window:{__ModuleLoader__:{load:(entry:any)=>plugin=entry.factory((n:string)=>n==='react'?react:n==='dsh-tarven-plugin/remote'?{default:{}}:{})}},setInterval:()=>1,clearInterval(){}});
 const ctx:any={inject:async(_:any,fn:any)=>fn(ctx),effect(){},remote:{$mount:async()=>{}},uiSession:{registerPendingInteraction:()=>()=>()=>{}},uiConversation:{events:{register(){}}},contextMenus:{register(){}},slots:{inject:(_:any,fn:any)=>fn(),register:(s:any,c:any)=>slots.set(s.id||s.key||s.name,c)}};
 await plugin.apply(ctx);
 const render=()=>{cursor=0;return slots.get('tarven-codex')();};
 function find(n:any,p:any):any{if(!n||typeof n!=='object')return;if(p(n))return n;for(const c of (n.children||[]).flat(Infinity)){const r=find(c,p);if(r)return r;}}
 let tree=render();let text=JSON.stringify(tree);assert.match(text,/当前所在/);assert.match(text,/空间路径/);assert.match(text,/子空间/);assert.match(text,/同级空间/);
 const row=find(tree,(n:any)=>n.type==='button' && JSON.stringify(n.children).includes('建筑') && n.props?.className?.startsWith('tv-card-row'));
 row.props.onClick();tree=render();assert.match(JSON.stringify(tree),/梁柱/);assert.equal(state.sceneState.current,'room');
 assert.ok(find(tree,(n:any)=>n.props?.['data-testid']==='tarven-codex-optional-input'));
});
