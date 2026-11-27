
const COLLECTION = 'support_conversations';
const MAX_MESSAGE_LENGTH = 3000;
const MAX_MESSAGES = 200;
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const WITHDRAWN_PREVIEW = 'Mensaje retirado';
const revisionOf = data => Number.isSafeInteger(data?.revision) && data.revision >= 0 ? data.revision : 0;
const count = value => Number.isSafeInteger(Number(value)) ? Math.max(0,Number(value)) : 0;
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,180}$/.test(value);
const fail = (statusCode,message,code,extra) => Object.assign(new Error(message),{statusCode,code,...extra});
function receiptLedger(data={}) {
  const unreadAdmin=count(data.unreadAdmin),unreadUser=count(data.unreadUser);
  return {receiptVersion:1,unreadAdmin,unreadUser,
    legacyUnreadAdmin:data.receiptVersion===1?Math.min(unreadAdmin,count(data.legacyUnreadAdmin)):unreadAdmin,
    legacyUnreadUser:data.receiptVersion===1?Math.min(unreadUser,count(data.legacyUnreadUser)):unreadUser};
}

function cleanText(value) {
  const text = String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t ]+\n/g, '\n')
    .trim();
  if (!text) throw Object.assign(new Error('Escribe un mensaje antes de enviarlo'), { statusCode:400 });
  if (text.length > MAX_MESSAGE_LENGTH) throw Object.assign(new Error(`El mensaje no puede superar ${MAX_MESSAGE_LENGTH} caracteres`), { statusCode:400 });
  return text;
}

function cleanTopic(value) {
  const allowed = new Set(['membresia', 'cobros', 'cuenta', 'cursos', 'otro']);
  const topic = String(value || 'membresia').trim().toLowerCase();
  return allowed.has(topic) ? topic : 'otro';
}

function asDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime())?value:null;
  if (typeof value.toDate === 'function') return value.toDate();
  if (Number.isFinite(value.seconds)) return new Date(value.seconds * 1000);
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function iso(value) {
  const date = asDate(value);
  return date ? date.toISOString() : null;
}

function ownsMessage(data, viewer) {
  return Boolean(viewer?.uid && data.senderUid === viewer.uid && data.sender === viewer.role);
}

function withinEditWindow(created, at) {
  return Boolean(created && created.getTime() <= at && created.getTime() + EDIT_WINDOW_MS > at);
}

function serializeConversation(id, data = {}) {
  const lastMessageWithdrawn = data.lastMessageWithdrawn === true;
  return {
    id, uid:data.uid || id,
    userName:data.userName || 'Miembro DulceLab', userEmail:data.userEmail || '',
    topic:data.topic || 'membresia', status:data.status === 'closed' ? 'closed' : 'open',
    lastMessage:lastMessageWithdrawn ? WITHDRAWN_PREVIEW : (data.lastMessage || ''),
    lastMessageWithdrawn,lastSender:data.lastSender || null,
    unreadAdmin:Number(data.unreadAdmin) || 0, unreadUser:Number(data.unreadUser) || 0,
    createdAt:iso(data.createdAt), updatedAt:iso(data.updatedAt), closedAt:iso(data.closedAt),
    closedBy:data.closedBy || null
  };
}

function serializeMessage(doc, viewer, at=Date.now()) {
  const data = typeof doc.data === 'function' ? doc.data() : (doc.data || doc);
  const withdrawn = data.withdrawn === true;
  const result = {
    id:doc.id || data.id || '', sender:data.sender === 'admin' ? 'admin' : 'member',
    senderName:data.senderName || '', text:withdrawn ? '' : (data.text || ''), createdAt:iso(data.createdAt)
  };
  if (!viewer) return result;
  const created=asDate(data.createdAt),until=created?created.getTime()+EDIT_WINDOW_MS:NaN;
  const actionable=ownsMessage(data,viewer)&&withinEditWindow(created,at);
  return {...result,revision:revisionOf(data),editedAt:iso(data.editedAt),
    editableUntil:Number.isFinite(until)?new Date(until).toISOString():null,
    withdrawn,withdrawnAt:withdrawn?iso(data.withdrawnAt):null,
    canEdit:actionable&&!withdrawn,canWithdraw:false,canRestore:false,
    seenAt:withdrawn?null:iso(data.seenAt),seenRevision:!withdrawn&&Number.isSafeInteger(data.seenRevision)&&data.seenRevision>=0?data.seenRevision:null};
}

function statusFor(error) {
  return Number(error?.statusCode || error?.status) || (/autoriz|token|administrador/i.test(error?.message || '') ? 401 : 500);
}

function createSupportInbox({ db, auth, FieldValue, requireAdmin, requireUser, now=Date.now }) {
  if (!db || !auth || !FieldValue || !requireAdmin || !requireUser) throw new Error('Falta configurar el buzón de soporte');
  const conversations = () => db.collection(COLLECTION);
  const messages = ref => ref.collection('messages');

  async function readThread(ref,conversation,viewer) {
    const snap = await messages(ref).orderBy('createdAt', 'desc').limit(MAX_MESSAGES).get();
    const serverNowMs = now();
    const items = snap.docs.map(doc => serializeMessage(doc, viewer, serverNowMs)).reverse();
    const latest = items[items.length - 1];
    // Use the same message snapshot for the preview and the thread so a
    // withdrawal committed between their reads cannot expose old preview text.
    const data = conversation.data() || {};
    const preview = latest ? {
      lastMessage: latest.withdrawn ? WITHDRAWN_PREVIEW : String(latest.text).slice(0, 240),
      lastMessageWithdrawn: latest.withdrawn, lastSender: latest.sender
    } : {};
    return { conversation:serializeConversation(conversation.id, {...data,...preview}), messages:items, serverNowMs };
  }

  async function memberConversation(user) {
    const ref = conversations().doc(user.uid);
    const snap = await ref.get();
    if (!snap.exists) return { conversation:null, messages:[] };
    return readThread(ref,snap,{uid:user.uid,role:'member'});
  }

  async function postMemberMessage(user, body = {}) {
    const text = cleanText(body.message);
    const topic = cleanTopic(body.topic);
    const ref = conversations().doc(user.uid);
    const requestId = body.clientRequestId == null ? '' : String(body.clientRequestId);
    if (requestId && !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) {
      throw Object.assign(new Error('Identificador de mensaje inválido'), { statusCode:400 });
    }
    const messageRef = requestId ? messages(ref).doc(`client_${requestId}`) : messages(ref).doc();
    const identity = {
      uid:user.uid,
      userName:String(user.name || user.displayName || user.email || 'Miembro DulceLab').slice(0, 160),
      userEmail:String(user.email || '').toLowerCase().slice(0, 220)
    };
    return db.runTransaction(async transaction => {
      const [current, existing, deleted] = await Promise.all([
        transaction.get(ref), transaction.get(messageRef),
        transaction.get(db.collection('_accountDeletions').doc(user.uid))
      ]);
      if (deleted.exists) throw Object.assign(new Error('La cuenta ya no está disponible.'), { statusCode:410 });
      if (existing.exists) {
        const old = existing.data();
        if ((old.requestText??old.text) !== text || old.senderUid !== user.uid || old.requestTopic !== topic) {
          throw Object.assign(new Error('Este envío ya corresponde a otro mensaje.'), { statusCode:409 });
        }
        return { ok:true, id:messageRef.id, alreadySent:true };
      }
      const timestamp = FieldValue.serverTimestamp(),ledger=receiptLedger(current.data()||{});
      transaction.set(messageRef, { sender:'member', senderUid:user.uid, senderName:identity.userName,
        text, requestText:text,requestTopic:topic, createdAt:timestamp,revision:0,unreadCounted:true });
      transaction.set(ref, {
        ...identity, topic:current.exists ? (current.data().topic || topic) : topic,
        status:'open', lastMessage:text.slice(0, 240), lastMessageWithdrawn:false, lastSender:'member',
        ...ledger,unreadAdmin:ledger.unreadAdmin+1, updatedAt:timestamp,lastMessageId:messageRef.id,
        closedAt:null, closedBy:null, ...(current.exists ? {} : { createdAt:timestamp })
      }, { merge:true });
      return { ok:true, id:messageRef.id, alreadySent:false };
    });
  }

  async function listAdminConversations() {
    const snap = await conversations().orderBy('updatedAt', 'desc').limit(250).get();
    return snap.docs.map(doc => serializeConversation(doc.id, doc.data()));
  }

  async function adminConversation(uid, { viewer = {} } = {}) {
    const ref = conversations().doc(String(uid || '').trim());
    const snap = await ref.get();
    if (!snap.exists) throw Object.assign(new Error('Conversación no encontrada'), { statusCode:404 });
    return readThread(ref,snap,{uid:viewer.uid||'',role:'admin'});
  }

  async function postAdminMessage(admin, uid, body = {}) {
    const text = cleanText(body.message);
    const ref = conversations().doc(String(uid || '').trim());
    const requestId = body.clientRequestId == null ? '' : String(body.clientRequestId);
    if (requestId && !/^[a-zA-Z0-9_-]{16,80}$/.test(requestId)) throw Object.assign(new Error('Identificador de mensaje inválido'), { statusCode:400 });
    const messageRef = requestId ? messages(ref).doc(`admin_${requestId}`) : messages(ref).doc();
    return db.runTransaction(async transaction => {
      const [current, existing] = await Promise.all([transaction.get(ref), transaction.get(messageRef)]);
      if (!current.exists) throw Object.assign(new Error('Conversación no encontrada'), { statusCode:404 });
      if (existing.exists) {
        const old = existing.data();
        if ((old.requestText??old.text) !== text || old.senderUid !== (admin.uid || '')) throw Object.assign(new Error('Este envío ya corresponde a otro mensaje.'), { statusCode:409 });
        return { ok:true, id:messageRef.id, alreadySent:true };
      }
      const timestamp = FieldValue.serverTimestamp(),ledger=receiptLedger(current.data()||{});
      transaction.set(messageRef, { sender:'admin', senderUid:admin.uid || '', senderName:admin.name || admin.email || 'Equipo DulceLab', text,requestText:text,createdAt:timestamp,revision:0,unreadCounted:true });
      transaction.set(ref, {
        status:'open', lastMessage:text.slice(0, 240), lastMessageWithdrawn:false, lastSender:'admin',
        ...ledger,unreadUser:ledger.unreadUser+1,updatedAt:timestamp,lastMessageId:messageRef.id,
        closedAt:null, closedBy:null
      }, { merge:true });
      return { ok:true, id:messageRef.id, alreadySent:false };
    });
  }

  async function setMemberTopic(user, body = {}) {
    if (!['membresia','cobros','cuenta','cursos','otro'].includes(body.topic)) throw Object.assign(new Error('Selecciona un tema válido'), { statusCode:400 });
    const ref = conversations().doc(user.uid);
    return db.runTransaction(async transaction => {
      const [current, deleted] = await Promise.all([transaction.get(ref), transaction.get(db.collection('_accountDeletions').doc(user.uid))]);
      if (deleted.exists) throw Object.assign(new Error('La cuenta ya no está disponible.'), { statusCode:410 });
      transaction.set(ref, { topic:body.topic, ...(current.exists ? {} : {
        uid:user.uid, userName:String(user.name || user.displayName || user.email || 'Miembro DulceLab').slice(0,160),
        userEmail:String(user.email || '').toLowerCase().slice(0,220), status:'open', unreadAdmin:0, unreadUser:0,
        createdAt:FieldValue.serverTimestamp(), updatedAt:FieldValue.serverTimestamp()
      }) }, { merge:true });
      return { ok:true, topic:body.topic };
    });
  }

  async function editMessage(actor,uid,role,messageId,body) {
    if(!actor?.uid)throw fail(401,'Vuelve a iniciar sesión.','session-required');
    if(!validId(uid)||!validId(messageId)||!body||Array.isArray(body)||Object.keys(body).length!==2||Object.keys(body).some(key=>!['message','expectedRevision'].includes(key))||typeof body.message!=='string'||!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0)throw fail(400,'Revisa el mensaje y vuelve a intentarlo.','invalid-message-edit');
    const text=cleanText(body.message),ref=conversations().doc(uid),messageRef=messages(ref).doc(messageId),viewer={uid:actor.uid,role};
    return db.runTransaction(async tx=>{
      const [conversation,snapshot,deleted,actorDeleted]=await Promise.all([tx.get(ref),tx.get(messageRef),tx.get(db.collection('_accountDeletions').doc(uid)),tx.get(db.collection('_accountDeletions').doc(actor.uid))]);
      if(deleted.exists||actorDeleted.exists)throw fail(410,'La cuenta ya no está disponible.','account-deleted');
      if(!conversation.exists||!snapshot.exists)throw fail(404,'El mensaje ya no está disponible.','message-not-found');
      const message=snapshot.data()||{},at=now(),created=asDate(message.createdAt),revision=revisionOf(message);
      if(!ownsMessage(message,viewer))throw fail(403,'Solo puedes editar tus propios mensajes.','message-edit-forbidden');
      if(!withinEditWindow(created,at))throw fail(403,'El plazo de 15 minutos para editar este mensaje terminó. Puedes enviar una aclaración.','message-edit-expired');
      if(body.expectedRevision!==revision)throw fail(409,'El mensaje cambió en otra sesión. Revisa la versión actual antes de guardar.','revision-conflict',{currentMessage:serializeMessage({id:messageId,data:()=>message},viewer,at)});
      if(message.withdrawn===true)throw fail(409,'Recupera el mensaje antes de editarlo.','message-withdrawn',{currentMessage:serializeMessage({id:messageId,data:()=>message},viewer,at)});
      if(text===message.text)return {ok:true,message:serializeMessage({id:messageId,data:()=>message},viewer,at)};
      const ledger=receiptLedger(conversation.data()||{}),counter=role==='member'?'unreadAdmin':'unreadUser';
      if(message.unreadCounted!==true)ledger[counter]++;
      const patch={text,requestText:message.requestText??message.text,revision:revision+1,editedAt:FieldValue.serverTimestamp(),unreadCounted:true,
        ...(message.unreadCounted===undefined?{legacyUnreadCandidate:true}:{})};
      tx.set(messageRef.collection('edits').doc(String(revision+1)),{editorUid:actor.uid,previousText:message.text||'',text,revision:revision+1,editedAt:FieldValue.serverTimestamp()});
      tx.set(messageRef,patch,{merge:true});
      tx.set(ref,{...ledger,...(conversation.data().lastMessageId===messageId?{lastMessage:text.slice(0,240)}:{})},{merge:true});
      return {ok:true,message:serializeMessage({id:messageId,data:()=>({...message,...patch,editedAt:new Date(at)})},viewer,at)};
    });
  }

  async function setMessageVisibility(actor, uid, role, messageId, body) {
    throw fail(403, 'Los mensajes no se pueden borrar ni retirar. Puedes editarlos durante 15 minutos.', 'message-delete-disabled');
    if (!actor?.uid) throw fail(401, 'Vuelve a iniciar sesión.', 'session-required');
    if (!validId(uid) || !validId(messageId) || !body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).length !== 2 || !Object.hasOwn(body,'withdrawn') || !Object.hasOwn(body,'expectedRevision')
        || typeof body.withdrawn !== 'boolean'
        || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
      throw fail(400, 'Revisa el mensaje y vuelve a intentarlo.', 'invalid-message-visibility');
    }
    const ref = conversations().doc(uid);
    const messageRef = messages(ref).doc(messageId);
    const viewer = { uid:actor.uid, role };
    return db.runTransaction(async tx => {
      const [conversation,snapshot,deleted,actorDeleted] = await Promise.all([
        tx.get(ref), tx.get(messageRef), tx.get(db.collection('_accountDeletions').doc(uid)),
        tx.get(db.collection('_accountDeletions').doc(actor.uid))
      ]);
      if (deleted.exists || actorDeleted.exists) throw fail(410, 'La cuenta ya no está disponible.', 'account-deleted');
      if (!conversation.exists || !snapshot.exists) throw fail(404, 'El mensaje ya no está disponible.', 'message-not-found');
      const message = snapshot.data() || {};
      const at = now();
      if (!ownsMessage(message,viewer)) throw fail(403, 'Solo puedes retirar o recuperar tus propios mensajes.', 'message-visibility-forbidden');
      if (!withinEditWindow(asDate(message.createdAt),at)) {
        throw fail(403, 'El plazo de 15 minutos para retirar o recuperar este mensaje terminó.', 'message-visibility-expired');
      }
      const revision = revisionOf(message);
      const withdrawn = body.withdrawn;
      const unchanged = (message.withdrawn === true) === withdrawn;
      const retry = unchanged && message.visibilityRevision === revision && body.expectedRevision === revision-1;
      const currentMessage = () => serializeMessage({id:messageId,data:message},viewer,at);
      if (retry) return { ok:true, message:currentMessage() };
      if (body.expectedRevision !== revision || (!unchanged && revision === Number.MAX_SAFE_INTEGER)) {
        throw fail(409, 'El mensaje cambió en otra sesión. Revisa su estado actual.', 'revision-conflict', {currentMessage:currentMessage()});
      }
      if (unchanged) return { ok:true, message:currentMessage() };

      const caseData = conversation.data() || {};
      const lastId = caseData.lastMessageId || (await tx.get(messages(ref).orderBy('createdAt','desc').limit(1))).docs[0]?.id;
      const ledger = receiptLedger(caseData);
      const counter = role === 'member' ? 'unreadAdmin' : 'unreadUser';
      const legacy = role === 'member' ? 'legacyUnreadAdmin' : 'legacyUnreadUser';
      if (withdrawn) {
        let tracked = ledger[counter] - ledger[legacy];
        if (message.unreadCounted === true) tracked = Math.max(0,tracked-1);
        if (message.unreadCounted === undefined || message.legacyUnreadCandidate === true) {
          ledger[legacy] = Math.max(0,ledger[legacy]-1);
        }
        ledger[counter] = tracked + ledger[legacy];
      } else {
        ledger[counter]++;
      }
      const timestamp = FieldValue.serverTimestamp();
      const liveText = String((withdrawn ? message.text : message.withdrawnText ?? message.text) || '');
      const patch = {
        withdrawn, withdrawnAt:withdrawn ? new Date(at) : null, revision:revision+1, visibilityRevision:revision+1,
        // Leave the regular text field blank so a previously deployed reader
        // also sees a redacted message during a rollback.
        text:withdrawn ? '' : liveText, withdrawnText:withdrawn ? liveText : null,
        requestText:message.requestText ?? liveText, unreadCounted:!withdrawn, legacyUnreadCandidate:false
      };
      tx.set(messageRef,patch,{merge:true});
      tx.set(messageRef.collection('visibilityChanges').doc(String(revision+1)),{
        actorUid:actor.uid, withdrawn, revision:revision+1, changedAt:timestamp
      });
      tx.set(ref,{
        ...ledger, ...(lastId===messageId ? {
          lastMessageId:messageId, lastMessage:withdrawn ? WITHDRAWN_PREVIEW : liveText.slice(0,240),
          lastMessageWithdrawn:withdrawn
        } : {})
      },{merge:true});
      return {ok:true,message:serializeMessage({id:messageId,data:{...message,...patch}},viewer,at)};
    });
  }

  async function markMessagesRead(actor,uid,role,body) {
    if(!actor?.uid)throw fail(401,'Vuelve a iniciar sesión.','session-required');
    if(!validId(uid)||!body||Array.isArray(body)||Object.keys(body).length!==1||!Array.isArray(body.messages)||body.messages.length>100||body.messages.some(item=>!item||Array.isArray(item)||Object.keys(item).length!==2||!validId(item.id)||!Number.isSafeInteger(item.revision)||item.revision<0||Object.keys(item).some(key=>!['id','revision'].includes(key))))throw fail(400,'Selecciona mensajes válidos.','invalid-read-receipt');
    const ids=new Map();for(const item of body.messages){if(ids.has(item.id)&&ids.get(item.id)!==item.revision)throw fail(400,'Las versiones de los mensajes no coinciden.','invalid-read-receipt');ids.set(item.id,item.revision);}
    const ref=conversations().doc(uid),entries=[...ids].map(([id,revision])=>({id,revision,ref:messages(ref).doc(id)}));
    return db.runTransaction(async tx=>{
      const [conversation,deleted,actorDeleted,...snapshots]=await Promise.all([tx.get(ref),tx.get(db.collection('_accountDeletions').doc(uid)),tx.get(db.collection('_accountDeletions').doc(actor.uid)),...entries.map(item=>tx.get(item.ref))]);
      if(deleted.exists||actorDeleted.exists)throw fail(410,'La cuenta ya no está disponible.','account-deleted');
      if(!conversation.exists)return {ok:true,read:[],conversation:null};
      const data=conversation.data()||{},ledger=receiptLedger(data),counter=role==='admin'?'unreadAdmin':'unreadUser',legacy=role==='admin'?'legacyUnreadAdmin':'legacyUnreadUser';
      let tracked=ledger[counter]-ledger[legacy],oldUnread=ledger[legacy],changed=false;const read=[];
      for(let i=0;i<entries.length;i++){
        const item=entries[i],snapshot=snapshots[i],message=snapshot.data()||{};
        if(!snapshot.exists||message.withdrawn===true||message.sender!==(role==='admin'?'member':'admin')||revisionOf(message)!==item.revision)continue;
        if(message.seenRevision===item.revision&&iso(message.seenAt)){read.push({id:item.id,revision:item.revision,seenAt:iso(message.seenAt)});continue;}
        if(message.unreadCounted===true)tracked=Math.max(0,tracked-1);
        // Historical counters were coarse. Only their separate legacy bucket
        // can be consumed by an unknown old message; new arrivals stay intact.
        if(message.unreadCounted===undefined||message.legacyUnreadCandidate===true)oldUnread=Math.max(0,oldUnread-1);
        tx.set(item.ref,{seenAt:FieldValue.serverTimestamp(),seenRevision:item.revision,unreadCounted:false,legacyUnreadCandidate:false},{merge:true});
        read.push({id:item.id,revision:item.revision,seenAt:new Date(now()).toISOString()});changed=true;
      }
      ledger[legacy]=oldUnread;ledger[counter]=tracked+oldUnread;
      if(changed)tx.set(ref,ledger,{merge:true});
      return {ok:true,read,conversation:serializeConversation(uid,{...data,...ledger})};
    });
  }

  async function setStatus(admin, uid, status) {
    const normalized = status === 'closed' ? 'closed' : status === 'open' ? 'open' : null;
    if (!normalized) throw Object.assign(new Error('Estado de conversación inválido'), { statusCode:400 });
    const ref = conversations().doc(String(uid || '').trim());
    const current = await ref.get();
    if (!current.exists) throw Object.assign(new Error('Conversación no encontrada'), { statusCode:404 });
    await ref.set({
      status:normalized, updatedAt:FieldValue.serverTimestamp(),
      closedAt:normalized === 'closed' ? FieldValue.serverTimestamp() : null,
      closedBy:normalized === 'closed' ? (admin.email || admin.uid || null) : null
    }, { merge:true });
    return { ok:true, status:normalized };
  }

  function install(app) {
    const limits=new Map();
    function limit(actor,kind){const at=now(),key=actor.uid+':'+kind,old=limits.get(key),entry=old?.until>at?old:{count:0,until:at+60000};if(limits.size>10000)for(const [id,value]of limits)if(value.until<=at)limits.delete(id);if(entry.count>=(kind==='edit'?30:120))throw fail(429,'Espera un momento antes de volver a intentarlo.','support-rate-limit');entry.count++;limits.set(key,entry);}
    function failure(res,error){const status=statusFor(error);return res.status(status).json({error:status>=500?'No pudimos actualizar la conversación. Intenta nuevamente.':error.message,code:status<500?error.code||undefined:undefined,...(error.currentMessage?{currentMessage:error.currentMessage}:{})});}
    app.patch('/support/me', async (req, res) => {
      try { return res.json(await setMemberTopic(await requireUser(req), req.body)); }
      catch (error) { return res.status(statusFor(error)).json({ error:error.message }); }
    });
    app.get('/support/me', async (req, res) => {
      try {
        const user = await requireUser(req);
        res.set('Cache-Control', 'private, no-store');
        return res.json({ ok:true, capabilities:{ idempotentMessages:true,messageEditing:true,messageVisibility:true,explicitReadReceipts:true,editWindowSeconds:EDIT_WINDOW_MS/1000 }, maxMessages:MAX_MESSAGES, ...(await memberConversation(user)) });
      } catch (error) { return res.status(statusFor(error)).json({ error:error.message }); }
    });
    app.post('/support/me/messages', async (req, res) => {
      try { return res.status(201).json(await postMemberMessage(await requireUser(req), req.body)); }
      catch (error) { return res.status(statusFor(error)).json({ error:error.message }); }
    });
    app.patch('/support/me/messages/:messageId',async(req,res)=>{try{const user=await requireUser(req);limit(user,'edit');res.set('Cache-Control','private, no-store');return res.json(await editMessage(user,user.uid,'member',req.params.messageId,req.body));}catch(error){return failure(res,error);}});
    app.patch('/support/me/messages/:messageId/visibility',async(req,res)=>{
      try {
        const user=await requireUser(req);
        limit(user,'edit');
        res.set('Cache-Control','private, no-store');
        return res.json(await setMessageVisibility(user,user.uid,'member',req.params.messageId,req.body));
      } catch(error) { return failure(res,error); }
    });
    app.post('/support/me/read',async(req,res)=>{try{const user=await requireUser(req);limit(user,'read');res.set('Cache-Control','private, no-store');return res.json(await markMessagesRead(user,user.uid,'member',req.body));}catch(error){return failure(res,error);}});
    app.get('/admin/support/conversations', async (req, res) => {
      try {
        await requireAdmin(req);
        res.set('Cache-Control', 'private, no-store');
        const items = await listAdminConversations();
        return res.json({ ok:true, conversations:items, unread:items.reduce((sum, item) => sum + item.unreadAdmin, 0) });
      } catch (error) { return res.status(statusFor(error)).json({ error:error.message }); }
    });
    app.get('/admin/support/conversations/:uid', async (req, res) => {
      try {
        const admin=await requireAdmin(req);
        res.set('Cache-Control', 'private, no-store');
        return res.json({ ok:true,capabilities:{messageEditing:true,messageVisibility:true,explicitReadReceipts:true,editWindowSeconds:EDIT_WINDOW_MS/1000}, ...(await adminConversation(req.params.uid,{viewer:admin})) });
      } catch (error) { return res.status(statusFor(error)).json({ error:error.message }); }
    });
    app.post('/admin/support/conversations/:uid/messages', async (req, res) => {
      try { return res.status(201).json(await postAdminMessage(await requireAdmin(req), req.params.uid, req.body)); }
      catch (error) { return res.status(statusFor(error)).json({ error:error.message }); }
    });
    app.patch('/admin/support/conversations/:uid/messages/:messageId',async(req,res)=>{try{const admin=await requireAdmin(req);limit(admin,'edit');res.set('Cache-Control','private, no-store');return res.json(await editMessage(admin,req.params.uid,'admin',req.params.messageId,req.body));}catch(error){return failure(res,error);}});
    app.patch('/admin/support/conversations/:uid/messages/:messageId/visibility',async(req,res)=>{
      try {
        const admin=await requireAdmin(req);
        limit(admin,'edit');
        res.set('Cache-Control','private, no-store');
        return res.json(await setMessageVisibility(admin,req.params.uid,'admin',req.params.messageId,req.body));
      } catch(error) { return failure(res,error); }
    });
    app.post('/admin/support/conversations/:uid/read',async(req,res)=>{try{const admin=await requireAdmin(req);limit(admin,'read');res.set('Cache-Control','private, no-store');return res.json(await markMessagesRead(admin,req.params.uid,'admin',req.body));}catch(error){return failure(res,error);}});
    app.patch('/admin/support/conversations/:uid', async (req, res) => {
      try { return res.json(await setStatus(await requireAdmin(req), req.params.uid, req.body?.status)); }
      catch (error) { return res.status(statusFor(error)).json({ error:error.message }); }
    });
  }

  return { install, memberConversation, postMemberMessage, listAdminConversations, adminConversation, postAdminMessage, setStatus, setMemberTopic,
    editMemberMessage:(user,id,body)=>editMessage(user,user.uid,'member',id,body),editAdminMessage:(admin,uid,id,body)=>editMessage(admin,uid,'admin',id,body),
    setMemberMessageVisibility:(user,id,body)=>setMessageVisibility(user,user.uid,'member',id,body),
    setAdminMessageVisibility:(admin,uid,id,body)=>setMessageVisibility(admin,uid,'admin',id,body),
    readMemberMessages:(user,body)=>markMessagesRead(user,user.uid,'member',body),readAdminMessages:(admin,uid,body)=>markMessagesRead(admin,uid,'admin',body)};
}

export { COLLECTION, MAX_MESSAGE_LENGTH,EDIT_WINDOW_MS, cleanText, cleanTopic, serializeConversation, serializeMessage, createSupportInbox };
