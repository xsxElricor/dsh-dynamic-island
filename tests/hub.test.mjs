import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ActivityStore} from '../src/state.js';
import {ChatDesk} from '../src/chat.js';
import {SessionHub} from '../src/hub.js';
import {islandSnapshot} from '../src/host.js';

const WORKSPACES=[
  {id:'w-old',title:'旧工作区',path:'D:\\old',sessionIds:['session-old']},
  {id:'w-new',title:'新工作区',path:'D:\\new',sessionIds:['session-new','session-other']}
];
const SESSIONS=[
  {sessionId:'session-old',updatedAt:1000,running:false,cwd:'D:\\old'},
  {sessionId:'session-other',updatedAt:2000,running:false,cwd:'D:\\new'},
  {sessionId:'session-new',updatedAt:3000,running:false,cwd:'D:\\new'}
];
const TITLES={'session-old':'旧对话','session-other':'另一个对话','session-new':'新任务'};
const ctxOf=(agents=[])=>({
  agents:{roots:()=>agents,list:()=>agents,get:id=>agents.find(a=>a.session.id===id)},
  get:name=>{
    if(name==='workspaceRegistry')return{list:()=>WORKSPACES};
    if(name==='sessionController')return{list:async()=>({items:SESSIONS})};
    if(name==='sessionQuery')return{readTitleSnapshots:async ids=>ids.map(sessionId=>({status:'fulfilled',sessionId,value:{title:{title:TITLES[sessionId]??'',updatedAt:1}}}))};
    return undefined;
  }
});
const finish=(s,id,title,text)=>{s.event(id,{type:'session/title',data:{title}});s.event(id,{type:'turn/start'});s.event(id,{type:'assistant/message',data:{message:{content:[{type:'text',text}]}}});s.event(id,{type:'turn/end',data:{reason:{kind:'completed'}}});};
const dirWith=(saved)=>{const dir=mkdtempSync(join(tmpdir(),'island-hub-'));if(saved)writeFileSync(join(dir,'hub.json'),JSON.stringify(saved));return dir;};
const hubIn=(dir,ctx,savedStore)=>{const known=new Set();const hub=new SessionHub(ctx,{dataDir:dir,prefs:{sessions:true},publish(){},seed:(id,meta)=>{known.add(id);const entry=savedStore?.entry(id);if(entry&&!entry.title&&meta?.title)entry.title=meta.title;}});return{hub,known};};

test('the session bar follows the conversation the panel is showing when the saved pick has no live data',async()=>{
  const dir=dirWith({workspaceId:'w-old',sessionId:'session-old'});const ctx=ctxOf();
  const {hub,known}=hubIn(dir,ctx);await hub.refresh(true);
  assert.equal(hub.view().current.id,'session-old','restored pick is shown before any live activity');
  const s=new ActivityStore(()=>1000);finish(s,'session-new','新任务','最新一次回复');
  known.add('session-new');
  const snap=islandSnapshot(ctx,s,known,null,{hub,chat:new ChatDesk(ctx),prefs:{sessions:true}});
  assert.equal(snap.sessionId,'session-new');assert.equal(snap.chat.sessionId,'session-new');
  assert.equal(snap.detail.reply,'最新一次回复');
  assert.deepEqual({workspace:snap.hub.workspaceId,current:snap.hub.current.id,title:snap.hub.current.title},{workspace:'w-new',current:'session-new',title:'新任务'});
  assert.deepEqual(snap.hub.rows.map(r=>r.id),['session-new','session-other'],'the list belongs to the adopted workspace');
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'hub.json'),'utf8')),{workspaceId:'w-new',sessionId:'session-new'});
  const reopened=hubIn(dir,ctx).hub;await reopened.refresh(true);
  assert.deepEqual({workspace:reopened.view().workspaceId,current:reopened.view().current.id},{workspace:'w-new',current:'session-new'},'the adoption survives a restart');
});

test('an explicit in-island pick with live data is not taken over by another conversation finishing',async()=>{
  const dir=dirWith();const ctx=ctxOf();const store=new ActivityStore(()=>1000);
  const {hub,known}=hubIn(dir,ctx,store);await hub.refresh(true);
  await hub.focus('session-new');
  finish(store,'session-other','另一个对话','别的内容');
  const snap=islandSnapshot(ctx,store,known,null,{hub,chat:new ChatDesk(ctx),prefs:{sessions:true}});
  assert.equal(snap.sessionId,'session-new');
  assert.equal(snap.hub.current.id,'session-new');
});

test('a sub-agent that waits for the user is shown but never becomes the selected conversation',async()=>{
  const dir=dirWith({workspaceId:'w-old',sessionId:'session-old'});const ctx=ctxOf([{session:{id:'root'},status:'idle'}]);
  const {hub,known}=hubIn(dir,ctx);await hub.refresh(true);
  const s=new ActivityStore(()=>1000);s.event('sub',{type:'approval/asked',data:{id:'p'}});
  const snap=islandSnapshot(ctx,s,known,null,{hub,chat:new ChatDesk(ctx),prefs:{sessions:true}});
  assert.equal(snap.sessionId,'sub');assert.equal(snap.state,'waiting');
  assert.equal(snap.hub.current.id,'session-old');
});
