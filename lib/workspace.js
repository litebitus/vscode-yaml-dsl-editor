const path = require('path');
const { textHashOf } = require('./text-hash');
const {
  createConfigReader,
  claimFile,
  DEFINITION_DSL,
  OVERLAY_INCLUDES,
} = require('./config');
const { configProblemOf } = require('./config-problems');
const { holdsRenderedValue, templateProblemsOf } = require('./template-reading');
const {
  foldedValueOf,
  docWithoutInclude,
  valueAtPath,
  joinedTwiceKeysOf,
} = require('./overlay-includes');
const { discoverStack, overlayNameOf } = require('./discover');
const { commonLayerNameMatchOf } = require('./common-layer-names');
const { escapeGlob } = require('./glob');
const { createCache, isCapacity, STACK_RECENCY } = require('./cache');
const {
  analyzeDocument,
  hoverAt,
  deprecatedFields,
  definitionAt,
  linksFor,
  classifiedReferences,
  analysisProblems,
  completionAt,
  tokensFor,
  pathToUri,
  uriToPath,
} = require('./analyze');
const {
  terraformVocabulary,
  schemaVocabulary,
  unitedTableOf,
  calledEntryOf,
  tableEntriesOf,
} = require('./function-calls');
const { foldDocument } = require('./fold');
const { overlayDiffLines, selectedKeyPaths } = require('./overlay-diff');
const { keepsBaseAt, deepMerge, removeOptOuts } = require('./merge');
const { keyRangeAt } = require('./tree');
const { validationDocumentOf, validatorBlockOf } = require('./validation-document');
const { loopContextOf, loopsOf, expandedTreeOf, loopBodyKeyWarningsOf } = require('./loops');
const {
  mergeTreeContextOf,
  holdsMergeCalls,
  mergedTreeOf,
  mergeLandingsOf,
  localContentAtSteps,
  localNodeOfReference,
} = require('./merge-macros');
const { collectSymbols } = require('./symbols');
const { referenceScopeOf } = require('./scope-resolution');
const { symbolsOfResolvedKeys } = require('./deferred-keys');
const { schemaResolution } = require('yaml-dsl-spec');
const { isSchemaUrl, parseSchema, unreadSchemaProblem } = require('./schema');
const { createDocumentSchemas } = require('./document-schemas');
const { draftOfSchema, unreadDraftProblem, schemaParserForDocument } = require('./json-schema');
const { codeSpan } = require('./json-schema/render');
const { pathStartsWith } = require('./document-path');
const { mergeTargetTermsOf } = require('./merge-target-terms');
const { zeroRange, rangeBetween } = require('./range');
const { createWorkQueue } = require('./work-queue');
const { createNodeIds } = require('./node-ids');
const {
  createLocalValues,
  chosenDeclarations,
  localsScopeName,
  liesWithinLocal,
  localDeclarationPathsOf,
} = require('./local-values');
const {
  commonLayerSuggestions,
  commonLayerSeedText,
  combinedMoveEdits,
  editedTexts,
  foldsAgreeAfter,
} = require('./common-layer-suggestions');
const { referencedFallbackText } = require('./referenced-fallback-blocks');
const { createSchemaChecks } = require('./schema-checks');
const { createInProcessValidation } = require('./validation-requests');
const { schemaStoreFolderOf } = require('./validation-host');
const {
  schemaCompletionsAt,
  schemaHintAt,
  sharedSchemaCompletionsAt,
  completionMapPathAt,
  completionSiteAt,
} = require('./schema-completion');
const { argumentCompletionsAt } = require('./completion-offers');
const { requiredFieldsToFill } = require('./required-fields');
const { PROBLEM_KINDS, withSchemaNote } = require('./problem-kinds');
const { DARK_THEME } = require('./themes');
const {
  renameRefusal,
  renameEdits,
  renameSubjectAt,
  renameLocationKey,
  renamedDeclarations,
  writtenNameOf,
} = require('./symbol-rename');

const COMMON_LAYER_LABEL = 'common layer';
const COMMON_LAYER_REVISIONS = { revise: 'revise', rebuild: 'rebuild', unread: 'unread' };
const PROBLEM_SEVERITIES = { error: 'error', warning: 'warning', info: 'info' };
const NESTED_INCLUDE_MESSAGE = "a common layer's own include is not followed";

function errorProblem(range, message) {
  return { range, message, severity: PROBLEM_SEVERITIES.error };
}

function unfoundIncludeMessage(include, dsl) {
  if (include.location === null) return 'the include names no location';
  if (include.commonLayerPath === null) return `no location mapping covers \`${include.location}\``;
  return `\`${include.location}\` maps to \`${layerLabelIn(dsl, include.commonLayerPath)}\`, which does not exist`;
}

function lineListText(lines) {
  const shownLines = lines.map((line) => line + 1);
  return shownLines.length === 1 ? `line ${shownLines[0]}` : `lines ${shownLines.join(', ')}`;
}

function unfinishedKeyProblem(unfinishedKey) {
  return {
    range: unfinishedKey.range,
    message: `\`${unfinishedKey.key}\` needs a \`:\``,
    severity: PROBLEM_SEVERITIES.error,
    kind: PROBLEM_KINDS.unfinishedKey,
  };
}

function duplicateKeyProblem(duplicateKey) {
  return {
    range: duplicateKey.range,
    message: `\`${duplicateKey.key}\` is also at ${lineListText(duplicateKey.otherLines)}`,
    severity: PROBLEM_SEVERITIES.warning,
    kind: PROBLEM_KINDS.duplicateKey,
  };
}
const WORK_PRIORITY = {
  active: 0,
  open: 1,
  openSuggestions: 2,
  background: 3,
  backgroundSuggestions: 4,
};
const FUNCTION_TABLE_POINTER = '#/x-yaml-dsl-functions';
const SUGGESTION_QUIET_MILLISECONDS = 500;
const NODE_ID_TABLE_GROWTH_LIMIT = 4;

function liesOutside(folderPath, filePath) {
  const relativePath = path.relative(folderPath, filePath);
  return relativePath === '..' || relativePath.startsWith(`..${path.sep}`);
}

function watchTargetsFor(readerDir, schemaPath) {
  let watchBase = readerDir;
  while (liesOutside(watchBase, schemaPath) && watchBase !== path.dirname(watchBase)) {
    watchBase = path.dirname(watchBase);
  }
  const patternSegments = path.relative(watchBase, schemaPath).split(path.sep).map(escapeGlob);
  return patternSegments.map((_, index) => ({
    base: watchBase,
    pattern: patternSegments.slice(0, index + 1).join('/'),
  }));
}

function changeCovers(changedPath, schemaPath) {
  return changedPath === schemaPath || schemaPath.startsWith(`${changedPath}${path.sep}`);
}

function mergeDocKey(layerPath, mergePoint) {
  return `${layerPath}\n${JSON.stringify(mergePoint)}`;
}

function layerLabelIn(dsl, layerPath) {
  return dsl.dir ? path.relative(dsl.dir, layerPath) : layerPath;
}

function distinctLabelsOf(filePaths) {
  const fileNames = filePaths.map((filePath) => path.basename(filePath));
  return new Map(filePaths.map((filePath, index) => {
    const shared = fileNames.filter((fileName) => fileName === fileNames[index]).length > 1;
    const label = shared ? `${path.basename(path.dirname(filePath))}/${fileNames[index]}` : fileNames[index];
    return [filePath, label];
  }));
}

function parseFoldUri(uri) {
  const prefix = 'yaml-dsl-fold:';
  if (!uri.startsWith(prefix)) return null;
  const [stackPart, overlayPart] = uri.slice(prefix.length).replace(/^\//, '').split('/');
  if (!stackPart || !overlayPart) return null;
  return { stackId: decodeURIComponent(stackPart), overlayName: decodeURIComponent(overlayPart) };
}

function createWorkspace({
  readFile,
  statFile = async () => null,
  readFolderEntries = async () => null,
  terraformFunctions = async () => null,
  timerFunctions = { setTimeout, clearTimeout },
  logError = (message) => console.error(message),
  logInfo = (message) => console.log(message),
  documentSchemas = createDocumentSchemas({ logInfo, logError }),
  suggestionsOfStack = commonLayerSuggestions,
  trackWork = (job) => job,
  createValidation = createInProcessValidation,
}) {
  const cache = createCache();
  const schemaChecks = createSchemaChecks((schemaHash) => cache.schemaObject(schemaHash));
  const validation = createValidation();
  const validationSlots = new Set();
  let validationListener = null;
  let schemaStoreFolder = null;
  const quietTimers = new Map();
  const suggestionsByStack = new Map();
  const originalNamesByFile = new Map();
  const waitingSuggestionStacks = new Set();
  const suggestionPassFinishers = new Map();
  const localValuesByData = new WeakMap();
  const suggestionStacksByData = new WeakMap();
  let suggestionsListener = null;
  const unheldStackMarks = new Map();
  let dsls = [DEFINITION_DSL];
  let configProblems = [];
  const readConfig = createConfigReader();
  const docs = new Map();
  const schemaPathStats = new Map();
  const keptSchemaReaders = new Map();
  let keptSchemasListener = null;
  const claims = new Map();
  let activePath = null;
  let theme = DARK_THEME;
  const visible = new Set();
  const workQueue = createWorkQueue({ interactivePriorityLimit: WORK_PRIORITY.active });
  let terraformLoad = null;
  let terraformTable = null;
  let vocabularyListener = null;
  const openedUris = new Set();
  const includesByLayerPath = new Map();
  const readableCommonLayers = new Set();

  function pairedByIncludes(dsl) {
    return Boolean(dsl.layers) && dsl.layers.commonLayerDiscovery === OVERLAY_INCLUDES;
  }

  function includingPathsOf(layerPath) {
    const including = [];
    for (const [filePath, includes] of includesByLayerPath) {
      if (filePath !== layerPath && includes.some((include) => include.commonLayerPath === layerPath)) {
        including.push(filePath);
      }
    }
    return including;
  }

  function overlayPathsOf(commonPath) {
    return includingPathsOf(commonPath).filter((filePath) => includingPathsOf(filePath).length === 0);
  }

  function followedIncludesOf(filePath) {
    if (includingPathsOf(filePath).length > 0) return [];
    return (includesByLayerPath.get(filePath) || []).filter((include) => include.commonLayerPath !== null
      && include.commonLayerPath !== filePath
      && readableCommonLayers.has(include.commonLayerPath));
  }

  function includeStackIdOf(filePath) {
    if (overlayPathsOf(filePath).length > 0) return filePath;
    const [firstInclude] = followedIncludesOf(filePath);
    return firstInclude ? firstInclude.commonLayerPath : filePath;
  }

  function stackIdFor(filePath, dsl) {
    if (!dsl.layers) return filePath;
    if (pairedByIncludes(dsl)) return includeStackIdOf(filePath);
    return discoverStack(filePath, dsl.layers, dsl.dir).id;
  }

  function claimedStackId(filePath) {
    const claim = claimFile(filePath, dsls);
    return claim.status === 'one' ? stackIdFor(filePath, claim.dsl) : null;
  }

  function priorityOf(stackId) {
    if (activePath && claimedStackId(activePath) === stackId) return WORK_PRIORITY.active;
    for (const doc of docs.values()) {
      if (doc.scheme === 'file' && claimedStackId(doc.path) === stackId) return WORK_PRIORITY.open;
    }
    return WORK_PRIORITY.background;
  }

  function scheduleWork(stackId, work) {
    return workQueue.schedule(priorityOf(stackId), stackId, work);
  }

  function suggestionPriorityOf(stackId) {
    return priorityOf(stackId) === WORK_PRIORITY.background
      ? WORK_PRIORITY.backgroundSuggestions
      : WORK_PRIORITY.openSuggestions;
  }

  function suggestionJobKey(stackId) {
    return `suggestions\n${stackId}`;
  }

  function analyzed(filePath, text) {
    const existing = findEntry(filePath);
    const cached = existing && existing.data.files.get(filePath);
    return Boolean(cached && cached.text === text);
  }

  async function loadSchemaFor(filePath, text, dsl) {
    if (dsl.schemaTextOf) {
      const hash = cache.noteSchema(dsl.schemaTextOf(text), parseSchema);
      return { hash, error: null, watchedPaths: [], fragmentPointer: null };
    }
    const found = await documentSchemas.documentSchemaOf(
      filePath,
      dsl.template ? '' : text,
      dsl.schemaSearchPaths || [],
      dsl.dir || path.dirname(filePath),
    );
    const { watchedPaths, modelineWarnings } = found;
    for (const schemaPath of watchedPaths) schemaPathStats.set(schemaPath, await statFile(schemaPath));
    const unloaded = (error) => ({ hash: null, error, watchedPaths, fragmentPointer: null, modelineWarnings });
    if (found.schemaText === null) return unloaded(found.error);
    const schemaHash = cache.noteSchema(found.schemaText, parseSchema);
    if (!schemaHash) return unloaded(unreadSchemaProblem(found.schemaName, found.schemaText));
    const draftProblem = unreadDraftProblem(cache.schemaObject(schemaHash));
    if (draftProblem) return unloaded(draftProblem);
    return {
      hash: schemaHash,
      error: null,
      watchedPaths,
      fragmentPointer: found.fragmentPointer,
      modelineWarnings,
    };
  }

  function schemaWatchTargets() {
    const targetsByKey = new Map();
    const watchSchemasOf = (readerPath, watchedPaths) => {
      for (const schemaPath of watchedPaths || []) {
        for (const watchTarget of watchTargetsFor(path.dirname(readerPath), schemaPath)) {
          targetsByKey.set(`${watchTarget.base}\n${watchTarget.pattern}`, watchTarget);
        }
      }
    };
    for (const entry of cache.entries()) {
      for (const [readerPath, schema] of entry.data.schemas) watchSchemasOf(readerPath, schema.watchedPaths);
    }
    for (const [readerPath, reader] of keptSchemaReaders) watchSchemasOf(readerPath, reader.watchedPaths);
    return [...targetsByKey.values()];
  }

  function schemaStateText(schema) {
    if (!schema) return 'none';
    return schema.hash ? `hash ${schema.hash.slice(0, 12)}` : schema.error;
  }

  async function reloadSchemas(stackId, readerPaths) {
    const entry = cache.get(stackId);
    if (!entry) return;
    const schemas = new Map(entry.data.schemas);
    let anyReloaded = false;
    for (const readerPath of readerPaths) {
      const readerDoc = entry.data.files.get(readerPath);
      const previousSchema = schemas.get(readerPath);
      const reloadedSchema = await loadSchemaFor(readerPath, readerDoc ? readerDoc.text : '', entry.data.dsl);
      const stateChange = `${schemaStateText(previousSchema)} -> ${schemaStateText(reloadedSchema)}`;
      logInfo(`schema of ${readerPath} reloaded: ${stateChange}`);
      if (reloadedSchema.hash === previousSchema.hash && reloadedSchema.error === previousSchema.error) continue;
      schemas.set(readerPath, reloadedSchema);
      anyReloaded = true;
    }
    if (!anyReloaded) return;
    cache.replaceData(stackId, { ...entry.data, schemas });
    armSuggestions(stackId);
  }

  function layerWatchTargets() {
    const targetsByKey = new Map();
    const keepTarget = (watchTarget) => {
      targetsByKey.set(`${watchTarget.base}\n${watchTarget.pattern}`, watchTarget);
    };
    const watch = (layerPath) => {
      keepTarget({ base: path.dirname(layerPath), pattern: escapeGlob(path.basename(layerPath)) });
    };
    for (const entry of cache.entries()) {
      if (entry.data.layers) entry.data.paths.forEach(watch);
      for (const placeFolder of entry.data.overlayPlaceFolders || []) {
        watchTargetsFor(path.dirname(entry.data.common), placeFolder).forEach(keepTarget);
      }
      for (const searchedFolder of entry.data.searchedOverlayFolders || []) {
        const searchedPattern = `${escapeGlob(path.basename(searchedFolder))}/**`;
        keepTarget({ base: path.dirname(searchedFolder), pattern: searchedPattern });
      }
    }
    for (const includes of includesByLayerPath.values()) {
      for (const include of includes) if (include.commonLayerPath !== null) watch(include.commonLayerPath);
    }
    return [...targetsByKey.values()];
  }

  async function includeTargetsChanged(changedPaths) {
    const refreshes = [];
    for (const changedPath of changedPaths) {
      const includingPaths = includingPathsOf(changedPath);
      if (includingPaths.length === 0) continue;
      const readable = (await textOf(changedPath)) != null;
      if (readable === readableCommonLayers.has(changedPath)) continue;
      if (readable) readableCommonLayers.add(changedPath);
      else readableCommonLayers.delete(changedPath);
      const claim = claimFile(includingPaths[0], dsls);
      if (readable && claim.status === 'one') refreshes.push(refreshIncludeStack(changedPath, claim.dsl));
    }
    await Promise.all(refreshes);
  }

  function openFilePaths() {
    return new Set([...docs.values()].filter((doc) => doc.scheme === 'file').map((doc) => doc.path));
  }

  async function layersChanged(paths) {
    const changedPaths = new Set(paths || []);
    await includeTargetsChanged(changedPaths);
    const openPaths = openFilePaths();
    const revisions = [];
    for (const entry of cache.entries()) {
      if ([...changedPaths].some((changedPath) => touchesOverlayPlace(entry.data, changedPath))) {
        revisions.push(scheduleWork(entry.id, () => rebuildStack(entry.id)));
        continue;
      }
      const layerPaths = entry.data.paths
        .filter((layerPath) => changedPaths.has(layerPath) && !openPaths.has(layerPath));
      if (layerPaths.length === 0) continue;
      revisions.push(scheduleWork(entry.id, async () => {
        let current = cache.get(entry.id);
        let revised = false;
        for (const layerPath of layerPaths) {
          if (!current) return;
          const stored = current.data.files.get(layerPath);
          if ((stored ? stored.text : null) === await textOf(layerPath)) continue;
          current = await revise(current, layerPath);
          revised = true;
        }
        if (revised) armSuggestions(entry.id);
      }));
    }
    await Promise.all(revisions);
  }

  function touchesOverlayPlace(data, changedPath) {
    const placeFolders = data.overlayPlaceFolders || [];
    const searchedFolders = data.searchedOverlayFolders || [];
    return placeFolders.some((placeFolder) => changeCovers(changedPath, placeFolder))
      || searchedFolders.some((searchedFolder) => changeCovers(searchedFolder, changedPath));
  }

  async function rebuildStack(stackId) {
    const current = cache.get(stackId);
    if (!current) return;
    const rebuilt = await stackDataFor(current.data.discoveredFrom, current.data.dsl);
    cache.hold(stackId, rebuilt, flagsFor(stackId));
    armSuggestions(stackId);
  }

  async function schemasChanged(paths) {
    const changedPaths = paths || [];
    const reloadJobs = [];
    for (const entry of cache.entries()) {
      const readerPaths = [];
      for (const [readerPath, schema] of entry.data.schemas) {
        const watchedPaths = schema.watchedPaths || [];
        const schemaTouched = watchedPaths.some((schemaPath) => changedPaths.some(
          (changedPath) => changeCovers(changedPath, schemaPath),
        ));
        if (schemaTouched) readerPaths.push(readerPath);
      }
      if (readerPaths.length) reloadJobs.push(scheduleWork(entry.id, () => reloadSchemas(entry.id, readerPaths)));
    }
    await Promise.all(reloadJobs);
    await keptSchemasChangedBy(changedPaths);
  }

  function sameDiskStat(recorded, current) {
    if (!recorded || !current) return recorded === current;
    return recorded.modifiedMilliseconds === current.modifiedMilliseconds && recorded.size === current.size;
  }

  function openFilesActiveFirst() {
    const openPaths = [...openFilePaths()];
    if (!activePath || !openPaths.includes(activePath)) return openPaths;
    return [activePath, ...openPaths.filter((filePath) => filePath !== activePath)];
  }

  async function checkSchemasOnDisk() {
    const checkedPaths = new Set();
    const changedPaths = [];
    for (const filePath of openFilesActiveFirst()) {
      const entry = findEntry(filePath);
      const schema = entry ? entry.data.schemas.get(filePath) : null;
      for (const schemaPath of (schema && schema.watchedPaths) || []) {
        if (checkedPaths.has(schemaPath) || !schemaPathStats.has(schemaPath)) continue;
        checkedPaths.add(schemaPath);
        const current = await statFile(schemaPath);
        if (sameDiskStat(schemaPathStats.get(schemaPath), current)) continue;
        schemaPathStats.set(schemaPath, current);
        logInfo(`schema ${schemaPath} changed on disk with no change reported`);
        changedPaths.push(schemaPath);
      }
    }
    if (changedPaths.length > 0) await schemasChanged(changedPaths);
  }

  async function textOf(filePath) {
    for (const doc of docs.values()) {
      if (doc.scheme === 'file' && doc.path === filePath) return doc.text;
    }
    try {
      return await readFile(filePath);
    } catch {
      return null;
    }
  }

  function findEntry(filePath) {
    const ownStackId = claimedStackId(filePath);
    return ownStackId === null ? null : cache.get(ownStackId);
  }

  function entriesSharing(filePath, ownStackId) {
    return cache.entries().filter((entry) => entry.id !== ownStackId && entry.data.paths.includes(filePath));
  }

  function openStackIds() {
    const stackIds = new Set();
    for (const doc of docs.values()) {
      if (doc.scheme !== 'file') continue;
      const stackId = claimedStackId(doc.path);
      if (stackId !== null) stackIds.add(stackId);
    }
    return stackIds;
  }

  function pinnedStackIds() {
    const stackIds = openStackIds();
    const activeId = activePath ? claimedStackId(activePath) : null;
    if (activeId !== null) stackIds.add(activeId);
    return stackIds;
  }

  function flagsFor(stackId) {
    return { pinned: pinnedStackIds().has(stackId), onScreen: visible.has(stackId) };
  }

  function activeStackId() {
    if (!activePath) return null;
    const entry = findEntry(activePath);
    return entry ? entry.id : null;
  }

  async function build(filePath, dsl, recency) {
    const data = await stackDataFor(filePath, dsl);
    if (pairedByIncludes(dsl) && data.id !== filePath && cache.get(filePath)) cache.drop(filePath);
    const held = cache.hold(data.id, data, flagsFor(data.id), recency);
    armSuggestions(data.id);
    return held;
  }

  async function flatStackDataFor(filePath, dsl, nodeIds) {
    const text = await textOf(filePath);
    const source = text == null ? '' : text;
    const doc = analyzeDocument(source, filePath, dsl, nodeIds);
    const schema = text == null
      ? { hash: null, error: null, watchedPaths: [], fragmentPointer: null }
      : await loadSchemaFor(filePath, source, dsl);
    return {
      id: filePath,
      common: filePath,
      overlays: {},
      overlayNames: [],
      layers: false,
      dsl,
      paths: [filePath],
      files: new Map([[filePath, doc]]),
      symbols: doc.symbols,
      schemas: new Map([[filePath, schema]]),
      nodeIds,
    };
  }

  async function noteIncludes(filePath, includes, dsl) {
    const before = new Set((includesByLayerPath.get(filePath) || []).map((include) => include.commonLayerPath));
    includesByLayerPath.set(filePath, includes);
    const after = new Set(includes.map((include) => include.commonLayerPath));
    for (const layerPath of after) {
      if (layerPath === null) continue;
      if (await textOf(layerPath) == null) readableCommonLayers.delete(layerPath);
      else readableCommonLayers.add(layerPath);
    }
    const changed = [...new Set([...before, ...after])]
      .filter((layerPath) => layerPath !== null && before.has(layerPath) !== after.has(layerPath));
    for (const layerPath of changed) refreshIncludeStack(layerPath, dsl);
  }

  function refreshIncludeStack(commonPath, dsl) {
    if (!readableCommonLayers.has(commonPath) && !cache.get(commonPath)) return null;
    return scheduleWork(commonPath, async () => {
      const held = cache.get(commonPath);
      if (held) await reviseIncludeStack(held);
      else if (overlayPathsOf(commonPath).length > 0) await build(commonPath, dsl, STACK_RECENCY.unchanged);
    });
  }

  async function includeStackDataFor(filePath, dsl, nodeIds) {
    const text = await textOf(filePath);
    if (text != null) await noteIncludes(filePath, analyzeDocument(text, filePath, dsl, nodeIds).includes, dsl);
    const stackId = includeStackIdOf(filePath);
    if (overlayPathsOf(stackId).length === 0) return flatStackDataFor(filePath, dsl, nodeIds);
    return commonLayerStackDataFor(stackId, dsl, nodeIds);
  }

  async function commonLayerStackDataFor(commonPath, dsl, nodeIds) {
    const textsByPath = new Map();
    const textOfLayer = async (layerPath) => {
      if (!textsByPath.has(layerPath)) textsByPath.set(layerPath, await textOf(layerPath));
      return textsByPath.get(layerPath);
    };
    const files = new Map();
    const schemas = new Map();
    const overlayPaths = [];
    for (const overlayPath of overlayPathsOf(commonPath)) {
      const text = await textOfLayer(overlayPath);
      if (text == null) {
        includesByLayerPath.delete(overlayPath);
        continue;
      }
      const doc = analyzeDocument(text, overlayPath, dsl, nodeIds);
      await noteIncludes(overlayPath, doc.includes, dsl);
      if (!followedIncludesOf(overlayPath).some((include) => include.commonLayerPath === commonPath)) continue;
      files.set(overlayPath, doc);
      schemas.set(overlayPath, await loadSchemaFor(overlayPath, text, dsl));
      overlayPaths.push(overlayPath);
    }
    const commonText = await textOfLayer(commonPath);
    if (overlayPaths.length === 0 || commonText == null) return flatStackDataFor(commonPath, dsl, nodeIds);
    overlayPaths.sort((left, right) => layerLabelIn(dsl, left).localeCompare(layerLabelIn(dsl, right)));
    const mergeDocs = new Map();
    const unmergedDocs = new Map();
    for (const overlayPath of overlayPaths) {
      for (const include of followedIncludesOf(overlayPath)) {
        const layerText = await textOfLayer(include.commonLayerPath);
        if (layerText == null) continue;
        const key = mergeDocKey(include.commonLayerPath, include.holdingPath);
        if (!mergeDocs.has(key)) {
          mergeDocs.set(key, analyzeDocument(layerText, include.commonLayerPath, dsl, nodeIds, include.holdingPath));
        }
        if (!unmergedDocs.has(include.commonLayerPath)) {
          unmergedDocs.set(include.commonLayerPath, analyzeDocument(layerText, include.commonLayerPath, dsl, nodeIds));
        }
      }
    }
    const firstMergePoint = files.get(overlayPaths[0]).includes
      .find((include) => include.commonLayerPath === commonPath).holdingPath;
    files.set(commonPath, mergeDocs.get(mergeDocKey(commonPath, firstMergePoint)));
    schemas.set(commonPath, await loadSchemaFor(commonPath, commonText, dsl));
    const otherLayerPaths = [...unmergedDocs.keys()].filter((layerPath) => layerPath !== commonPath);
    for (const layerPath of otherLayerPaths) {
      const firstKey = [...mergeDocs.keys()].find((key) => key.startsWith(`${layerPath}\n`));
      files.set(layerPath, mergeDocs.get(firstKey));
    }
    const paths = [commonPath, ...overlayPaths, ...otherLayerPaths];
    return {
      id: commonPath,
      common: commonPath,
      commonCandidates: [commonPath],
      discoveredFrom: commonPath,
      stackPath: commonPath,
      overlays: Object.fromEntries(overlayPaths.map((overlayPath) => [overlayPath, overlayPath])),
      overlayNames: overlayPaths,
      overlayLabels: Object.fromEntries(distinctLabelsOf(overlayPaths)),
      layers: true,
      pairedByIncludes: true,
      dsl,
      paths,
      files,
      symbols: paths.flatMap((layerPath) => files.get(layerPath).symbols),
      schemas,
      nodeIds,
      mergeDocs,
      unmergedDocs,
    };
  }

  async function stackDataFor(filePath, dsl, nodeIds = createNodeIds()) {
    if (!dsl.layers) return flatStackDataFor(filePath, dsl, nodeIds);
    if (pairedByIncludes(dsl)) return includeStackDataFor(filePath, dsl, nodeIds);
    const stack = discoverStack(filePath, dsl.layers, dsl.dir);
    let common = stack.commonCandidates[0];
    for (const candidate of stack.commonCandidates) {
      if (await textOf(candidate) == null) continue;
      common = candidate;
      break;
    }
    const layerPaths = [common, ...dsl.layers.overlayFolders.map((overlayName) => stack.overlays[overlayName])];
    const files = new Map();
    const schemas = new Map();
    const symbols = [];
    for (const layerPath of layerPaths) {
      const text = await textOf(layerPath);
      if (text == null) continue;
      const doc = analyzeDocument(text, layerPath, dsl, nodeIds);
      files.set(layerPath, doc);
      symbols.push(...doc.symbols);
      schemas.set(layerPath, await loadSchemaFor(layerPath, text, dsl));
    }
    const places = await overlayPlacesOf(stack, common, files, dsl);
    for (const overlayPath of places.overlaysHoldingNoDocuments) {
      schemas.set(overlayPath, await loadSchemaFor(overlayPath, '', dsl));
    }
    return {
      id: stack.id,
      common,
      commonCandidates: stack.commonCandidates,
      discoveredFrom: filePath,
      stackPath: stack.stackPath,
      overlays: stack.overlays,
      overlayNames: stack.overlayNames,
      ...places,
      layers: true,
      dsl,
      paths: [...layerPaths, ...stack.commonCandidates.filter((candidate) => candidate !== common)],
      files,
      symbols,
      schemas,
      nodeIds,
    };
  }

  async function overlayPlacesOf(stack, common, files, dsl) {
    const { overlayFolders, commonLayerDiscovery } = dsl.layers;
    const overlayPaths = overlayFolders.map((overlayName) => stack.overlays[overlayName]);
    const overlayFileCount = overlayPaths.filter((overlayPath) => files.has(overlayPath)).length;
    const searchesOverlayFolders = overlayFileCount === 0 && commonLayerDiscovery !== 'parent';
    const overlayPlaces = {
      overlayPlaceFolders: overlayPaths.map((overlayPath) => path.dirname(overlayPath)),
      searchedOverlayFolders: searchesOverlayFolders
        ? overlayFolders.map((overlayName) => path.join(path.dirname(common), overlayName))
        : [],
      overlaysHoldingNoDocuments: [],
      documentWithNoOverlays: false,
    };
    if (overlayFileCount === 0) {
      const searchedFolders = overlayPlaces.searchedOverlayFolders;
      if (!(await holdsOverlayFileBelow(searchedFolders, dsl))) {
        return { ...overlayPlaces, documentWithNoOverlays: true };
      }
      const commonLayerFiles = dsl.layers.commonLayerFiles || {};
      const nameMatch = commonLayerNameMatchOf(commonLayerFiles, path.basename(common));
      if (!nameMatch || nameMatch.concern === null) return overlayPlaces;
    }
    const overlaysHoldingNoDocuments = [];
    for (const overlayPath of overlayPaths) {
      if (files.has(overlayPath)) continue;
      const placeFolderEntries = await readFolderEntries(path.dirname(overlayPath));
      if (placeFolderEntries !== null) overlaysHoldingNoDocuments.push(overlayPath);
    }
    return { ...overlayPlaces, overlaysHoldingNoDocuments };
  }

  async function holdsOverlayFileBelow(overlayFolderPaths, dsl) {
    const pendingFolders = [...overlayFolderPaths];
    while (pendingFolders.length > 0) {
      const folderPath = pendingFolders.shift();
      for (const folderEntry of (await readFolderEntries(folderPath)) || []) {
        const entryPath = path.join(folderPath, folderEntry.name);
        if (!folderEntry.isFolder) {
          const claim = claimFile(entryPath, dsls);
          if (claim.status === 'one' && claim.dsl === dsl) return true;
        } else if (!dsl.layers.overlayFolders.includes(folderEntry.name)) {
          pendingFolders.push(entryPath);
        }
      }
    }
    return false;
  }

  function holdsNoDocuments(data, overlayPath) {
    return (data.overlaysHoldingNoDocuments || []).includes(overlayPath);
  }

  function ownValueOf(data, layerPath) {
    return data.files.has(layerPath) ? data.files.get(layerPath).value : null;
  }

  function readsAsCommonLayer(data, filePath) {
    return data.layers && filePath === data.common && !data.documentWithNoOverlays;
  }

  function commonLayerRevisionOf(data, filePath, text) {
    const candidates = data.commonCandidates || [];
    const rank = candidates.indexOf(filePath);
    const commonRank = candidates.indexOf(data.common);
    if (rank < 0 || candidates.length < 2) return COMMON_LAYER_REVISIONS.revise;
    const commonPresent = data.files.has(data.common);
    if (text != null && (rank < commonRank || !commonPresent)) return COMMON_LAYER_REVISIONS.rebuild;
    if (text == null && rank === commonRank) return COMMON_LAYER_REVISIONS.rebuild;
    return rank === commonRank ? COMMON_LAYER_REVISIONS.revise : COMMON_LAYER_REVISIONS.unread;
  }

  function filesWithNodeIds(entry, files) {
    const liveNodes = [...files.values()].reduce((count, doc) => count + doc.nodeCount, 0);
    if (entry.data.nodeIds.size() <= NODE_ID_TABLE_GROWTH_LIMIT * Math.max(liveNodes, 1)) {
      return { files, nodeIds: entry.data.nodeIds };
    }
    const nodeIds = createNodeIds();
    const renumbered = new Map();
    for (const [layerPath, doc] of files) {
      renumbered.set(layerPath, analyzeDocument(doc.text, layerPath, entry.data.dsl, nodeIds));
    }
    return { files: renumbered, nodeIds };
  }

  async function schemaForEdit(entry, filePath, text) {
    const previous = entry.data.files.get(filePath);
    const stored = entry.data.schemas.get(filePath);
    const { dsl } = entry.data;
    if (previous && stored && schemaChoiceOf(dsl, previous.text) === schemaChoiceOf(dsl, text)) return stored;
    return loadSchemaFor(filePath, text, dsl);
  }

  /** What in a file's text names its schema: its version for a definition, else its modeline. */
  function schemaChoiceOf(dsl, text) {
    if (dsl.schemaVersionOf) return dsl.schemaVersionOf(text);
    const modeline = schemaResolution.documentModeline(text);
    return modeline ? modeline.schemaUri : '';
  }

  // A line edit re-parses that file only. Other layers and an unchanged schema stay.
  async function reviseIncludeStack(entry) {
    const data = await stackDataFor(entry.id, entry.data.dsl, entry.data.nodeIds);
    if (data.id !== entry.id) cache.drop(entry.id);
    const held = cache.hold(data.id, data, flagsFor(data.id));
    if (data.id !== entry.id) armSuggestions(data.id);
    return held;
  }

  async function revise(entry, filePath) {
    if (pairedByIncludes(entry.data.dsl)) return reviseIncludeStack(entry);
    const text = await textOf(filePath);
    if (isOverlayOf(entry.data, filePath) && entry.data.files.has(filePath) !== (text != null)) {
      if (text == null) originalNamesByFile.delete(filePath);
      const rebuilt = await stackDataFor(entry.data.discoveredFrom, entry.data.dsl);
      return cache.hold(entry.id, rebuilt, flagsFor(entry.id));
    }
    const commonLayerRevision = commonLayerRevisionOf(entry.data, filePath, text);
    if (commonLayerRevision === COMMON_LAYER_REVISIONS.unread) return entry;
    if (commonLayerRevision === COMMON_LAYER_REVISIONS.rebuild) {
      const rebuilt = await stackDataFor(entry.data.discoveredFrom, entry.data.dsl);
      return cache.hold(entry.id, rebuilt, flagsFor(entry.id));
    }
    const edited = new Map(entry.data.files);
    if (text == null) {
      edited.delete(filePath);
      originalNamesByFile.delete(filePath);
      const schemas = new Map(entry.data.schemas);
      schemas.delete(filePath);
      const symbols = entry.data.paths
        .flatMap((layerPath) => (edited.has(layerPath) ? edited.get(layerPath).symbols : []));
      return cache.hold(entry.id, { ...entry.data, files: edited, symbols, schemas }, flagsFor(entry.id));
    }
    edited.set(filePath, analyzeDocument(text, filePath, entry.data.dsl, entry.data.nodeIds));
    const before = entry.data.files.get(filePath);
    if (before) trackHandRenames(filePath, before, edited.get(filePath).symbols);
    const { files, nodeIds } = filesWithNodeIds(entry, edited);
    const symbols = [];
    for (const layerPath of entry.data.paths) {
      const layer = files.get(layerPath);
      if (layer) symbols.push(...layer.symbols);
    }
    const nextSchema = await schemaForEdit(entry, filePath, text);
    let schemas = entry.data.schemas;
    if (nextSchema !== storedSchema(entry, filePath)) {
      schemas = new Map(entry.data.schemas);
      schemas.set(filePath, nextSchema);
    }
    return cache.hold(entry.id, {
      ...entry.data,
      files,
      symbols,
      schemas,
      nodeIds,
    }, flagsFor(entry.id));
  }

  function trackHandRenames(filePath, before, afterSymbols) {
    const originalNames = new Map(originalNamesByFile.get(filePath) || []);
    for (const { from, to } of renamedDeclarations(before.symbols, afterSymbols)) {
      const fromKey = renameLocationKey(from);
      const original = originalNames.has(fromKey)
        ? originalNames.get(fromKey)
        : { name: from.name, writtenName: writtenNameOf(from, before.text) };
      originalNames.delete(fromKey);
      if (to.name !== original.name) originalNames.set(renameLocationKey(to), original);
    }
    const present = new Set(afterSymbols.map(renameLocationKey));
    for (const locationKey of [...originalNames.keys()]) {
      if (!present.has(locationKey)) originalNames.delete(locationKey);
    }
    if (originalNames.size > 0) originalNamesByFile.set(filePath, originalNames);
    else originalNamesByFile.delete(filePath);
  }

  function storedSchema(entry, filePath) {
    return entry.data.schemas.get(filePath);
  }

  function refreshPins() {
    const pinned = pinnedStackIds();
    for (const entry of cache.entries()) {
      cache.setFlags(entry.id, { pinned: pinned.has(entry.id), onScreen: visible.has(entry.id) });
    }
    cache.rebalance();
  }

  async function setConfigs(entries) {
    dsls = [DEFINITION_DSL];
    configProblems = [];
    for (const entry of entries) {
      const parsed = readConfig(entry.dir, entry.text);
      if (!parsed.ok) configProblems.push({ dir: entry.dir, text: entry.text, problems: parsed.problems });
      for (const dsl of parsed.dsls) dsls.push({ ...dsl, dir: entry.dir });
    }
    loadTerraformVocabulary();
    const residentStacks = cache.entries().map((entry) => ({ id: entry.id, path: entry.data.paths[0] }));
    const builds = [];
    const builtStackIds = new Set();
    for (const doc of docs.values()) {
      if (doc.scheme !== 'file') continue;
      const claim = claimFile(doc.path, dsls);
      claims.set(doc.path, claim);
      if (claim.status === 'one') {
        const stackId = stackIdFor(doc.path, claim.dsl);
        builtStackIds.add(stackId);
        builds.push(scheduleWork(stackId, () => build(doc.path, claim.dsl, STACK_RECENCY.unchanged)));
      }
    }
    for (const resident of residentStacks) {
      if (builtStackIds.has(resident.id)) continue;
      const claim = claimFile(resident.path, dsls);
      if (claim.status !== 'one' || stackIdFor(resident.path, claim.dsl) !== resident.id) {
        cache.drop(resident.id);
        continue;
      }
      builds.push(scheduleWork(resident.id, () => build(resident.path, claim.dsl, STACK_RECENCY.unchanged)));
    }
    await Promise.all(builds);
    refreshPins();
  }

  async function sync(uri, filePath, text) {
    if (parseFoldUri(uri)) {
      docs.set(uri, { uri, path: filePath, text, scheme: 'fold' });
      return;
    }
    const opening = !docs.has(uri);
    docs.set(uri, { uri, path: filePath, text, scheme: 'file' });
    const claim = claimFile(filePath, dsls);
    claims.set(filePath, claim);
    if (claim.status !== 'one') return;
    const id = stackIdFor(filePath, claim.dsl);
    let revised = false;
    await scheduleWork(id, async () => {
      const live = [...docs.values()].find((doc) => doc.scheme === 'file' && doc.path === filePath);
      if (!live) return;
      const entry = findEntry(filePath);
      if (entry && analyzed(filePath, live.text)) {
        if (opening) openedUris.add(uri);
        return;
      }
      if (entry) await revise(entry, filePath);
      else await build(filePath, claim.dsl, STACK_RECENCY.mostRecent);
      for (const sharing of entriesSharing(filePath, id)) await revise(sharing, filePath);
      if (!findEntry(filePath)) await build(filePath, claim.dsl, STACK_RECENCY.mostRecent);
      revised = true;
    });
    if (revised) armSuggestions(id);
    refreshPins();
  }

  function holdSuggestionPass(stackId) {
    if (suggestionPassFinishers.has(stackId)) return;
    trackWork(new Promise((resolve) => { suggestionPassFinishers.set(stackId, resolve); }));
  }

  function finishSuggestionPass(stackId) {
    if (quietTimers.has(stackId) || waitingSuggestionStacks.has(stackId)) return;
    const finish = suggestionPassFinishers.get(stackId);
    if (!finish) return;
    suggestionPassFinishers.delete(stackId);
    finish();
  }

  function armSuggestions(stackId) {
    if (!cache.get(stackId)) return;
    holdSuggestionPass(stackId);
    if (quietTimers.has(stackId)) timerFunctions.clearTimeout(quietTimers.get(stackId));
    quietTimers.set(stackId, timerFunctions.setTimeout(() => {
      quietTimers.delete(stackId);
      queueSuggestions(stackId);
    }, SUGGESTION_QUIET_MILLISECONDS));
  }

  function queueSuggestions(stackId) {
    if (waitingSuggestionStacks.has(stackId)) {
      workQueue.promote(suggestionJobKey(stackId), suggestionPriorityOf(stackId));
      return null;
    }
    waitingSuggestionStacks.add(stackId);
    return workQueue.schedule(suggestionPriorityOf(stackId), suggestionJobKey(stackId), () => {
      waitingSuggestionStacks.delete(stackId);
      try {
        workOutSuggestions(stackId);
      } finally {
        finishSuggestionPass(stackId);
      }
    });
  }

  function mergePointStacksOf(data) {
    const groups = new Map();
    for (const [overlayName, overlayPath] of Object.entries(data.overlays)) {
      const include = foldIncludesOf(data, overlayPath).find((candidate) => candidate.commonLayerPath === data.common);
      if (!include) continue;
      const key = JSON.stringify(include.holdingPath);
      if (!groups.has(key)) groups.set(key, { mergePoint: include.holdingPath, overlays: {} });
      groups.get(key).overlays[overlayName] = { overlayPath, include };
    }
    return [...groups.values()].map(({ mergePoint, overlays }) => {
      const files = new Map([[data.common, data.mergeDocs.get(mergeDocKey(data.common, mergePoint))]]);
      for (const { overlayPath, include } of Object.values(overlays)) {
        files.set(overlayPath, docWithoutInclude(data.files.get(overlayPath), include));
      }
      const layerDocOfText = (filePath, text, nodeIds) => {
        if (filePath === data.common) return analyzeDocument(text, filePath, data.dsl, nodeIds, mergePoint);
        const doc = analyzeDocument(text, filePath, data.dsl, nodeIds);
        const own = Object.values(overlays).find((overlay) => overlay.overlayPath === filePath);
        return own ? docWithoutInclude(doc, own.include) : doc;
      };
      const overlayNames = Object.keys(overlays);
      const overlayPaths = Object.fromEntries(overlayNames.map((name) => [name, overlays[name].overlayPath]));
      return { ...data, files, overlays: overlayPaths, overlayNames, layerDocOfText, mergePoint };
    });
  }

  function suggestionStacksOf(data) {
    if (!data.layers) return [];
    if (!data.pairedByIncludes) return [suggestionStackOf(data)];
    if (!suggestionStacksByData.has(data)) suggestionStacksByData.set(data, mergePointStacksOf(data));
    return suggestionStacksByData.get(data);
  }

  function suggestionStackOf(data) {
    const target = data.layers ? data.commonCandidates[0] : data.common;
    const overlaysHoldingNoDocuments = data.overlaysHoldingNoDocuments || [];
    if (target === data.common && overlaysHoldingNoDocuments.length === 0) return data;
    if (!suggestionStacksByData.has(data)) {
      const files = new Map(data.files);
      for (const overlayPath of overlaysHoldingNoDocuments) {
        files.set(overlayPath, analyzeDocument('', overlayPath, data.dsl, data.nodeIds));
      }
      if (target === data.common) {
        suggestionStacksByData.set(data, { ...data, files });
        return suggestionStacksByData.get(data);
      }
      files.delete(data.common);
      const overlayDocs = data.overlayNames
        .map((name) => files.get(data.overlays[name]))
        .filter(Boolean);
      const { skipKeys } = data.dsl.layers.duplicateCheck;
      const seed = { text: commonLayerSeedText(overlayDocs, skipKeys), keys: skipKeys };
      const targetText = referencedFallbackText(data.files.get(data.common), overlayDocs, data.dsl, seed);
      files.set(target, analyzeDocument(targetText, target, data.dsl, data.nodeIds));
      suggestionStacksByData.set(data, { ...data, common: target, files, commonLayerTextFrom: data.common });
    }
    return suggestionStacksByData.get(data);
  }

  function placedSuggestionsOf(entry) {
    const moves = suggestionStacksOf(entry.data).flatMap((stack) => suggestionsOfStack(stack, schemaChecks)
      .map((suggestion) => ({ suggestion, stack })));
    const renames = renameSuggestionsOf(entry).map((suggestion) => ({ suggestion, stack: entry.data }));
    return [...moves, ...renames];
  }

  function allSuggestionsOf(entry) {
    return placedSuggestionsOf(entry).map(({ suggestion }) => suggestion);
  }

  function handRenamesOf(entry) {
    const handRenames = [];
    for (const [filePath, originalNames] of originalNamesByFile) {
      const doc = entry.data.files.get(filePath);
      if (!doc) continue;
      for (const declaration of doc.symbols) {
        const original = originalNames.get(renameLocationKey(declaration));
        if (original === undefined) continue;
        handRenames.push({
          filePath,
          doc,
          declaration,
          originalName: original.name,
          originalWrittenName: original.writtenName,
          originalNames,
        });
      }
    }
    return handRenames;
  }

  function renameSuggestionsOf(entry) {
    const suggestions = [];
    const handRenames = handRenamesOf(entry);
    for (const { filePath, doc, declaration, originalName, originalWrittenName, originalNames } of handRenames) {
      if (renameRefusal(declaration, doc.text, entry.data.dsl)) continue;
      const keptDeclarations = handRenames
        .filter((other) => other.originalName === originalName
          && other.declaration.scopeName === declaration.scopeName
          && other.declaration.scope === declaration.scope
          && other.declaration.name === declaration.name)
        .map((other) => other.declaration);
      const renamed = renameEdits(entry.data, {
        scopeName: declaration.scopeName,
        scope: declaration.scope,
        referenceScope: referenceScopeOf(declaration),
        oldName: originalName,
        newWrittenName: writtenNameOf(declaration, doc.text),
        nameSpelling: declaration.nameSpelling,
        qualifiedNameDelimiterMapping: declaration.qualifiedNameDelimiterMapping,
        keptDeclarations,
      });
      if (!renamed.problem && renamed.edits.size === 0) originalNames.delete(renameLocationKey(declaration));
      if (renamed.problem || renamed.edits.size === 0) continue;
      const { start, end } = declaration.writtenSpan;
      const edits = new Map(renamed.edits);
      for (const kept of keptDeclarations) {
        if (edits.has(kept.file)) continue;
        const keptText = entry.data.files.get(kept.file).text;
        edits.set(kept.file, [{ ...kept.writtenSpan, text: writtenNameOf(kept, keptText) }]);
      }
      suggestions.push({
        id: `rename:${renameLocationKey(declaration)}:${originalName}`,
        kind: 'rename',
        path: declaration.documentPath,
        edits,
        marks: [{ file: filePath, range: rangeBetween(doc.text, start, end) }],
        rename: {
          oldName: originalName,
          newName: declaration.name,
          declaredAt: {
            uri: pathToUri(filePath),
            range: rangeBetween(doc.text, start, end),
            oldWrittenName: originalWrittenName,
          },
          files: [...renamed.edits].map(([editedPath, edits]) => ({
            label: layerLabelOf(entry, editedPath),
            count: edits.length,
          })),
        },
      });
    }
    return suggestions;
  }

  function workOutSuggestions(stackId) {
    const entry = cache.get(stackId);
    if (!entry) {
      suggestionsByStack.delete(stackId);
      return;
    }
    try {
      suggestionsByStack.set(stackId, allSuggestionsOf(entry));
    } catch (error) {
      suggestionsByStack.delete(stackId);
      logError(`suggestions for ${stackId} could not be worked out: ${error.stack}`);
    }
    if (suggestionsListener) suggestionsListener(stackId);
  }

  function onSuggestions(listener) {
    suggestionsListener = listener;
  }

  function reportUnheldStack(stackId, data) {
    let suggestions = [];
    try {
      suggestions = suggestionStacksOf(data).flatMap((stack) => suggestionsOfStack(stack, schemaChecks));
    } catch (error) {
      logError(`suggestions for ${stackId} could not be worked out: ${error.stack}`);
    }
    const report = marksOfStack(stackId, data, suggestions);
    rememberKeptSchemaReaders(data, report);
    unheldStackMarks.set(stackId, report);
    if (suggestionsListener) suggestionsListener(stackId);
    unheldStackMarks.delete(stackId);
  }

  async function refreshSuggestions(paths) {
    const seen = new Set();
    const jobs = [];
    for (const filePath of paths || []) {
      const claim = claimFile(filePath, dsls);
      if (claim.status !== 'one') continue;
      const stackId = stackIdFor(filePath, claim.dsl);
      if (seen.has(stackId)) continue;
      seen.add(stackId);
      if (cache.get(stackId)) {
        armSuggestions(stackId);
        continue;
      }
      jobs.push(workQueue.schedule(WORK_PRIORITY.backgroundSuggestions, suggestionJobKey(stackId), async () => {
        if (cache.get(stackId)) {
          armSuggestions(stackId);
          return;
        }
        reportUnheldStack(stackId, await stackDataFor(filePath, claim.dsl));
      }));
    }
    await Promise.all(jobs);
  }

  function suggestionMarks(stackId) {
    if (unheldStackMarks.has(stackId)) return unheldStackMarks.get(stackId);
    const entry = cache.get(stackId);
    if (!entry) return { stackId, files: [] };
    const report = marksOfStack(stackId, entry.data, suggestionsByStack.get(stackId) || []);
    rememberKeptSchemaReaders(entry.data, report);
    return report;
  }

  function schemaHashOfStackFile(data, filePath) {
    const schema = data.schemas.get(filePath);
    return schema && schema.hash ? schema.hash : null;
  }

  function rememberKeptSchemaReaders(data, report) {
    for (const file of report.files) {
      const filePath = uriToPath(file.uri);
      if (file.marks.length === 0 && file.warningKinds.length === 0 && !file.validationError) {
        keptSchemaReaders.delete(filePath);
        continue;
      }
      const schema = data.schemas.get(filePath);
      keptSchemaReaders.set(filePath, {
        schemaHash: file.schemaHash,
        watchedPaths: schema ? schema.watchedPaths || [] : [],
      });
    }
  }

  async function currentSchemaOfFile(filePath) {
    const claim = claimFile(filePath, dsls);
    if (claim.status !== 'one') return null;
    const text = await textOf(filePath);
    if (text === null || text === undefined) return null;
    return loadSchemaFor(filePath, text, claim.dsl);
  }

  async function staleKeptSchemaUris(keptFiles) {
    const staleUris = [];
    for (const keptFile of keptFiles || []) {
      const filePath = uriToPath(keptFile.uri);
      const schema = await currentSchemaOfFile(filePath);
      if (!schema) continue;
      const schemaHash = schema.hash || null;
      keptSchemaReaders.set(filePath, { schemaHash, watchedPaths: schema.watchedPaths || [] });
      if (schemaHash !== (keptFile.schemaHash || null)) staleUris.push(keptFile.uri);
    }
    return staleUris;
  }

  async function keptSchemasChangedBy(changedPaths) {
    const staleUris = [];
    for (const [filePath, reader] of [...keptSchemaReaders]) {
      if (findEntry(filePath)) continue;
      const touched = reader.watchedPaths.some((schemaPath) => changedPaths.some(
        (changedPath) => changeCovers(changedPath, schemaPath),
      ));
      if (!touched) continue;
      const schema = await currentSchemaOfFile(filePath);
      const schemaHash = schema ? schema.hash || null : null;
      if (schemaHash === reader.schemaHash) continue;
      keptSchemaReaders.set(filePath, { schemaHash, watchedPaths: schema ? schema.watchedPaths || [] : [] });
      staleUris.push(pathToUri(filePath));
    }
    if (staleUris.length > 0 && keptSchemasListener) keptSchemasListener(staleUris);
  }

  function onKeptSchemasChanged(listener) {
    keptSchemasListener = listener;
  }

  function labeledSuggestion(data, suggestion) {
    if (!data.overlayLabels || suggestion.kind === 'rename') return suggestion;
    const label = (overlayName) => overlayLabelOf(data, overlayName);
    const labels = (overlayNames) => overlayNames.map(label);
    const withOverlayLabel = (item) => ({ ...item, overlay: label(item.overlay) });
    const withOverlaysLabels = (item) => ({ ...item, overlays: labels(item.overlays) });
    return {
      ...suggestion,
      holders: labels(suggestion.holders),
      absent: labels(suggestion.absent),
      differences: suggestion.differences
        .map((difference) => ({ ...difference, values: difference.values.map(withOverlaysLabels) })),
      optOuts: suggestion.optOuts.map(withOverlayLabel),
      keepsCommonValue: labels(suggestion.keepsCommonValue),
      keepsOwnValue: labels(suggestion.keepsOwnValue),
      schemaGroups: suggestion.schemaGroups.map(withOverlaysLabels),
      optOutFailures: suggestion.optOutFailures.map(withOverlayLabel),
      optOutConditionalFields: suggestion.optOutConditionalFields.map(withOverlayLabel),
    };
  }

  function marksOfStack(stackId, data, suggestions) {
    const commonLayerFile = data.layers ? path.relative(data.dsl.dir, suggestionStackOf(data).common) : null;
    const shownSuggestions = suggestions.map((suggestion) => labeledSuggestion(data, suggestion));
    const files = data.paths
      .filter((filePath) => data.files.has(filePath))
      .map((filePath) => ({
        uri: pathToUri(filePath),
        textHash: textHashOf(data.files.get(filePath).text),
        schemaHash: schemaHashOfStackFile(data, filePath),
        warningKinds: warningKindsOfStackFile(data, filePath),
        validationError: schemaProblemsOf({ data }, filePath, data.files.get(filePath)).length > 0,
        marks: shownSuggestions.flatMap((suggestion) => suggestion.marks
          .filter((mark) => mark.file === filePath)
          .map((mark) => ({
            range: mark.range,
            scope: mark.scope,
            suggestion: {
              stackId,
              id: suggestion.id,
              kind: suggestion.kind,
              path: suggestion.path,
              memberPaths: suggestion.memberPaths,
              overlayCount: suggestion.overlayCount,
              holders: suggestion.holders,
              absent: suggestion.absent,
              differences: suggestion.differences,
              differencePaths: suggestion.differencePaths,
              optOuts: suggestion.optOuts,
              keepsCommonValue: suggestion.keepsCommonValue,
              keepsOwnValue: suggestion.keepsOwnValue,
              createsCommonLayer: suggestion.createsCommonLayer,
              commonLayerFile,
              schemaGroups: suggestion.schemaGroups,
              optOutFailures: suggestion.optOutFailures,
              optOutConditionalFields: suggestion.optOutConditionalFields,
              rename: suggestion.rename,
            },
          }))),
      }));
    return { stackId, files };
  }

  async function loadedStack(stackId) {
    if (cache.get(stackId)) return cache.get(stackId);
    const claim = claimFile(stackId, dsls);
    if (claim.status !== 'one' || stackIdFor(stackId, claim.dsl) !== stackId) return null;
    await scheduleWork(stackId, async () => {
      if (!cache.get(stackId)) await build(stackId, claim.dsl, STACK_RECENCY.mostRecent);
    });
    return cache.get(stackId);
  }

  async function applySuggestion(stackId, suggestionId) {
    const entry = await loadedStack(stackId);
    if (!entry) return { problem: 'the stack is no longer in the workspace' };
    const placed = placedSuggestionsOf(entry).find((candidate) => candidate.suggestion.id === suggestionId);
    if (!placed) return { problem: 'the suggestion no longer applies' };
    const { suggestion, stack: suggestionStack } = placed;
    if (suggestion.kind === 'potential_move') return { problem: 'a potential move has no edit to apply' };
    const foldChangeProblem = `the suggestion on ${suggestion.path.join('.')} would change a folded document; `
      + 'nothing was written';
    const edits = suggestion.memberPaths
      ? combinedMoveEdits(suggestionStack, suggestion, schemaChecks)
      : suggestion.edits;
    if (!edits) return { problem: foldChangeProblem };
    const texts = editedTexts(suggestionStack, { edits });
    const checkedByEachMember = Boolean(suggestion.memberPaths) || suggestion.kind === 'rename';
    if (!checkedByEachMember && !foldsAgreeAfter(suggestionStack, suggestion, texts)) {
      return { problem: foldChangeProblem };
    }
    return workspaceChangesOf(entry.data, edits, texts);
  }

  function workspaceChangesOf(data, editsByFile, texts) {
    const fileCreations = [];
    const documentChanges = [];
    const files = [];
    for (const [filePath, edits] of editsByFile) {
      const existing = data.files.get(filePath);
      const text = existing ? existing.text : '';
      const uri = pathToUri(filePath);
      if (!existing) fileCreations.push({ kind: 'create', uri, options: { ignoreIfExists: true } });
      const textEdits = existing
        ? edits.map((edit) => ({ range: rangeBetween(text, edit.start, edit.end), newText: edit.text }))
        : [{ range: rangeBetween(text, 0, 0), newText: texts.get(filePath) }];
      documentChanges.push({ textDocument: { uri, version: null }, edits: textEdits });
      files.push({
        uri,
        textHashBefore: textHashOf(text),
        textHashAfter: textHashOf(texts.get(filePath)),
        fileCreated: !existing,
      });
    }
    return { edit: { documentChanges: [...fileCreations, ...documentChanges] }, files };
  }

  function renameSubjectOf(uri, position) {
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return null;
    const entry = findEntry(docInfo.path);
    const doc = entry && entry.data.files.get(docInfo.path);
    if (!doc) return null;
    cache.touch(entry.id);
    const subject = renameSubjectAt(doc, position, stackOf(entry, docInfo.path));
    if (!subject) return null;
    const { symbol } = subject;
    const declaringDoc = symbol && !symbol.builtin ? entry.data.files.get(symbol.file) : null;
    const declaringText = declaringDoc ? declaringDoc.text : '';
    return { entry, subject, declaringText, refusal: renameRefusal(symbol, declaringText, entry.data.dsl) };
  }

  function prepareRename(uri, position) {
    const found = renameSubjectOf(uri, position);
    if (!found) return null;
    if (found.refusal) return { problem: found.refusal };
    return { range: found.subject.range, placeholder: writtenNameOf(found.subject.symbol, found.declaringText) };
  }

  function rename(uri, position, newName) {
    const found = renameSubjectOf(uri, position);
    if (!found) return { problem: 'there is no name to rename here' };
    if (found.refusal) return { problem: found.refusal };
    const { symbol } = found.subject;
    const renamed = renameEdits(found.entry.data, {
      scopeName: symbol.scopeName,
      scope: symbol.scope,
      referenceScope: referenceScopeOf(symbol),
      oldName: symbol.name,
      newWrittenName: newName,
      nameSpelling: symbol.nameSpelling,
      qualifiedNameDelimiterMapping: symbol.qualifiedNameDelimiterMapping,
    });
    if (renamed.problem) return { problem: renamed.problem };
    const texts = editedTexts(found.entry.data, { edits: renamed.edits });
    return { edit: workspaceChangesOf(found.entry.data, renamed.edits, texts).edit };
  }

  function takeEvicted() {
    const evicted = cache.takeEvicted();
    for (const stackId of evicted) {
      if (quietTimers.has(stackId)) timerFunctions.clearTimeout(quietTimers.get(stackId));
      quietTimers.delete(stackId);
      suggestionsByStack.delete(stackId);
      finishSuggestionPass(stackId);
    }
    dropUnheldValidation();
    return evicted;
  }

  function close(uri) {
    const closing = docs.get(uri);
    docs.delete(uri);
    refreshPins();
    return closing && closing.scheme === 'file' ? layersChanged([closing.path]) : Promise.resolve();
  }

  async function setActive(filePath) {
    activePath = filePath || null;
    if (!activePath) {
      refreshPins();
      return;
    }
    const claim = claimFile(activePath, dsls);
    claims.set(activePath, claim);
    if (claim.status !== 'one') {
      refreshPins();
      return;
    }
    const activeStackId = stackIdFor(activePath, claim.dsl);
    workQueue.promote(activeStackId, WORK_PRIORITY.active);
    workQueue.promote(suggestionJobKey(activeStackId), WORK_PRIORITY.openSuggestions);
    const existing = findEntry(activePath);
    if (existing) cache.touch(existing.id);
    else {
      const requestedPath = activePath;
      await scheduleWork(activeStackId, async () => {
        if (findEntry(requestedPath)) return;
        await build(requestedPath, claim.dsl, STACK_RECENCY.mostRecent);
      });
    }
    refreshPins();
  }

  function setVisibleFolds(stackIds) {
    visible.clear();
    for (const id of stackIds || []) visible.add(id);
    refreshPins();
    for (const id of visible) cache.touch(id);
  }

  function setCacheCapacities({ schemaStoreCapacity, ...inMemoryCapacities }) {
    if (!isCapacity(schemaStoreCapacity)) throw new Error('schemaStoreCapacity must be a whole number, 1 or more');
    cache.setCapacities(inMemoryCapacities);
    documentSchemas.setStoreCapacity(schemaStoreCapacity);
    if (validation.setInMemorySchemaCapacity) {
      validation.setInMemorySchemaCapacity(inMemoryCapacities.inMemorySchemaCapacity);
    }
    if (validation.setSchemaStoreCapacity) validation.setSchemaStoreCapacity(schemaStoreCapacity);
  }

  function setTheme(chosenTheme) {
    theme = chosenTheme;
  }

  async function whenAnalyzed(uri) {
    const fold = parseFoldUri(uri);
    if (fold) {
      await workQueue.settledFor(fold.stackId);
      return;
    }
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return;
    const claim = claimFile(docInfo.path, dsls);
    if (claim.status !== 'one') return;
    const stackId = stackIdFor(docInfo.path, claim.dsl);
    workQueue.promote(stackId, priorityOf(stackId));
    if (!findEntry(docInfo.path) && !workQueue.hasWork(stackId)) {
      scheduleWork(stackId, async () => {
        if (findEntry(docInfo.path)) return;
        await build(docInfo.path, claim.dsl, STACK_RECENCY.mostRecent);
      });
    }
    await workQueue.settledFor(stackId);
  }

  function takeReanalyzedUris() {
    const stackIds = new Set(cache.takeReanalyzed());
    const reanalyzedUris = [...openedUris].filter((uri) => docs.has(uri));
    openedUris.clear();
    for (const doc of docs.values()) {
      if (doc.scheme === 'fold') {
        const foldTarget = parseFoldUri(doc.uri);
        if (foldTarget && stackIds.has(foldTarget.stackId)) reanalyzedUris.push(doc.uri);
        continue;
      }
      const entry = findEntry(doc.path);
      if (entry && stackIds.has(entry.id) && !reanalyzedUris.includes(doc.uri)) reanalyzedUris.push(doc.uri);
    }
    return reanalyzedUris;
  }

  function lineRange(line) {
    return { start: { line, character: 0 }, end: { line, character: 0 } };
  }

  function heldPathLengthOf(file, problemPath) {
    for (let held = problemPath.length; held > 0; held -= 1) {
      if (keyRangeAt(file.tree, problemPath.slice(0, held))) return held;
    }
    return 0;
  }

  function schemaProblemAt(file, problemPath, message, schemaNote) {
    const held = heldPathLengthOf(file, problemPath);
    const range = held > 0
      ? keyRangeAt(file.tree, problemPath.slice(0, held))
      : lineRange(modelineLine(file.text));
    return withSchemaNote({ ...errorProblem(range, message), kind: PROBLEM_KINDS.validationError }, schemaNote);
  }

  function schemaStoreFolderFor(dsl) {
    const opted = Boolean(dsl.performance && dsl.performance.schemaStore);
    return opted ? schemaStoreFolder : null;
  }

  function localPathsOf(data, filePath) {
    const layers = [filePath, data.common].map((layerPath) => (layerPath ? data.files.get(layerPath) : null));
    return localDeclarationPathsOf(layers.flatMap((layer) => (layer ? layer.symbols : [])), data.dsl);
  }

  function validationProblemsOf(data, schemaFilePath, writtenValue) {
    const document = validationDocumentOf(
      writtenValue,
      data.dsl,
      functionTableOf(data, schemaFilePath),
      localPathsOf(data, schemaFilePath),
    );
    const schemaHash = schemaHashOfStackFile(data, schemaFilePath);
    if (!schemaHash) return [];
    const schemaRoot = cache.schemaObject(schemaHash);
    if (!draftOfSchema(schemaRoot)) return [];
    validationSlots.add(schemaFilePath);
    const problems = validation.problemsOf({
      slot: schemaFilePath,
      schemaHash,
      schemaRoot,
      schemaStoreFolder: schemaStoreFolderFor(data.dsl),
      document: document.resolvedDocument(),
      fragmentPointer: fragmentPointerOf(data, schemaFilePath),
      validator: validatorBlockOf(data.dsl),
    });
    return document.sourceProblemsOf(problems || []);
  }

  function validationAnswered(slot) {
    for (const entry of cache.entries()) {
      if (entry.data.files.has(slot)) cache.replaceData(entry.id, entry.data);
    }
    if (validationListener) validationListener();
  }

  validation.onAnswered(validationAnswered);

  function onValidationAnswered(listener) {
    validationListener = listener;
  }

  function setStorageFolder(folder) {
    schemaStoreFolder = folder ? schemaStoreFolderOf(folder) : null;
    documentSchemas.setStorageFolder(folder);
  }

  function dropUnheldValidation() {
    for (const schemaHash of cache.takeDroppedSchemaHashes()) validation.dropSchema(schemaHash);
    for (const slot of [...validationSlots]) {
      const holdsSlot = (entry) => entry.data.files.has(slot) || holdsNoDocuments(entry.data, slot);
      if (cache.find(holdsSlot)) continue;
      validationSlots.delete(slot);
      validation.dropSlot(slot);
    }
  }

  function deprecatedFieldsOfStackFile(data, filePath) {
    return deprecatedFields(
      data.files.get(filePath),
      schemaOfStackFile(data, filePath),
      fragmentPointerOf(data, filePath),
      singleFoldValueOf(data, filePath),
    );
  }

  function macroWarningsOfStackFile(data, filePath) {
    const file = data.files.get(filePath);
    if (!file || !file.tree) return [];
    const loops = loopsOf(file.tree, loopContextOf(data.dsl, functionTableOf(data, filePath)));
    return loopBodyKeyWarningsOf(loops).map((warning) => ({
      ...warning,
      severity: PROBLEM_SEVERITIES.warning,
      kind: PROBLEM_KINDS.macroWarning,
    }));
  }

  function warningKindsOfStackFile(data, filePath) {
    const warningKinds = [];
    if (deprecatedFieldsOfStackFile(data, filePath).length > 0) warningKinds.push(PROBLEM_KINDS.deprecation);
    if (macroWarningsOfStackFile(data, filePath).length > 0) warningKinds.push(PROBLEM_KINDS.macroWarning);
    return warningKinds;
  }

  function fragmentPointerOf(data, filePath) {
    const schema = data.schemas.get(filePath);
    return schema && schema.fragmentPointer !== undefined ? schema.fragmentPointer : null;
  }

  function foldIncludesOf(data, overlayPath) {
    const overlay = data.files.get(overlayPath);
    return (overlay ? overlay.includes : []).filter((include) => include.commonLayerPath !== null
      && data.mergeDocs.has(mergeDocKey(include.commonLayerPath, include.holdingPath)));
  }

  function mergeDocOf(data, include) {
    return data.mergeDocs.get(mergeDocKey(include.commonLayerPath, include.holdingPath));
  }

  function includeMergeBehaviorOf(data, overlayPath, include) {
    const table = functionTableOf(data, overlayPath);
    const callees = include.conditionValues.map((value) => calledEntryOf(table, value, true));
    const mergeCallee = callees.find((called) => called && called.entry.macro && called.entry.macro.kind === 'merge');
    return mergeCallee ? mergeCallee.entry.macro.mergeBehavior : null;
  }

  function foldValueOf(data, overlayPath, folding = {}) {
    const overlay = data.files.get(overlayPath);
    if (data.pairedByIncludes) {
      const unmergedValueOf = (layerPath) => data.unmergedDocs.get(layerPath).value;
      const mergeBehaviorOf = (include) => includeMergeBehaviorOf(data, overlayPath, include);
      return foldedValueOf(
        overlay.value,
        foldIncludesOf(data, overlayPath),
        unmergedValueOf,
        { ...folding, mergeBehaviorOf },
      );
    }
    const common = data.files.get(data.common);
    const commonValue = common ? common.value : {};
    const overlayValue = ownValueOf(data, overlayPath);
    return removeOptOuts(deepMerge(commonValue, overlayValue), commonValue, overlayValue);
  }

  function isOverlayOf(data, filePath) {
    return data.layers && filePath !== data.common && Object.values(data.overlays).includes(filePath);
  }

  function readDocumentFor(data, filePath) {
    const file = data.files.get(filePath);
    if (!file && !holdsNoDocuments(data, filePath)) return null;
    const written = isOverlayOf(data, filePath)
      ? foldValueOf(data, filePath, { keepsIncludeKeys: true })
      : file.value;
    return validationDocumentOf(written, data.dsl, functionTableOf(data, filePath), localPathsOf(data, filePath));
  }

  function validatedValueOf(data, filePath) {
    const document = readDocumentFor(data, filePath);
    return document ? document.value : undefined;
  }

  function schemaPathInLoopsOf(data, filePath) {
    const document = readDocumentFor(data, filePath);
    return document ? document.expandedPathOf : (documentPath) => documentPath;
  }

  function singleFoldValueOf(data, filePath) {
    return readsAsCommonLayer(data, filePath) ? undefined : validatedValueOf(data, filePath);
  }

  function overlayFoldProblems(entry, overlayPath) {
    const { data } = entry;
    const overlay = data.files.get(overlayPath);
    const common = data.files.get(data.common);
    const overlayUnread = overlay ? !overlay.tree || overlay.errors.length > 0 : !common;
    if (overlayUnread || (common && common.errors.length > 0)) return [];
    const foldProblems = validationProblemsOf(data, overlayPath, foldValueOf(data, overlayPath));
    if (data.pairedByIncludes) return foldProblems.map((problem) => includeFoldProblemOf(data, overlayPath, problem));
    return foldProblems.map((problem) => {
      const inOverlay = !common || (Boolean(overlay)
        && heldPathLengthOf(overlay, problem.path) >= heldPathLengthOf(common, problem.path));
      return { ...problem, file: inOverlay ? overlayPath : data.common };
    });
  }

  function includeFoldProblemOf(data, overlayPath, problem) {
    let holder = { file: overlayPath, doc: data.files.get(overlayPath) };
    let heldLength = heldPathLengthOf(holder.doc, problem.path);
    for (const include of foldIncludesOf(data, overlayPath)) {
      const mergeDoc = mergeDocOf(data, include);
      const mergeHeldLength = heldPathLengthOf(mergeDoc, problem.path);
      if (mergeHeldLength <= heldLength) continue;
      holder = { file: include.commonLayerPath, doc: mergeDoc };
      heldLength = mergeHeldLength;
    }
    return { ...problem, file: holder.file, locatingDoc: holder.doc };
  }

  function commonLayerSchemaProblems(entry, file) {
    const problemsSeen = new Map();
    for (const overlayPath of presentOverlayPaths(entry)) {
      for (const problem of overlayFoldProblems(entry, overlayPath)) {
        if (problem.file !== entry.data.common) continue;
        const mergePoint = problem.locatingDoc ? problem.locatingDoc.mergePoint : [];
        const problemKey = JSON.stringify([problem.path.slice(mergePoint.length), problem.message, problem.schemaNote]);
        if (!problemsSeen.has(problemKey)) problemsSeen.set(problemKey, { problem, overlayNames: [] });
        problemsSeen.get(problemKey).overlayNames.push(layerLabelOf(entry, overlayPath));
      }
    }
    return [...problemsSeen.values()].map(({ problem, overlayNames }) => schemaProblemAt(
      problem.locatingDoc || file,
      problem.path,
      `${problem.message} (${overlayNames.join(', ')})`,
      problem.schemaNote,
    ));
  }

  function schemaProblemsOf(entry, filePath, file) {
    const { data } = entry;
    if (!file.tree || file.errors.length > 0) return [];
    if (readsAsCommonLayer(data, filePath)) return commonLayerSchemaProblems(entry, file);
    if (data.layers && presentOverlayPaths(entry).includes(filePath)) {
      return overlayFoldProblems(entry, filePath)
        .filter((problem) => problem.file === filePath)
        .map((problem) => schemaProblemAt(file, problem.path, problem.message, problem.schemaNote));
    }
    if (data.pairedByIncludes) return [];
    return validationProblemsOf(data, filePath, file.value)
      .map((problem) => schemaProblemAt(file, problem.path, problem.message, problem.schemaNote));
  }

  function unfoundIncludesOf(dsl, filePath, file) {
    if (!pairedByIncludes(dsl) || includingPathsOf(filePath).length > 0) return [];
    return file.includes.filter((include) => include.commonLayerPath === null
      || !readableCommonLayers.has(include.commonLayerPath));
  }

  function includeProblemsOf(dsl, filePath, file) {
    if (!pairedByIncludes(dsl)) return [];
    if (includingPathsOf(filePath).length > 0) {
      return file.includes.map((include) => errorProblem(include.keyRange, NESTED_INCLUDE_MESSAGE));
    }
    return unfoundIncludesOf(dsl, filePath, file).map((include) => ({
      range: include.locationRange,
      message: unfoundIncludeMessage(include, dsl),
      severity: PROBLEM_SEVERITIES.info,
    }));
  }

  function joinedTwiceProblemsOf(data, filePath, file) {
    if (!data.pairedByIncludes || !isOverlayOf(data, filePath)) return [];
    return foldIncludesOf(data, filePath)
      .filter((include) => includeMergeBehaviorOf(data, filePath, include) === 'join')
      .flatMap((include) => joinedTwiceKeysOf(include, file.value, data.unmergedDocs.get(include.commonLayerPath).value)
        .map((key) => errorProblem(include.keyRange, `\`${key}\` is set twice in a join`)));
  }

  function everyNameSymbolsOf(data, filePath) {
    const file = data.files.get(filePath);
    if (!file) return [];
    const unlistedScopes = Object.entries(data.dsl.scopes || {}).filter(([, scope]) => !scope.namedByParentKey);
    return unfoundIncludesOf(data.dsl, filePath, file).flatMap((include) => unlistedScopes.map(([scopeName]) => ({
      scope: scopeName,
      scopeName,
      name: null,
      everyName: true,
      nameSpelling: 'as_written',
      call: false,
      file: filePath,
      keyRange: include.locationRange,
      writtenSpan: null,
      documentPath: include.keyPath,
      valueText: '',
      valueIsScalar: false,
    })));
  }

  function modelineLine(text) {
    const modeline = schemaResolution.documentModeline(String(text || ''));
    return modeline ? modeline.line - 1 : 0;
  }

  function problems(uri) {
    if (uri.startsWith('file://') && path.basename(uriToPath(uri)) === 'yaml-dsl.yml') {
      const configDir = path.dirname(uriToPath(uri));
      return configProblems
        .filter((read) => read.dir === configDir)
        .flatMap((read) => read.problems.map((diagnostic) => {
          const { range, message, schemaNote } = configProblemOf(read.text, diagnostic);
          return withSchemaNote(errorProblem(range, message), schemaNote);
        }));
    }
    const doc = docs.get(uri);
    if (!doc || doc.scheme !== 'file') return [];
    const claim = claims.get(doc.path) || { status: 'none' };
    if (claim.status === 'many') {
      return [errorProblem(zeroRange(), `claimed by ${claim.ids.join(' and ')}`)];
    }
    if (claim.status !== 'one') return [];
    const entry = findEntry(doc.path);
    if (!entry) return [];
    const file = entry.data.files.get(doc.path);
    const fileProblems = [];
    const stack = stackOf(entry, doc.path);
    if (file) {
      for (const err of file.errors) fileProblems.push(errorProblem(err.range, err.message));
      for (const unfinishedKey of file.unfinishedKeys) fileProblems.push(unfinishedKeyProblem(unfinishedKey));
      for (const duplicateKey of file.duplicateKeys) fileProblems.push(duplicateKeyProblem(duplicateKey));
      for (const problem of analysisProblems(file, stack)) fileProblems.push(errorProblem(problem.range, problem.message));
      fileProblems.push(...macroWarningsOfStackFile(entry.data, doc.path));
      fileProblems.push(...schemaProblemsOf(entry, doc.path, file));
      fileProblems.push(...includeProblemsOf(entry.data.dsl, doc.path, file));
      fileProblems.push(...joinedTwiceProblemsOf(entry.data, doc.path, file));
      fileProblems.push(...mergeTargetProblemsOf(entry, doc.path));
      for (const field of deprecatedFieldsOfStackFile(entry.data, doc.path)) {
        fileProblems.push(withSchemaNote({
          range: field.range,
          hoverRange: field.fieldRange,
          message: field.message,
          severity: PROBLEM_SEVERITIES.warning,
          kind: PROBLEM_KINDS.deprecation,
        }, field.schemaNote));
      }
      if (file.templateReading) {
        const knownProblems = fileProblems.filter((problem) => !holdsRenderedValue(problem.range, file.renderedRanges));
        fileProblems.length = 0;
        fileProblems.push(...knownProblems);
        for (const problem of templateProblemsOf(file.templateReading, file.text)) {
          fileProblems.push(withSchemaNote(errorProblem(problem.range, problem.message), problem.schemaNote));
        }
      }
    }
    const schemaLine = lineRange(modelineLine(file ? file.text : ''));
    const schema = entry.data.schemas.get(doc.path);
    if (schema && schema.error) {
      fileProblems.push({ range: schemaLine, message: schema.error, severity: PROBLEM_SEVERITIES.info });
    }
    const modelineUrlRange = file ? modelineUrlRangeOf(file.text) : null;
    for (const message of schema && schema.modelineWarnings ? schema.modelineWarnings : []) {
      fileProblems.push({ range: modelineUrlRange || schemaLine, message, severity: PROBLEM_SEVERITIES.info });
    }
    for (const message of stack.vocabulary ? stack.vocabulary.problems : []) {
      fileProblems.push(errorProblem(schemaLine, message));
    }
    for (const message of stack.vocabulary ? stack.vocabulary.notices : []) {
      fileProblems.push({ range: schemaLine, message, severity: PROBLEM_SEVERITIES.info });
    }
    return fileProblems;
  }

  function decorations(uri) {
    return { references: references(uri), problems: problems(uri), deprecatedFields: deprecatedFieldsOf(uri) };
  }

  function deprecatedFieldsOf(uri) {
    const doc = docs.get(uri);
    if (!doc || doc.scheme !== 'file') return [];
    const entry = findEntry(doc.path);
    if (!entry) return [];
    return deprecatedFieldsOfStackFile(entry.data, doc.path)
      .map((field) => withSchemaNote(
        { struckRange: field.range, fieldRange: field.fieldRange, message: field.message },
        field.schemaNote,
      ));
  }

  function schemaFor(entry, filePath) {
    return schemaOfStackFile(entry.data, filePath);
  }

  function schemaOfStackFile(data, filePath) {
    const schema = data.schemas.get(filePath);
    if (!schema || !schema.hash) return null;
    return cache.schemaObject(schema.hash);
  }

  function usesTerraformVocabulary(dsl) {
    return Boolean(dsl.function) && dsl.function.definitions.includes('terraform');
  }

  function loadTerraformVocabulary() {
    if (terraformLoad || !dsls.some(usesTerraformVocabulary)) return terraformLoad;
    terraformLoad = terraformFunctions().then((metadata) => {
      terraformTable = terraformVocabulary(metadata);
      if (!terraformTable) return;
      for (const entry of cache.entries()) cache.replaceData(entry.id, entry.data);
      if (vocabularyListener) vocabularyListener();
    });
    return terraformLoad;
  }

  function onVocabularyLoaded(listener) {
    vocabularyListener = listener;
  }

  function functionTableOf(data, filePath) {
    const vocabulary = vocabularyFor(data, filePath);
    return vocabulary ? vocabulary.table : null;
  }

  function vocabularyFor(data, filePath) {
    const functionConfig = data.dsl.function;
    if (!functionConfig) return null;
    const overlayPaths = data.layers && filePath === data.common ? presentOverlayPathsIn(data) : [];
    if (overlayPaths.length > 0) {
      const overlayVocabularies = overlayPaths.map((overlayPath) => vocabularyFor(data, overlayPath));
      return {
        table: unitedTableOf(overlayVocabularies.map((vocabulary) => vocabulary.table)),
        complete: overlayVocabularies.every((vocabulary) => vocabulary.complete),
        problems: [],
        notices: [],
      };
    }
    const tables = [];
    let complete = true;
    const vocabularyProblems = [];
    const vocabularyNotices = [];
    for (const definition of functionConfig.definitions) {
      if (definition === 'terraform') {
        if (terraformTable) tables.push(terraformTable);
        else complete = false;
        continue;
      }
      const published = schemaVocabulary(schemaOfStackFile(data, filePath), FUNCTION_TABLE_POINTER);
      if (published.vocabulary) tables.push(published.vocabulary);
      else complete = false;
      if (published.problem) vocabularyProblems.push(published.problem);
      if (published.notice) vocabularyNotices.push(published.notice);
    }
    return { table: unitedTableOf(tables), complete, problems: vocabularyProblems, notices: vocabularyNotices };
  }

  function localValuesFor(entry, filePath, symbols, localContentAt) {
    if (!localValuesByData.has(entry.data)) localValuesByData.set(entry.data, new Map());
    const byFile = localValuesByData.get(entry.data);
    if (!byFile.has(filePath)) {
      const localStack = { symbols, common: entry.data.common, dsl: entry.data.dsl, localContentAt };
      byFile.set(filePath, createLocalValues(localStack, filePath));
    }
    return byFile.get(filePath);
  }

  function macroAwareSymbolsOf(data, symbols, loopContext, mergeTreeContext) {
    const expandsLoops = hasLoopMacros(loopContext.table);
    if (!expandsLoops && !hasMergeMacros(mergeTreeContext.table)) return symbols;
    const expandedFiles = new Map();
    const expandedFileOf = (filePath) => {
      if (!expandedFiles.has(filePath)) {
        const file = data.files.get(filePath);
        const tree = file ? file.tree : null;
        const looped = expandsLoops && Boolean(tree) && loopsOf(tree, loopContext).length > 0;
        const merging = holdsMergeCalls(tree, mergeTreeContext);
        const loopExpandedTree = looped ? expandedTreeOf(tree, loopContext) : tree;
        expandedFiles.set(filePath, looped || merging
          ? {
            written: new Set(file.symbols),
            expanded: collectSymbols(
              merging ? mergedTreeOf(loopExpandedTree, mergeTreeContext) : loopExpandedTree,
              data.dsl,
              filePath,
              file.text,
            ),
          }
          : null);
      }
      return expandedFiles.get(filePath);
    };
    const replaced = new Set();
    const macroAware = [];
    for (const symbol of symbols) {
      const expandedFile = expandedFileOf(symbol.file);
      if (!expandedFile || !expandedFile.written.has(symbol)) {
        macroAware.push(symbol);
        continue;
      }
      if (replaced.has(symbol.file)) continue;
      replaced.add(symbol.file);
      macroAware.push(...expandedFile.expanded);
    }
    return macroAware;
  }

  function hasMacrosOfKind(table, kind) {
    return Boolean(table) && tableEntriesOf(table).some(([, entry]) => entry.macro && entry.macro.kind === kind);
  }

  function hasLoopMacros(table) {
    return hasMacrosOfKind(table, 'loop');
  }

  function hasMergeMacros(table) {
    return hasMacrosOfKind(table, 'merge');
  }

  function mergeTreeContextFor(data, filePath, foldSymbols, table) {
    const scopeName = localsScopeName(data.dsl);
    const localSymbols = scopeName
      ? chosenDeclarations({ symbols: foldSymbols, common: data.common }, scopeName, filePath)
      : new Map();
    return mergeTreeContextOf(data.dsl, table, { localSymbols, fileOf: (localFile) => data.files.get(localFile) });
  }

  function stackOf(entry, filePath) {
    const vocabulary = vocabularyFor(entry.data, filePath);
    const table = vocabulary ? vocabulary.table : null;
    const foldSymbols = [...symbolsInFold(entry, filePath), ...everyNameSymbolsOf(entry.data, filePath)];
    const mergeTreeContext = mergeTreeContextFor(entry.data, filePath, foldSymbols, table);
    const loopContext = loopContextOf(entry.data.dsl, table, {
      localNodeOf: (text) => localNodeOfReference(text, mergeTreeContext),
    });
    const symbols = macroAwareSymbolsOf(entry.data, foldSymbols, loopContext, mergeTreeContext);
    const foldFiles = [...new Set([filePath, entry.data.common].filter(Boolean))];
    const localContentAt = (name, steps) => localContentAtSteps(name, steps, mergeTreeContext);
    const localValues = localValuesFor(entry, filePath, symbols, localContentAt);
    const stack = {
      symbols: symbolsOfResolvedKeys(symbols, entry.data.dsl, localValues),
      localContentAt,
      loops: foldFiles.flatMap((foldFile) => {
        const file = entry.data.files.get(foldFile);
        if (!file || !file.tree) return [];
        return loopsOf(file.tree, loopContext).map((loop) => ({ ...loop, file: foldFile }));
      }),
      common: entry.data.common,
      files: entry.data.files,
      root: entry.data.dsl && entry.data.dsl.dir,
      dsl: entry.data.dsl,
      vocabulary,
      localValues,
      layerLabelOf: (layerPath) => layerLabelOf(entry, layerPath),
    };
    if (!entry.data.layers || filePath !== entry.data.common) return stack;
    const overlayVocabularies = presentOverlayPathsIn(entry.data).map((overlayPath) => ({
      label: layerLabelOf(entry, overlayPath),
      vocabulary: vocabularyFor(entry.data, overlayPath),
    }));
    const vocabularies = overlayVocabularies.length > 0 ? overlayVocabularies : undefined;
    return { ...stack, vocabularies, foldsHolding: foldsHoldingOf(entry, stack) };
  }

  function foldsHoldingOf(entry, commonStack) {
    const commonPath = entry.data.common;
    const commonAlone = [{
      file: commonPath,
      stack: { ...commonStack, symbols: commonStack.symbols.filter((symbol) => symbol.file === commonPath) },
    }];
    const overlayPaths = presentOverlayPaths(entry);
    const overlayFolds = new Map();
    const overlayFold = (overlayPath) => {
      if (!overlayFolds.has(overlayPath)) {
        overlayFolds.set(overlayPath, { file: overlayPath, stack: stackOf(entry, overlayPath) });
      }
      return overlayFolds.get(overlayPath);
    };
    if (entry.data.pairedByIncludes) return () => overlayPaths.map(overlayFold);
    return (ref) => {
      const holding = overlayPaths.filter((overlayPath) => keepsBaseAt(
        ownValueOf(entry.data, overlayPath),
        ref.documentPath,
        ref.inKey,
      ));
      return holding.length > 0 ? holding.map(overlayFold) : commonAlone;
    };
  }

  function layerLabelOf(entry, layerPath) {
    if (entry.data.layers && layerPath === entry.data.common) return commonLayerLabelOf(entry);
    const overlay = Object.entries(entry.data.overlays || {})
      .find(([, overlayPath]) => overlayPath === layerPath);
    return overlay ? overlayLabelOf(entry.data, overlay[0]) : path.relative(entry.data.dsl.dir, layerPath);
  }

  function commonLayerLabelOf(entry) {
    const commonFileName = path.basename(entry.data.common);
    const namedAsOverlays = Object.values(entry.data.overlays || {})
      .some((overlayPath) => path.basename(overlayPath) === commonFileName);
    return namedAsOverlays ? COMMON_LAYER_LABEL : `${COMMON_LAYER_LABEL} (${commonFileName})`;
  }

  function overlayLabelOf(data, overlayName) {
    return data.overlayLabels ? data.overlayLabels[overlayName] : overlayName;
  }

  function presentOverlayPaths(entry) {
    return presentOverlayPathsIn(entry.data);
  }

  function presentOverlayPathsIn(data) {
    return data.overlayNames
      .map((overlayName) => data.overlays[overlayName])
      .filter((overlayPath) => data.files.has(overlayPath) || holdsNoDocuments(data, overlayPath));
  }

  function foldReaderPathOf(data, overlayName) {
    const overlayPath = data.overlays[overlayName];
    return presentOverlayPathsIn(data).includes(overlayPath) ? overlayPath : data.common;
  }

  function render(data, overlayName) {
    const commonFile = data.files.get(data.common);
    const overlayPath = data.overlays[overlayName];
    const overlayFile = overlayPath ? data.files.get(overlayPath) : null;
    if (data.pairedByIncludes && overlayFile) {
      return foldDocument(overlayLabelOf(data, overlayName), null, foldValueOf(data, overlayPath), true);
    }
    return foldDocument(
      overlayName,
      commonFile ? commonFile.value : null,
      overlayFile ? overlayFile.value : null,
      Boolean(overlayFile),
    );
  }

  function hover(uri, position) {
    const fold = parseFoldUri(uri);
    if (fold) {
      const entry = cache.get(fold.stackId);
      if (!entry) return null;
      cache.touch(entry.id);
      const rendered = render(entry.data, fold.overlayName);
      const prefer = foldReaderPathOf(entry.data, fold.overlayName);
      const doc = analyzeDocument(rendered.text, prefer, entry.data.dsl);
      const foldSchema = {
        label: null,
        schema: schemaFor(entry, prefer),
        documentValue: validationDocumentOf(
          doc.value,
          entry.data.dsl,
          functionTableOf(entry.data, prefer),
          localDeclarationPathsOf(doc.symbols, entry.data.dsl),
        ).value,
      };
      return hoverAt(doc, position, stackOf(entry, prefer), foldSchema.schema, [foldSchema], theme);
    }
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return null;
    const entry = findEntry(docInfo.path);
    if (!entry) return null;
    cache.touch(entry.id);
    return hoverAt(
      entry.data.files.get(docInfo.path),
      position,
      stackOf(entry, docInfo.path),
      schemaFor(entry, docInfo.path),
      labeledSchemasOf(entry, docInfo.path),
      theme,
      mergedLocalSchemasOf(entry, docInfo.path),
    );
  }

  function mergeFoldsOf(entry, filePath) {
    const overlayPaths = entry.data.layers && filePath === entry.data.common ? presentOverlayPaths(entry) : [];
    if (overlayPaths.length > 0) {
      return overlayPaths.map((overlayPath) => ({
        foldFile: overlayPath,
        label: layerLabelOf(entry, overlayPath),
      }));
    }
    return [{ foldFile: filePath, label: null }];
  }

  function schemaPathInFoldOf(data, foldFile, treeFile) {
    const inLoops = schemaPathInLoopsOf(data, foldFile);
    if (treeFile === foldFile || !data.pairedByIncludes) return inLoops;
    const inOverlay = schemaPathInOverlay(data, foldFile);
    return (documentPath) => inLoops(inOverlay(documentPath));
  }

  function foldLandingsOf(entry, foldFile) {
    const { data } = entry;
    const table = functionTableOf(data, foldFile);
    if (!hasMergeMacros(table)) return [];
    const foldSymbols = [...symbolsInFold(entry, foldFile), ...everyNameSymbolsOf(data, foldFile)];
    const context = mergeTreeContextFor(data, foldFile, foldSymbols, table);
    const commonHeld = data.layers && foldFile !== data.common && data.files.has(data.common);
    const treeFiles = (commonHeld ? [data.common, foldFile] : [foldFile])
      .filter((treeFile) => data.files.has(treeFile));
    return treeFiles.flatMap((treeFile) => {
      const tree = data.files.get(treeFile).tree;
      if (!holdsMergeCalls(tree, context)) return [];
      const schemaPathOf = schemaPathInFoldOf(data, foldFile, treeFile);
      return mergeLandingsOf(tree, treeFile, context).map((landing) => ({ ...landing, schemaPathOf }));
    });
  }

  function mergedLocalSchemasOf(entry, filePath) {
    const { data } = entry;
    let folds = null;
    return (mapPath) => {
      if (!liesWithinLocal(mapPath, data.dsl)) return null;
      folds = folds || mergeFoldsOf(entry, filePath)
        .map((fold) => ({ ...fold, landings: foldLandingsOf(entry, fold.foldFile) }));
      const readings = folds.flatMap(({ foldFile, label, landings }) => {
        const holding = landings
          .filter((landing) => landing.filePath === filePath && pathStartsWith(mapPath, landing.writtenPath));
        return (label === null ? holding.slice(0, 1) : holding).map((landing) => ({
          label,
          targetPath: landing.targetPath,
          schema: schemaFor(entry, foldFile),
          documentValue: validatedValueOf(data, foldFile),
          fragmentPointer: label === null ? fragmentPointerOf(data, foldFile) : null,
          schemaPathOf: (documentPath) => landing.schemaPathOf([
            ...landing.targetPath,
            ...documentPath.slice(landing.writtenPath.length),
          ]),
        }));
      });
      return readings.length > 0 ? readings : null;
    };
  }

  function mergeTargetProblemsOf(entry, filePath) {
    const problems = [];
    const reported = new Set();
    for (const { foldFile, label } of mergeFoldsOf(entry, filePath)) {
      const landings = foldLandingsOf(entry, foldFile);
      if (landings.length === 0) continue;
      const parser = schemaParserForDocument(schemaFor(entry, foldFile), validatedValueOf(entry.data, foldFile));
      if (!parser) continue;
      const landingsByLocal = new Map();
      for (const landing of landings) {
        const localKey = JSON.stringify([landing.filePath, landing.writtenPath]);
        if (!landingsByLocal.has(localKey)) landingsByLocal.set(localKey, []);
        landingsByLocal.get(localKey).push(landing);
      }
      for (const sameLocal of landingsByLocal.values()) {
        const targetsBySchema = new Map();
        for (const landing of sameLocal) {
          const targetSchema = parser.nodeAt(landing.schemaPathOf(landing.targetPath));
          if (targetSchema === null) continue;
          const schemaKey = JSON.stringify(targetSchema);
          if (!targetsBySchema.has(schemaKey)) targetsBySchema.set(schemaKey, []);
          targetsBySchema.get(schemaKey).push({ label, path: landing.targetPath });
        }
        if (targetsBySchema.size < 2) continue;
        const listed = [...targetsBySchema.values()]
          .map((targets) => codeSpan(mergeTargetTermsOf(targets).join(', ')));
        const targetsText = `${listed.slice(0, -1).join(', ')} and ${listed.at(-1)}`;
        for (const landing of sameLocal.filter((candidate) => candidate.call.filePath === filePath)) {
          const message = `${codeSpan(landing.contentText)} is merged into maps with different schemas: ${targetsText}`;
          const problemKey = JSON.stringify([landing.call.keyRange, message]);
          if (reported.has(problemKey)) continue;
          reported.add(problemKey);
          problems.push(errorProblem(landing.call.keyRange, message));
        }
      }
    }
    return problems;
  }

  function labeledSchemasOf(entry, filePath) {
    const { data } = entry;
    if (!readsAsCommonLayer(data, filePath)) {
      return [{
        label: null,
        schema: schemaFor(entry, filePath),
        documentValue: validatedValueOf(data, filePath),
        fragmentPointer: fragmentPointerOf(data, filePath),
        schemaPathOf: schemaPathInLoopsOf(data, filePath),
      }];
    }
    return presentOverlayPaths(entry).map((overlayPath) => {
      const inLoops = schemaPathInLoopsOf(data, overlayPath);
      const inOverlay = data.pairedByIncludes ? schemaPathInOverlay(data, overlayPath) : (documentPath) => documentPath;
      return {
        label: layerLabelOf(entry, overlayPath),
        schema: schemaFor(entry, overlayPath),
        documentValue: validatedValueOf(data, overlayPath),
        schemaPathOf: (documentPath) => inLoops(inOverlay(documentPath)),
      };
    });
  }

  function schemaPathInOverlay(data, overlayPath) {
    const commonMergePoint = data.files.get(data.common).mergePoint;
    const include = foldIncludesOf(data, overlayPath).find((candidate) => candidate.commonLayerPath === data.common);
    return (documentPath) => [...include.holdingPath, ...documentPath.slice(commonMergePoint.length)];
  }

  function definition(uri, position) {
    const fold = parseFoldUri(uri);
    if (fold) {
      const entry = cache.get(fold.stackId);
      if (!entry) return null;
      cache.touch(entry.id);
      const rendered = render(entry.data, fold.overlayName);
      const prefer = foldReaderPathOf(entry.data, fold.overlayName);
      const doc = analyzeDocument(rendered.text, prefer, entry.data.dsl);
      return definitionAt(doc, position, stackOf(entry, prefer));
    }
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return null;
    const entry = findEntry(docInfo.path);
    if (!entry) return null;
    cache.touch(entry.id);
    return definitionAt(entry.data.files.get(docInfo.path), position, stackOf(entry, docInfo.path));
  }

  function links(uri) {
    const fold = parseFoldUri(uri);
    if (fold) {
      const entry = cache.get(fold.stackId);
      if (!entry) return [];
      const rendered = render(entry.data, fold.overlayName);
      const prefer = foldReaderPathOf(entry.data, fold.overlayName);
      const doc = analyzeDocument(rendered.text, prefer, entry.data.dsl);
      return linksFor(doc, stackOf(entry, prefer));
    }
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return [];
    const schemaLinks = schemaLinksOf(docInfo);
    const entry = findEntry(docInfo.path);
    if (!entry) return schemaLinks;
    const doc = entry.data.files.get(docInfo.path);
    return [...schemaLinks, ...includeLinksOf(docInfo.path), ...linksFor(doc, stackOf(entry, docInfo.path))];
  }

  function includeLinksOf(filePath) {
    return followedIncludesOf(filePath).map((include) => ({
      range: include.locationRange,
      target: pathToUri(include.commonLayerPath),
      targets: [],
    }));
  }

  function modelineUrlRangeOf(text) {
    const modeline = schemaResolution.documentModeline(String(text || ''));
    if (!modeline) return null;
    const modelineText = String(text).split('\n')[modeline.line - 1];
    const character = Array.from(modelineText).slice(0, modeline.column - 1).join('').length;
    const start = { line: modeline.line - 1, character };
    return { start, end: { line: start.line, character: character + modeline.schemaUri.length } };
  }

  function schemaLinksOf(docInfo) {
    const modeline = schemaResolution.documentModeline(docInfo.text);
    if (!modeline) return [];
    const { schemaUri } = modeline;
    const target = isSchemaUrl(schemaUri)
      ? schemaUri
      : pathToUri(path.resolve(path.dirname(docInfo.path), schemaUri.split('#')[0]));
    return [{ range: modelineUrlRangeOf(docInfo.text), target, targets: [] }];
  }

  function analysisOf(uri) {
    const fold = parseFoldUri(uri);
    if (fold) {
      const entry = cache.get(fold.stackId);
      if (!entry) return null;
      const rendered = render(entry.data, fold.overlayName);
      const prefer = foldReaderPathOf(entry.data, fold.overlayName);
      return { entry, doc: analyzeDocument(rendered.text, prefer, entry.data.dsl) };
    }
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return null;
    const entry = findEntry(docInfo.path);
    if (!entry) return null;
    return { entry, doc: entry.data.files.get(docInfo.path) };
  }

  function references(uri) {
    const analysis = analysisOf(uri);
    return analysis ? classifiedReferences(analysis.doc, stackOf(analysis.entry, analysis.doc.filePath)) : null;
  }

  function semanticTokens(uri) {
    const analysis = analysisOf(uri);
    return analysis ? tokensFor(analysis.doc, stackOf(analysis.entry, analysis.doc.filePath)) : [];
  }

  function sameSymbol(left, right) {
    return left.scope === right.scope && left.name === right.name;
  }

  function symbolsInFold(entry, filePath) {
    const { symbols, common: commonPath } = entry.data;
    if (!entry.data.layers) return symbols;
    const commonSymbols = symbols.filter((symbol) => symbol.file === commonPath);
    if (filePath !== commonPath && entry.data.pairedByIncludes) {
      const mergedSymbols = isOverlayOf(entry.data, filePath)
        ? foldIncludesOf(entry.data, filePath).flatMap((include) => mergeDocOf(entry.data, include).symbols)
        : [];
      return [...symbols.filter((symbol) => symbol.file === filePath), ...mergedSymbols];
    }
    if (filePath !== commonPath) {
      return [...symbols.filter((symbol) => symbol.file === filePath), ...commonSymbols];
    }
    const overlayPaths = presentOverlayPaths(entry);
    if (overlayPaths.length === 0) return commonSymbols;
    const [firstOverlay, ...otherOverlays] = overlayPaths;
    const inEveryOverlay = symbols.filter((symbol) => symbol.file === firstOverlay
      && otherOverlays.every((overlayPath) => symbols.some(
        (other) => other.file === overlayPath && sameSymbol(other, symbol),
      )));
    return [...commonSymbols, ...inEveryOverlay];
  }

  function completion(uri, position) {
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return [];
    const entry = findEntry(docInfo.path);
    if (!entry) return [];
    const lineText = docInfo.text.split('\n')[position.line] || '';
    const stack = stackOf(entry, docInfo.path);
    const rootPath = mergePointOf(entry.data, docInfo.path);
    const site = completionSiteAt(docInfo.text, position, entry.data.dsl.tagKeys, rootPath);
    const argumentItems = argumentCompletionsAt(site, stack, theme);
    return [
      ...completionAt(entry.data.files.get(docInfo.path), lineText, position, stack, theme),
      ...(argumentItems || schemaCompletionsOf(entry, docInfo, position)),
    ];
  }

  function schemaCompletionsOf(entry, docInfo, position) {
    const site = { tagKeys: entry.data.dsl.tagKeys, rootPath: mergePointOf(entry.data, docInfo.path) };
    const mapPath = completionMapPathAt(docInfo.text, position, site.tagKeys, site.rootPath);
    const mergedLocalSchemas = mapPath ? mergedLocalSchemasOf(entry, docInfo.path)(mapPath) : null;
    if (mergedLocalSchemas) return sharedSchemaCompletionsAt(docInfo.text, position, mergedLocalSchemas, site);
    return schemaCompletionsAt(docInfo.text, position, schemaFor(entry, docInfo.path), {
      ...site,
      documentValue: singleFoldValueOf(entry.data, docInfo.path),
      fragmentPointer: fragmentPointerOf(entry.data, docInfo.path),
      schemaPathOf: schemaPathInLoopsOf(entry.data, docInfo.path),
    });
  }

  function shapeHint(uri, position) {
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return null;
    const entry = findEntry(docInfo.path);
    if (!entry) return null;
    return schemaHintAt(docInfo.text, position, schemaFor(entry, docInfo.path), {
      tagKeys: entry.data.dsl.tagKeys,
      rootPath: mergePointOf(entry.data, docInfo.path),
      documentValue: singleFoldValueOf(entry.data, docInfo.path),
      fragmentPointer: fragmentPointerOf(entry.data, docInfo.path),
      schemaPathOf: schemaPathInLoopsOf(entry.data, docInfo.path),
      theme,
    });
  }

  function mergePointOf(data, filePath) {
    const file = data.files.get(filePath);
    return file ? file.mergePoint : [];
  }

  function commonLayerKeysAt(data, filePath, mapPath) {
    if (data.pairedByIncludes && isOverlayOf(data, filePath)) {
      const heldMaps = foldIncludesOf(data, filePath)
        .map((include) => valueAtPath(mergeDocOf(data, include).value, mapPath))
        .filter((held) => held && typeof held === 'object' && !Array.isArray(held));
      return [...new Set(heldMaps.flatMap((held) => Object.keys(held)))];
    }
    if (!data.layers || filePath === data.common || !data.files.has(data.common)) return [];
    let value = data.files.get(data.common).value;
    for (const segment of mapPath) value = value && typeof value === 'object' ? value[segment] : undefined;
    return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
  }

  function requiredFieldsAt(uri, keyLine) {
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return null;
    const entry = findEntry(docInfo.path);
    if (!entry) return null;
    return requiredFieldsToFill({
      text: docInfo.text,
      keyLine,
      schema: schemaFor(entry, docInfo.path),
      documentValue: singleFoldValueOf(entry.data, docInfo.path),
      rootPath: mergePointOf(entry.data, docInfo.path),
      fragmentPointer: fragmentPointerOf(entry.data, docInfo.path),
      schemaPathOf: schemaPathInLoopsOf(entry.data, docInfo.path),
      dsl: entry.data.dsl,
      heldKeysAt: (mapPath) => commonLayerKeysAt(entry.data, docInfo.path, mapPath),
    });
  }

  function foldsFor(filePath) {
    const entry = findEntry(filePath);
    if (!entry || !entry.data.layers) return { stackId: null, overlayNames: [], overlayLabels: [] };
    const overlayName = overlayNameOf(filePath, entry.data);
    const overlayNames = overlayName ? [overlayName] : entry.data.overlayNames.slice();
    const overlayLabels = overlayNames.map((name) => overlayLabelOf(entry.data, name));
    return { stackId: entry.id, overlayNames, overlayLabels };
  }

  function foldText(stackId, overlayName) {
    const entry = cache.get(stackId);
    if (!entry || !entry.data.layers) return '';
    return render(entry.data, overlayName).text;
  }

  function overlayDiffSubject(uri) {
    const docInfo = docs.get(uri);
    if (!docInfo || docInfo.scheme !== 'file') return null;
    const entry = findEntry(docInfo.path);
    const doc = entry && entry.data.layers ? entry.data.files.get(docInfo.path) : null;
    return doc ? { entry, doc } : null;
  }

  function presentOverlayNames(entry) {
    const overlayPaths = presentOverlayPathsIn(entry.data);
    return entry.data.overlayNames
      .filter((overlayName) => overlayPaths.includes(entry.data.overlays[overlayName]));
  }

  function stackTitleOf(data) {
    return path.relative(data.dsl.dir, data.stackPath) || '.';
  }

  function overlayDiffStack(uri) {
    const subject = overlayDiffSubject(uri);
    if (!subject) return null;
    const overlayNames = presentOverlayNames(subject.entry);
    const overlayLabels = overlayNames.map((overlayName) => overlayLabelOf(subject.entry.data, overlayName));
    return { title: stackTitleOf(subject.entry.data), overlayNames, overlayLabels };
  }

  function overlayDiff(uri, range, overlayNames) {
    const subject = overlayDiffSubject(uri);
    if (!subject) return null;
    const selectedPaths = selectedKeyPaths(subject.doc.tree, range);
    if (selectedPaths.length === 0) return null;
    const { data } = subject.entry;
    const overlays = presentOverlayNames(subject.entry)
      .filter((overlayName) => overlayNames.includes(overlayName))
      .map((overlayName) => ({
        overlayName: overlayLabelOf(data, overlayName),
        value: render(data, overlayName).value,
      }));
    if (overlays.length === 0) return null;
    return { title: stackTitleOf(data), lines: overlayDiffLines(overlays, selectedPaths) };
  }

  return {
    setConfigs,
    sync,
    close,
    setActive,
    setVisibleFolds,
    problems,
    decorations,
    hover,
    definition,
    links,
    references,
    semanticTokens,
    completion,
    shapeHint,
    requiredFieldsAt,
    foldsFor,
    foldText,
    overlayDiffStack,
    overlayDiff,
    schemaWatchTargets,
    schemasChanged,
    checkSchemasOnDisk,
    layerWatchTargets,
    layersChanged,
    takeReanalyzedUris,
    whenAnalyzed,
    cache,
    onVocabularyLoaded,
    vocabularyReady: () => terraformLoad || Promise.resolve(),
    takeEvicted,
    setCacheCapacities,
    setTheme,
    onSuggestions,
    staleKeptSchemaUris,
    onKeptSchemasChanged,
    suggestionMarks,
    applySuggestion,
    prepareRename,
    rename,
    queueSuggestions,
    refreshSuggestions,
    onValidationAnswered,
    setStorageFolder,
    whenValidated: () => validation.whenSettled(),
    dispose: () => validation.close(),
  };
}

module.exports = { createWorkspace, parseFoldUri };
