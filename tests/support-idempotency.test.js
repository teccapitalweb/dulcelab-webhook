import test from 'node:test';
import assert from 'node:assert/strict';
import {createSupportInbox} from '../services/support-inbox.js';

function fixture() {
  const rows = new Map(); let queue = Promise.resolve(), sequence = 0, clock = Date.now();
  function apply(r,v,options){const old=rows.get(r.path)||{},next=options?.merge?{...old}:{};for(const [k,x] of Object.entries(v))next[k]=x?.increment?(Number(old[k])||0)+x.increment:x;rows.set(r.path,next);}
  const snap = path => ({id:path.split('/').pop(),exists:rows.has(path),data:()=>rows.get(path)});
  const ref = path => ({path, id:path.split('/').pop(),get:async()=>snap(path),set:async(v,o)=>apply(ref(path),v,o),collection:name=>collection(path+'/'+name)});
  const collection = path => ({doc:id=>ref(path+'/'+(id || 'auto'+(++sequence))),orderBy(field,direction){return{limit(limit){return{get:async()=>({docs:[...rows.keys()].filter(k=>k.startsWith(path+'/')&&k.slice(path.length+1).indexOf('/')<0).sort((a,b)=>(new Date(rows.get(b)[field])-new Date(rows.get(a)[field]))*(direction==='desc'?1:-1)).slice(0,limit).map(snap)})};}};}});
  const db = {collection, runTransaction(fn) {
    const action = queue.then(async () => {
      const writes = [];
      const result = await fn({
        get:async r=>({exists:rows.has(r.path),data:()=>rows.get(r.path)}),
        set:(r,v,options)=>writes.push([r,v,options]),
      });
      for (const [r,v,options] of writes) {
        const old = rows.get(r.path) || {}, next = options?.merge ? {...old} : {};
        for(const [k,x] of Object.entries(v)) next[k] = x?.increment ? (Number(old[k])||0)+x.increment : x;
        rows.set(r.path,next);
      }
      return result;
    }); queue = action.catch(()=>{}); return action;
  }};
  // Sequential commits must have ordered timestamps even on a fast test runner.
  const inbox = createSupportInbox({db,auth:{},FieldValue:{serverTimestamp:()=>new Date(++clock),increment:n=>({increment:n})},requireAdmin:async()=>{},requireUser:async()=>{}});
  return {rows,inbox};
}
const body = {message:'Mi consulta',topic:'cursos',clientRequestId:'message-000000000001'};
test('concurrent retries produce one message and one unread increment',async()=>{
  const {rows,inbox}=fixture();
  const results=await Promise.all(Array.from({length:5},()=>inbox.postMemberMessage({uid:'alice'},body)));
  assert.equal(new Set(results.map(x=>x.id)).size,1);
  assert.equal(results.filter(x=>!x.alreadySent).length,1);
  assert.equal(rows.get('support_conversations/alice').unreadAdmin,1);
  assert.equal([...rows.keys()].filter(k=>k.includes('/messages/')).length,1);
});
test('request IDs are scoped to account, and cannot overwrite an earlier message',async()=>{
  const {rows,inbox}=fixture();
  await inbox.postMemberMessage({uid:'alice'},body);
  await inbox.postMemberMessage({uid:'bob'},body);
  await assert.rejects(inbox.postMemberMessage({uid:'alice'},{...body,message:'Otro texto'}),e=>e.statusCode===409);
  await assert.rejects(inbox.postMemberMessage({uid:'alice'},{...body,topic:'cobros'}),e=>e.statusCode===409);
  assert.equal([...rows.keys()].filter(k=>k.includes('/messages/')).length,2);
});
test('deleted accounts cannot send and malformed IDs fail before writing',async()=>{
  const {rows,inbox}=fixture(); rows.set('_accountDeletions/alice',{});
  await assert.rejects(inbox.postMemberMessage({uid:'alice'},body),e=>e.statusCode===410);
  await assert.rejects(inbox.postMemberMessage({uid:'bob'},{...body,clientRequestId:'../path'}),e=>e.statusCode===400);
  assert.equal(rows.size,1);
});
test('legacy web messages without client ID still work as separate explicit sends',async()=>{
  const {rows,inbox}=fixture();
  await inbox.postMemberMessage({uid:'alice'},{message:'Uno'});
  await inbox.postMemberMessage({uid:'alice'},{message:'Dos'});
  assert.equal(rows.get('support_conversations/alice').unreadAdmin,2);
});

test('category changes persist for member and administrator without altering history or status',async()=>{
  const {rows,inbox}=fixture(),user={uid:'alice',name:'Ana'};
  await inbox.postMemberMessage(user,body);
  await inbox.setStatus({uid:'admin'},'alice','closed');
  const history=[...rows.entries()].filter(([k])=>k.includes('/messages/'));
  await inbox.setMemberTopic(user,{topic:'cobros',uid:'bob'});
  assert.equal((await inbox.memberConversation(user)).conversation.topic,'cobros');
  assert.equal((await inbox.adminConversation('alice',{markRead:false})).conversation.topic,'cobros');
  assert.equal(rows.get('support_conversations/alice').status,'closed');
  assert.equal(rows.get('support_conversations/alice').unreadAdmin,1);
  assert.deepEqual([...rows.entries()].filter(([k])=>k.includes('/messages/')),history);
  assert.equal(rows.has('support_conversations/bob'),false);
  await assert.rejects(inbox.setMemberTopic(user,{topic:'invalid'}),e=>e.statusCode===400);
});

test('member to admin to member round-trip, concurrent admin retries and unread counters',async()=>{
  const {rows,inbox}=fixture(),user={uid:'alice'},admin={uid:'staff'};
  await inbox.postMemberMessage(user,body);
  assert.equal((await inbox.listAdminConversations())[0].unreadAdmin,1);
  assert.equal((await inbox.adminConversation('alice')).messages[0].text,body.message);
  assert.equal(rows.get('support_conversations/alice').unreadAdmin,1,'fetching does not imply reading');
  await inbox.readAdminMessages(admin,'alice',{messages:[{id:'client_'+body.clientRequestId,revision:0}]});
  assert.equal(rows.get('support_conversations/alice').unreadAdmin,0);
  const reply={message:'Respuesta privada\nCon saltos',clientRequestId:'admin-000000000001'};
  const results=await Promise.all(Array.from({length:5},()=>inbox.postAdminMessage(admin,'alice',reply)));
  assert.equal(results.filter(x=>!x.alreadySent).length,1);
  assert.equal(rows.get('support_conversations/alice').unreadUser,1);
  const result=await inbox.memberConversation(user);
  assert.equal(result.messages.length,2);assert.equal(result.messages.at(-1).text,reply.message);
  assert.equal(result.messages.at(-1).sender,'admin');
  assert.equal(rows.get('support_conversations/alice').unreadUser,1,'fetching does not imply reading');
  await inbox.readMemberMessages(user,{messages:[{id:'admin_'+reply.clientRequestId,revision:0}]});
  assert.equal(rows.get('support_conversations/alice').unreadUser,0);
  assert.equal((await inbox.memberConversation({uid:'bob'})).messages.length,0);
  await assert.rejects(inbox.postAdminMessage(admin,'bob',reply),e=>e.statusCode===404);
  await assert.rejects(inbox.postAdminMessage(admin,'alice',{...reply,message:'Texto cambiado'}),e=>e.statusCode===409);
});

test('a topic can be saved before sending, and deletion prevents new writes',async()=>{
  const {rows,inbox}=fixture();await inbox.setMemberTopic({uid:'alice'},{topic:'cuenta'});
  assert.equal((await inbox.memberConversation({uid:'alice'})).conversation.topic,'cuenta');
  assert.equal(rows.get('support_conversations/alice').unreadAdmin,0);
  rows.set('_accountDeletions/alice',{});
  await assert.rejects(inbox.setMemberTopic({uid:'alice'},{topic:'otro'}),e=>e.statusCode===410);
});

test('all support HTTP routes retain their member/admin authentication boundaries',async()=>{
  const handlers=[];const app={};for(const method of ['get','post','patch'])app[method]=(route,handler)=>handlers.push({method,route,handler});
  const service=createSupportInbox({db:{},auth:{},FieldValue:{},requireUser:async()=>{throw Object.assign(new Error('Sesión requerida'),{statusCode:401});},requireAdmin:async()=>{throw Object.assign(new Error('Administrador requerido'),{statusCode:403});}});
  service.install(app);
  assert.equal(handlers.length,13);
  for(const route of handlers){let status=200,payload;const res={status(n){status=n;return this;},json(v){payload=v;return this;},set(){return this;}};await route.handler({params:{uid:'victim'},query:{},body:{uid:'victim',topic:'cobros',message:'x'}},res);assert.equal(status,route.route.startsWith('/admin/')?403:401,route.route);assert.ok(payload.error);}
});
