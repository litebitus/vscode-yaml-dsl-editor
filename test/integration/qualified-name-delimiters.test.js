const assert = require('assert');
const path = require('path');
const vscode = require('vscode');
const {
  shownDocument,
  fixtureCopy,
  typedAfter,
  completionItemsAt,
  positionInText,
  definitionLineAt,
  paintedProblemMessagesBecome,
} = require('./editor-hints');
const { isolateEachTest } = require('./test-isolation');

const QUALIFIED_NAMES_FILE = 'mock-qualified-names.yaml';

function qualifiedNamesFixture() {
  return path.join(vscode.workspace.workspaceFolders[0].uri.fsPath, 'qualified-name-delimiters', QUALIFIED_NAMES_FILE);
}

const labelOf = (item) => (typeof item.label === 'string' ? item.label : item.label.label);

suite('qualified name delimiters', () => {
  isolateEachTest();

  test('go to definition from a reference naming the parent key with its delimiters mapped opens its declaration',
    async () => {
      const doc = (await shownDocument(qualifiedNamesFixture())).document;
      const reference = positionInText(doc, 'ref mock_queue.mock_orders', 'ref '.length);
      assert.equal(await definitionLineAt(doc, reference), 1);
    });

  test('go to definition from a reference naming a name with its delimiters mapped opens its declaration',
    async () => {
      const doc = (await shownDocument(qualifiedNamesFixture())).document;
      const reference = positionInText(doc, 'ref mock_queue.mock_dead_letters', 'ref '.length);
      assert.equal(await definitionLineAt(doc, reference), 5);
    });

  test('a reference being typed is offered with the parent key\'s delimiters mapped', async () => {
    const editor = await shownDocument(path.join(fixtureCopy('qualified-name-delimiters'), QUALIFIED_NAMES_FILE));
    const cursor = await typedAfter(editor, '    size: 1', '\n    other: ref mock_queue.mock_o');
    const offered = (await completionItemsAt(editor.document, cursor)).map(labelOf);
    assert.ok(offered.includes('ref mock_queue.mock_orders'), offered.join(', '));
  });

  test('parent keys that map to the same text are a problem at each', async () => {
    const editor = await shownDocument(path.join(fixtureCopy('qualified-name-delimiters'), QUALIFIED_NAMES_FILE));
    const end = editor.document.lineAt(editor.document.lineCount - 1).range.end;
    await editor.edit((edit) => { edit.insert(end, '\nmock_queue:\n  mock-extra:\n    size: 2\n'); });
    const message = '`mock/queue`, `mock_queue` map to the same `mock_queue`';
    await paintedProblemMessagesBecome(editor.document, [message, message]);
  });

  test('names that map to the same text are a problem at each', async () => {
    const editor = await shownDocument(path.join(fixtureCopy('qualified-name-delimiters'), QUALIFIED_NAMES_FILE));
    const end = editor.document.lineAt(editor.document.lineCount - 1).range.end;
    await editor.edit((edit) => { edit.insert(end, '  mock_dead_letters:\n    size: 4\n'); });
    const message = '`mock/dead_letters`, `mock_dead_letters` map to the same `mock_dead_letters`';
    await paintedProblemMessagesBecome(editor.document, [message, message]);
  });
});
