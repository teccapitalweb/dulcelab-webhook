
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_MESSAGE_LENGTH, cleanText, cleanTopic, serializeConversation, serializeMessage } from '../services/support-inbox.js';

test('support messages are trimmed, preserve paragraphs and reject empty input', () => {
  assert.equal(cleanText('  Hola  \r\n\r\nNecesito ayuda  '), 'Hola\n\nNecesito ayuda');
  assert.throws(() => cleanText('   '), /Escribe un mensaje/i);
  assert.throws(() => cleanText('x'.repeat(MAX_MESSAGE_LENGTH + 1)), /no puede superar/i);
});

test('support topics are limited to the public options', () => {
  assert.equal(cleanTopic('COBROS'), 'cobros');
  assert.equal(cleanTopic('no-existe'), 'otro');
  assert.equal(cleanTopic(), 'membresia');
});

test('support serializers expose safe stable fields and ISO dates', () => {
  const conversation = serializeConversation('uid-1', {
    userName:'Ana', userEmail:'ana@example.com', status:'closed', unreadAdmin:'2',
    createdAt:{ toDate:() => new Date('2026-10-30T10:00:00.000Z') }
  });
  assert.equal(conversation.uid, 'uid-1');
  assert.equal(conversation.status, 'closed');
  assert.equal(conversation.unreadAdmin, 2);
  assert.equal(conversation.createdAt, '2026-10-30T10:00:00.000Z');
  const message = serializeMessage({ id:'msg-1', data:() => ({ sender:'admin', text:'Listo', createdAt:new Date('2026-10-30T11:00:00.000Z') }) });
  assert.deepEqual(message, { id:'msg-1', sender:'admin', senderName:'', text:'Listo', createdAt:'2026-10-30T11:00:00.000Z' });
});
