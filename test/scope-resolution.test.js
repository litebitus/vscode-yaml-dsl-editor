const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analysisProblems,
  analyzeDocument,
  classifiedReferences,
  completionAt,
  definitionAt,
  hoverAt,
} = require('../lib/analyze');
const { isVisible } = require('../lib/scope-resolution');
const {
  scope,
  declaration,
  reference,
  placeholder,
  dslEntry,
  parsedDsl,
} = require('./config-builders');

const inPlaceholders = { positions: ['whole_placeholder', 'placeholder_in_text'] };
const metaArgumentId = { name_source: 'meta_argument', key_token: null, meta_argument_name: 'id' };

const testsDsl = parsedDsl(dslEntry('tests', {
  file_includes: ['**/*.yml'],
  placeholder: placeholder(),
  scopes: {
    GLOBAL: scope({ builtin_names: ['env'] }),
    CASE_VALUES: scope({ regions: ['$.cases'], builtin_names: ['game'] }),
    setup: scope({ regions: ['$.cases', '$.teardown'] }),
    step: scope({ regions: [], later_items_of_declaring_list: true }),
  },
  declarations: [
    declaration('$.setup[*].*', 'setup', metaArgumentId),
    declaration('$.setup[*].id', 'setup', { name_source: 'value', key_token: null }),
    declaration('$.cases[*].steps[*].*', 'step', metaArgumentId),
  ],
  references: [
    reference('^setup\\.(?<name>[a-z0-9_]+)', 'setup', { ...inPlaceholders, text_after_name_allowed: true }),
    reference('^step\\.(?<name>[a-z0-9_]+)', 'step', { ...inPlaceholders, text_after_name_allowed: true }),
    reference('^(?<name>[a-z_]+)$', 'GLOBAL', inPlaceholders),
    reference('^(?<name>[a-z_]+)$', 'CASE_VALUES', inPlaceholders),
  ],
}));

const text = [
  'setup:',
  '  - http(id=login):',
  '      url: ${env} ${game}',
  '  - id: seed',
  '    http: {}',
  'cases:',
  '  - steps:',
  '      - http(id=first): {}',
  '      - http:',
  '          body: ${step.first.token} ${step.later.x} ${setup.seed.id} ${game}',
  '      - http(id=later): {}',
  'teardown:',
  '  - http:',
  '      url: ${setup.login.token[0]}',
  'other:',
  '  - http:',
  '      url: ${setup.login.token}',
  '',
].join('\n');

const filePath = '/repo/mock.yml';

function stackFor(dsl = testsDsl, documentText = text) {
  const doc = analyzeDocument(documentText, filePath, dsl);
  const stack = { symbols: doc.symbols, common: filePath, files: new Map([[filePath, doc]]), root: '/repo', dsl };
  return { doc, stack };
}

test('a scope is visible in the regions it names, or from later items of its own list', () => {
  const { doc, stack } = stackFor();
  assert.deepEqual(doc.symbols.map((symbol) => `${symbol.scope}.${symbol.name}`), [
    'setup.login',
    'setup.seed',
    'step.first',
    'step.later',
  ]);
  const kinds = classifiedReferences(doc, stack).map((classified) => classified.kind);
  assert.deepEqual(kinds, ['builtin', 'error', 'local', 'error', 'local', 'builtin', 'local', 'error']);
});

test('completion offers only the symbols visible where the cursor is', () => {
  const { doc, stack } = stackFor();
  const line = 9;
  const lineText = text.split('\n')[line];
  const position = { line, character: lineText.indexOf('${step.first') + 2 };
  const labels = completionAt(doc, lineText, position, stack).map((item) => item.label);
  assert.deepEqual(labels, ['${setup.login}', '${setup.seed}', '${step.first}', '${env}', '${game}']);
  const setupLine = 2;
  const setupText = text.split('\n')[setupLine];
  const inSetup = { line: setupLine, character: setupText.indexOf('${env') + 2 };
  const setupLabels = completionAt(doc, setupText, inSetup, stack).map((item) => item.label);
  assert.deepEqual(setupLabels, ['${env}']);
});

test('a reference opens on its leading text in any case, and is written in the case its rule spells', () => {
  const taggedDsl = parsedDsl(dslEntry('tagged', {
    file_includes: ['**/*.yml'],
    scopes: { ENTRY: scope() },
    declarations: [declaration('$.Resources.*', 'ENTRY')],
    references: [reference('^!Ref (?<name>[A-Za-z0-9]+)$', 'ENTRY')],
  }));
  const taggedText = 'Resources:\n  MockQueue: {}\nOutputs:\n  MockOutput:\n    Value: !r\n';
  const { doc, stack } = stackFor(taggedDsl, taggedText);
  const lineText = '    Value: !r';
  const items = completionAt(doc, lineText, { line: 4, character: lineText.length }, stack);
  assert.deepEqual(items.map((item) => [item.label, item.range.start.character]), [['!Ref MockQueue', 11]]);
});

test('a symbol with no declared scope, or a site outside its list, sees nothing later items do not reach', () => {
  const followingScope = { regions: [], laterItemsOfDeclaringList: true, namedByParentKey: false, builtinNames: [] };
  const dsl = { scopes: { step: followingScope } };
  const symbol = { scope: 'step', scopeName: 'step', file: '/repo/a.yml', documentPath: ['steps', 0, 'http'] };
  const siteAt = (documentPath, file = '/repo/a.yml') => ({ file, documentPath });
  assert.equal(isVisible({ scope: 'nowhere', scopeName: 'nowhere' }, siteAt([]), dsl), false);
  assert.equal(isVisible(symbol, siteAt(['steps', 1], '/repo/b.yml'), dsl), false);
  assert.equal(isVisible(symbol, null, dsl), false);
  assert.equal(isVisible({ ...symbol, documentPath: ['steps'] }, siteAt(['steps', 1]), dsl), false);
  assert.equal(isVisible(symbol, siteAt(['steps']), dsl), false);
  assert.equal(isVisible(symbol, siteAt(['steps', 1, 'http']), dsl), true);
  const everywhere = { scopes: { step: { ...followingScope, regions: [[]] } } };
  assert.equal(isVisible(symbol, null, everywhere), true);
});

test('a declaration of every name resolves each name in its scope to that key', () => {
  const protocolDsl = parsedDsl(dslEntry('tests', {
    file_includes: ['**/*.yml'],
    scopes: { protocol: scope() },
    declarations: [declaration('$.protocols.*.messages', 'protocol', { declares_every_name: true })],
    references: [
      reference('(?<![A-Za-z0-9_./])protocol\\.(?<name>[a-z0-9_]+)', 'protocol', {
        positions: ['anywhere_in_scalar'],
        text_after_name_allowed: true,
      }),
    ],
  }));
  assert.equal(protocolDsl.declarations[0].declaresEveryName, true);
  const protocolText = [
    'protocols:',
    '  websocket:',
    '    messages: ../protocols/mock/protocol.yml#mock',
    'cases:',
    '  - if: protocol.mock_exists && !protocol.mock_is_money',
    '    steps:',
    "      - websocket(id=spin, if='protocol.mock_is_money'):",
    '          exchange:',
    "            - patch(if='protocol.mock_patched'): {}",
    '',
  ].join('\n');
  const { doc, stack } = stackFor(protocolDsl, protocolText);
  const names = doc.references.map((found) => found.groups.name);
  assert.deepEqual(names, ['mock_exists', 'mock_is_money', 'mock_is_money', 'mock_patched']);
  assert.deepEqual(classifiedReferences(doc, stack).map((classified) => classified.kind), [
    'local',
    'local',
    'local',
    'local',
  ]);
  const position = { line: 4, character: protocolText.split('\n')[4].indexOf('mock_exists') };
  assert.equal(definitionAt(doc, position, stack).range.start.line, 2);
  assert.match(hoverAt(doc, position, stack, null).contents.value, /protocol\.yml#mock/);
  const lineText = '  - if: protocol.';
  assert.deepEqual(completionAt(doc, lineText, { line: 4, character: lineText.length }, stack), []);
  const bare = stackFor(protocolDsl, 'cases:\n  - if: protocol.mock_exists\n');
  assert.deepEqual(classifiedReferences(bare.doc, bare.stack).map((classified) => classified.kind), ['error']);
});

const slashMappedDsl = parsedDsl(dslEntry('tests', {
  file_includes: ['**/*.yml'],
  scopes: { ENTRY: scope({ named_by_parent_key: true }) },
  declarations: [declaration('$.*.*', 'ENTRY', { qualified_name_delimiter_mapping: { '/': '_' } })],
  references: [
    reference('^ref (?<type>[a-z_]+)\\.(?<name>[a-z_]+)', 'ENTRY', { scope_group: 'type', text_after_name_allowed: true }),
  ],
}));

test('a reference names a parent key with its delimiters mapped, and completion writes it so', () => {
  const mappedText = 'mock/queue:\n  orders:\n    a: 1\n  billing:\n    b: ref mock_queue.orders\n    c: ref mock/queue.orders\n';
  const { doc, stack } = stackFor(slashMappedDsl, mappedText);
  assert.deepEqual(doc.symbols.map((symbol) => [symbol.scope, symbol.delimiterMappedScope, symbol.name]), [
    ['mock/queue', 'mock_queue', 'orders'],
    ['mock/queue', 'mock_queue', 'billing'],
  ]);
  assert.deepEqual(classifiedReferences(doc, stack).map((classified) => classified.kind), ['local']);
  const definition = definitionAt(doc, { line: 4, character: 10 }, stack);
  assert.equal(definition.path, filePath);
  const lineText = '    b: ref mock_queue.or';
  const labels = completionAt(doc, lineText, { line: 4, character: lineText.length }, stack).map((item) => item.label);
  assert.ok(labels.includes('ref mock_queue.orders'), JSON.stringify(labels));
});

test('parent keys that map to the same text are a problem at each', () => {
  const collidingText = 'mock/queue:\n  orders: {}\nmock_queue:\n  billing: {}\n';
  const { doc, stack } = stackFor(slashMappedDsl, collidingText);
  const message = '`mock/queue`, `mock_queue` map to the same `mock_queue`';
  assert.deepEqual(analysisProblems(doc, stack).map((problem) => [problem.range.start.line, problem.message]), [
    [0, message],
    [2, message],
  ]);
});

test('a reference names a name with its delimiters mapped, and completion writes it so', () => {
  const mappedText = 'mock/queue:\n  mock/orders:\n    a: 1\n  billing:\n    b: ref mock_queue.mock_orders\n';
  const { doc, stack } = stackFor(slashMappedDsl, mappedText);
  assert.deepEqual(doc.symbols.map((symbol) => [symbol.spelledName, symbol.name]), [
    ['mock/orders', 'mock_orders'],
    ['billing', 'billing'],
  ]);
  assert.deepEqual(classifiedReferences(doc, stack).map((classified) => classified.kind), ['local']);
  const lineText = '    b: ref mock_queue.mock_or';
  const labels = completionAt(doc, lineText, { line: 4, character: lineText.length }, stack).map((item) => item.label);
  assert.ok(labels.includes('ref mock_queue.mock_orders'), JSON.stringify(labels));
});

test('names that map to the same text are a problem at each', () => {
  const collidingText = 'mock/queue:\n  mock/orders: {}\n  mock_orders: {}\n';
  const { doc, stack } = stackFor(slashMappedDsl, collidingText);
  const message = '`mock/orders`, `mock_orders` map to the same `mock_orders`';
  assert.deepEqual(analysisProblems(doc, stack).map((problem) => [problem.range.start.line, problem.message]), [
    [1, message],
    [2, message],
  ]);
});

test('a declaration rule without a delimiter mapping names its parent key as written', () => {
  const unmappedDsl = parsedDsl(dslEntry('tests', {
    file_includes: ['**/*.yml'],
    scopes: { ENTRY: scope({ named_by_parent_key: true }) },
    declarations: [declaration('$.*.*', 'ENTRY')],
    references: [reference('^ref (?<type>[a-z_]+)\\.(?<name>[a-z_]+)', 'ENTRY', { scope_group: 'type' })],
  }));
  assert.deepEqual(unmappedDsl.declarations[0].qualifiedNameDelimiterMapping, {});
  const { doc, stack } = stackFor(unmappedDsl, 'queue:\n  orders: {}\n  billing:\n    b: ref queue.orders\n');
  assert.deepEqual(doc.symbols.map((symbol) => symbol.delimiterMappedScope), ['queue', 'queue']);
  assert.deepEqual(classifiedReferences(doc, stack).map((classified) => classified.kind), ['local']);
  assert.deepEqual(analysisProblems(doc, stack), []);
});
