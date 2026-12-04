const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { Terminal } = require('../vendor/xterm.js');

const source = readFileSync(path.join(__dirname, '../terminal.js'), 'utf8');

function write(term, data) {
  return new Promise(resolve => term.write(data, resolve));
}

test('clearing the active terminal removes queued output and scrollback from that session only', async () => {
  const controls = new Map();
  const document = {
    getElementById(id) {
      if (!controls.has(id)) controls.set(id, {});
      return controls.get(id);
    }
  };
  const context = vm.createContext({
    document,
    ResizeObserver: class {
      observe() {}
    }
  });
  const A8TerminalUI = vm.runInContext(source + '\nA8TerminalUI', context);
  const bridgeCalls = [];
  const ui = new A8TerminalUI((...args) => bridgeCalls.push(args));
  const active = new Terminal({ rows: 3 });
  const other = new Terminal({ rows: 3 });
  try {
    ui.sessions.set('first', { id: 'first', term: active });
    ui.sessions.set('second', { id: 'second', term: other });
    ui.active = 'first';
    await write(active, 'old output\r\n'.repeat(5));
    assert.ok(active.buffer.active.baseY > 0);
    await write(other, 'other session');

    active.write('queued output\r\n$ ');
    controls.get('clearTerminal').onclick();
    ui.active = 'second';
    await write(active, 'new output');

    const buffer = active.buffer.active;
    assert.equal(buffer.baseY, 0);
    assert.equal(buffer.length, active.rows);
    assert.equal(buffer.getLine(0).translateToString(true), '$ new output');
    assert.equal(other.buffer.active.getLine(0).translateToString(true), 'other session');
    assert.deepEqual(bridgeCalls, []);
  } finally {
    active.dispose();
    other.dispose();
  }
});
