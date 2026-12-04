const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ConversationStore } = require('../../windows/conversations.cjs');
const { Agent, supportedClients, portableContext, continuationPrompt } = require('../conversation-protocol.js');

const history = [
  { role: 'user', text: 'Our confirmed migration target is CHERRY-825.' },
  { role: 'assistant', text: 'I will apply that migration target.' },
  { role: 'tool', text: 'Tests passed in the old session.' },
  { role: 'reasoning', text: 'OLD_ENCRYPTED_REASONING' },
  { role: 'user', text: 'The unfinished input', state: 'pending' },
];

test('portable history preserves evidence, bounds long histories and excludes pending input and ciphertext', () => {
  const context = portableContext([...history, { role: 'assistant', text: 'older output '.repeat(8000) },
    { role: 'summary', text: 'Early decision WALNUT-513' }, { role: 'user', text: 'Latest task' }], 'Use project convention FD93', 6000);
  const prompt = continuationPrompt(context, 'Continue with the chosen plan.');
  for (const text of ['CHERRY-825', 'WALNUT-513', 'Latest task', 'FD93', 'Continue with the chosen plan.']) assert.match(prompt, new RegExp(text));
  assert.doesNotMatch(prompt, /OLD_ENCRYPTED_REASONING|The unfinished input/);
  assert.ok(context.shortened);
});

test('durable conversation revisions protect restart, project boundaries, and active windows', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'a8-conversation-store-'));
  const file = path.join(folder, 'history.sqlite');
  let store = new ConversationStore(file);
  t.after(() => { store.database.close(); fs.rmSync(folder, { force: true, recursive: true }); });
  const id = 'cb5b35d7-7911-40d1-9942-da71b3d92ec9';
  const request = (action, fields, owner = 'window-1', project = 'project-a') => store.request(project, owner, { id, action, ...fields });
  const record = { title: 'Test', messages: history, draft: 'Draft saved before app close', archived: true };
  assert.deepEqual(request('put', { revision: 0, record: JSON.stringify(record) }), { revision: 1 });
  request('claim');
  assert.throws(() => request('claim', {}, 'window-2'), /另一个窗口/);
  assert.throws(() => request('delete', { revision: 1 }, 'window-2'), /另一个窗口/);
  assert.equal(request('get', {}, 'window-2').busy, true);
  store.release('window-1');
  store.database.close();
  store = new ConversationStore(file);
  assert.deepEqual(JSON.parse(request('get').record), record);
  assert.equal(request('get', {}, 'window-1', 'project-b').record, undefined);
  assert.equal(request('list').records[0].archived, true);
  request('clean');
  assert.deepEqual(JSON.parse(request('get').record), record);
  request('delete', { revision: 1 });
  assert.equal(request('get').record, undefined);
});

for (const client of supportedClients) {
  test(client + ' forwards portable context through its protocol before the first user turn', async () => {
    const sent = [];
    const deltas = [];
    const toolResults = [];
    const agent = new Agent(client, packet => {
      const request = JSON.parse(packet);
      if (!request.id || !request.method) return;
      sent.push(request);
      const { id, method } = request;
      const result = {
        initialize: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } },
        'session/new': { sessionId: 'new-session' },
        'session/prompt': { stopReason: 'end_turn' },
        'thread/start': { thread: { id: 'new-thread' }, modelProvider: 'a8ide' },
        'turn/start': { turn: { id: 'turn' } },
      }[method] ?? {};
      const emit = value => agent.rpc.accept(JSON.stringify(value) + '\n');
      queueMicrotask(() => {
        emit({ id, result });
        if (method === 'turn/start') {
          emit({ method: 'item/agentMessage/delta', params: { threadId: 'new-thread', delta: 'Codex response' } });
          emit({ method: 'item/completed', params: { threadId: 'new-thread', item: { type: 'commandExecution', command: 'tool-label',
            aggregatedOutput: 'tool-result' } } });
          emit({ method: 'turn/completed', params: { threadId: 'new-thread', turn: { status: 'completed' } } });
        } else if (method === 'session/prompt') {
          emit({ method: 'session/update', params: { sessionId: 'new-session', update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP response' } } } });
          emit({ method: 'session/update', params: { sessionId: 'new-session', update: {
            sessionUpdate: 'tool_call_update', title: 'tool-label', status: 'completed', content: [
              { type: 'content', content: { type: 'text', text: 'tool-result' } }] } } });
        }
      });
    }, { delta: text => deltas.push(text), tool: (...args) => toolResults.push(args), permission: async () => null });
    await agent.open('/workspace', 'configured', portableContext(history, 'Project note SAGE-572'));
    await agent.prompt('Continue.', []);
    const wire = JSON.stringify(sent);
    assert.match(wire, /CHERRY-825/);
    assert.match(wire, /SAGE-572/);
    assert.match(wire, /Tests passed/);
    assert.doesNotMatch(wire, /OLD_ENCRYPTED_REASONING|The unfinished input/);
    assert.equal(deltas.length, 1);
    assert.deepEqual(toolResults, [['tool-label', 'tool-result']]);
    if (client === 'codex') {
      assert.ok(sent.findIndex(packet => packet.method === 'thread/inject_items') <
        sent.findIndex(packet => packet.method === 'turn/start'));
    }
  });
}
