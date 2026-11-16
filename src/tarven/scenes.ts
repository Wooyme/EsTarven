import { StoryStore, type Subject } from './story-store.ts';
import { ChapterStore } from './chapters.ts';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export interface Scene { id: string; name: string; spaceType: string; parentSceneId: string | null; owner: string; ownerId?: string; structure: string; atmosphere: string }
interface Move { key: string; from: string | null; to: string; seq?: number }
interface Position { initial: string | null; current: string | null; revision: number; moves: Move[] }
interface Ledger { version: 1; scenes: Scene[]; positions: Record<string, Position> }
export class SceneStore {
  constructor(private root: string) {}
  private file(game: string) { if (!game || path.basename(game) !== game || game === '..') throw Error('无效故事'); return path.join(this.root, 'games', game, 'world', 'scenes.json'); }
  private read(game:string):Ledger {return new StoryStore(this.root).read(game).scenes || {version:1,scenes:[],positions:{}};}
  private save(game:string,data:Ledger){new StoryStore(this.root).transaction(game,d=>{d.scenes=data;});}
  list(game: string) {
    const subjects=new StoryStore(this.root).subjects(game);
    const scenes=this.read(game).scenes.map(s=>({...s,owner:s.ownerId ? subjects.find(x=>x.id===s.ownerId)?.name || s.owner : s.owner}));
    const chapters=new ChapterStore(this.root);
    if(chapters.exists(game)) for(const c of chapters.list(game)) if(c.status==='archived') for(const change of c.changes || []) {
      if(change.type!=='location')continue;
      const scene=scenes.find(s=>s.id===change.id);
      if(scene && change.structure && change.atmosphere) Object.assign(scene,{structure:change.structure,atmosphere:change.atmosphere});
    }
    return scenes;
  }
  get(game: string, id: string) { const s=this.list(game).find(s=>s.id===id); if(!s) throw Error('空间不存在'); return s; }
  position(game: string, chapter='standalone'): Position { return this.read(game).positions[chapter] || {initial:null,current:null,revision:0,moves:[]}; }
  initialize(game: string, chapter: string, initial: string | null) { const d=this.read(game); if(d.positions[chapter]) return; if(initial) this.get(game,initial); d.positions[chapter]={initial,current:initial,revision:0,moves:[]}; this.save(game,d); }
  context(game: string, chapter: string, parent: string | null) {
    const scenes=this.list(game), position=this.position(game,chapter);
    const trail=(id:string|null): Scene[]=>{ const result:Scene[]=[]; const seen=new Set<string>(); while(id){ if(seen.has(id))throw Error('空间关系循环'); seen.add(id); const s=scenes.find(s=>s.id===id); if(!s)throw Error('空间不存在'); result.unshift(s); id=s.parentSceneId; } return result; };
    const project=(s:Scene)=>({id:s.id,name:s.name,spaceType:s.spaceType,ownerId:s.ownerId,owner:s.owner,structure:s.structure,atmosphere:s.atmosphere});
    return {revision:position.revision,currentPath:trail(position.current).map(project),parentPath:trail(parent).map(project),siblings:scenes.filter(s=>s.parentSceneId===parent).map(({id,name,spaceType})=>({id,name,spaceType}))};
  }
  create(game: string, scene: Scene, chapter?: string, expected?: number, seq?: number, subject?:Subject) {
    const d=this.read(game); if(d.scenes.some(s=>s.id===scene.id))return this.get(game,scene.id);
    for(const k of ['name','spaceType','owner','structure','atmosphere'] as const) if(typeof scene[k]!=='string' || !scene[k].trim())throw Error('请填写空间名称、类型、归属、结构和氛围');
    if(scene.parentSceneId!==null && !d.scenes.some(s=>s.id===scene.parentSceneId))throw Error('父空间不存在');
    if(chapter && expected!==undefined && this.position(game,chapter).revision!==expected)throw Error('当前位置已变化，请重新构思');
    d.scenes.push(scene);
    if(chapter) this.move(d,chapter,scene.id,scene.id,seq);
    new StoryStore(this.root).transaction(game,data=>{const store=new StoryStore(this.root);if(subject)store.applySubjects(data.subjects,[subject]);if(scene.ownerId)store.requireSubject(data.subjects,scene.ownerId);data.scenes=d;}); return scene;
  }
  private move(d:Ledger, chapter:string, id:string, key:string, seq?:number){ const p=d.positions[chapter] ??= {initial:null,current:null,revision:0,moves:[]}; if(p.moves.some(m=>m.key===key))return; p.moves.push({key,from:p.current,to:id,seq}); p.current=id; p.revision++; }
  enter(game:string,chapter:string,id:string,key:string,seq?:number){const scene=this.get(game,id),d=this.read(game);this.move(d,chapter,id,key,seq);this.save(game,d);return {scene,position:this.position(game,chapter)};}
  rewind(game:string,chapter:string,seq:number){const d=this.read(game),p=d.positions[chapter];if(!p)return;p.moves=p.moves.filter(m=>m.seq===undefined || m.seq<seq);p.current=p.moves.at(-1)?.to ?? p.initial;p.revision++;this.save(game,d);}
  cards(game:string){return this.list(game).map(s=>({...s,type:'location' as const,filePath:'',summary:s.atmosphere,keywords:[],content:`# ${s.name}\n\n归属：${s.owner}\n\n## 结构\n${s.structure}\n\n## 氛围\n${s.atmosphere}\n`}));}
}
