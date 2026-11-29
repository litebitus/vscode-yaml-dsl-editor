const path = require('path');
const {
  readDefinitions,
  yamlDslSchema,
  yamlReader,
  YAML_DSL_VERSIONS,
} = require('yaml-dsl-spec');
const { matchAny } = require('./glob');
const { commonLayerNameMatchOf } = require('./common-layer-names');
const { parseAt } = require('./document-path');

const OVERLAY_INCLUDES = 'overlay_includes';
const CONFIG_FILE_NAME = 'yaml-dsl.yml';
const CONFIG_ROOT_TOKEN = '{config_root}';
const DEFINITION_LANGUAGE = 'yaml-dsl-definition';
const NEWEST_MAJOR = YAML_DSL_VERSIONS
  .filter((version) => !version.includes('.'))
  .reduce((newest, version) => (Number(version) > Number(newest) ? version : newest));

/**
 * The version a `yaml-dsl.yml` is read as: the one its `version` states where the
 * standard reads it, else the newest major.
 */
function definitionVersionOf(text) {
  const { node } = yamlReader.parseYaml(CONFIG_FILE_NAME, text, []);
  const stated = node ? node.get('version') : null;
  const version = stated ? stated.asStr() : null;
  return YAML_DSL_VERSIONS.includes(version) ? version : NEWEST_MAJOR;
}

/**
 * The DSL every `yaml-dsl.yml` is a document of: the standard's schema of the
 * file, at the version the file states, and nothing else.
 */
const DEFINITION_DSL = {
  id: DEFINITION_LANGUAGE,
  readsDefinitions: true,
  fileIncludes: [],
  fileExcludes: [],
  schemaSearchPaths: [],
  tagKeys: [],
  layers: null,
  placeholder: null,
  function: null,
  locals: null,
  loops: null,
  keySortOrders: [],
  validator: null,
  performance: { schemaStore: false },
  scopes: {},
  declarations: [],
  references: [],
  schemaVersionOf: definitionVersionOf,
  schemaTextOf: (text) => JSON.stringify(yamlDslSchema(definitionVersionOf(text))),
};

function pathEntriesOf(entries, moreFields = () => ({})) {
  return (entries || []).map((entry) => ({
    path: entry.path,
    tokens: parseAt(entry.path),
    skipKeys: entry.skip_keys,
    includesSubtree: entry.includes_subtree === true,
    ...moreFields(entry),
  }));
}

function duplicateCheckOf(written) {
  return { depth: written.depth, keyDepths: { ...written.key_depths }, skipKeys: written.skip_keys };
}

function overlayIncludeOf(written) {
  return {
    keyPaths: written.key_paths.map(parseAt),
    valueConditions: written.value_conditions.map(({ key, value }) => ({ key, value })),
    locationPath: parseAt(written.location_path),
    locationMappings: written.location_mappings.map(({ local, remote }) => ({ local, remote })),
  };
}

function layersOf(written) {
  if (!written) return null;
  const duplicateCheck = duplicateCheckOf(written.duplicate_check);
  if (written.common_layer_discovery === OVERLAY_INCLUDES) {
    return {
      overlayFolders: [],
      commonLayerDiscovery: OVERLAY_INCLUDES,
      commonLayerFiles: {},
      overlayIncludes: written.overlay_includes.map(overlayIncludeOf),
      duplicateCheck,
    };
  }
  const commonLayerFiles = Object.fromEntries(Object.entries(written.common_layer_files || {})
    .map(([layerFileName, names]) => [layerFileName, names.slice()]));
  return {
    overlayFolders: written.overlay_folders,
    commonLayerDiscovery: written.common_layer_discovery,
    commonLayerFiles,
    overlayIncludes: [],
    duplicateCheck,
  };
}

function placeholderOf(written) {
  if (!written) return null;
  return {
    pattern: written.pattern,
    escapePrefix: written.escape_prefix === undefined ? null : written.escape_prefix,
    unscannedPaths: pathEntriesOf(written.unscanned_paths),
  };
}

function markerFunctionOf(written) {
  if (!written) return null;
  return {
    callMarker: written.call_marker,
    splatOperator: written.splat_operator,
    callsWithoutNameAllowed: written.calls_without_name_allowed,
  };
}

function functionOf(written) {
  if (!written) return null;
  return {
    definitions: written.definitions,
    callResultReferencePositions: written.call_result_reference_positions,
    callsNotAllowedAt: pathEntriesOf(written.calls_not_allowed_at),
    markerFunction: markerFunctionOf(written.marker_function),
  };
}

function localsOf(written) {
  if (!written) return null;
  return {
    scopeName: written.scope_name,
    pathSeparator: written.path_separator === undefined ? null : written.path_separator,
  };
}

function loopsOf(written) {
  return written ? { scopeName: written.scope_name } : null;
}

function keySortOrdersOf(written) {
  return pathEntriesOf(written, (entry) => ({
    order: entry.order,
    firstKeys: entry.first_keys,
    lastKeys: entry.last_keys,
  }));
}

function validatorOf(written) {
  if (!written) return null;
  return {
    mergeBaseKeys: written.merge_base_keys || [],
    childValuesFromParentKey: written.child_values_from_parent_key.map(({ pattern }) => ({ pattern })),
    allowQuotedValues: written.allow_quoted_values || [],
  };
}

function performanceOf(written) {
  if (!written) return { schemaStore: false };
  const stated = written.schema_store === undefined ? written.compiled_schema_cache : written.schema_store;
  return { schemaStore: stated === true };
}

function scopesOf(written) {
  return Object.fromEntries(Object.entries(written).map(([scopeName, scope]) => [scopeName, {
    regions: scope.regions.map(parseAt),
    laterItemsOfDeclaringList: scope.later_items_of_declaring_list,
    namedByParentKey: scope.named_by_parent_key,
    builtinNames: scope.builtin_names,
  }]));
}

function declarationOf(written) {
  return {
    path: written.path,
    tokens: parseAt(written.path),
    skipKeys: written.skip_keys,
    excludeCandidates: written.exclude_candidates,
    nameSource: written.name_source,
    keyToken: written.key_token,
    nameSpelling: written.name_spelling,
    qualifiedNameDelimiterMapping: written.qualified_name_delimiter_mapping || {},
    metaArgumentName: written.meta_argument_name,
    declaresEveryName: written.declares_every_name,
    scopeName: written.scope_name,
  };
}

function referenceOf(written) {
  return {
    pattern: written.pattern,
    positions: written.positions,
    textAfterNameAllowed: written.text_after_name_allowed,
    scopeName: written.scope_name,
    scopeGroup: written.scope_group,
    nameGroup: written.name_group,
  };
}

/** A DSL block the standard's reader validated, as the editor's model of it. */
function dslOf(written) {
  return {
    id: written.id,
    fileIncludes: written.file_includes,
    fileExcludes: written.file_excludes,
    schemaSearchPaths: written.schema_search_paths,
    tagKeys: (written.tag_keys || []).map(({ tag, key }) => ({ tag, key })),
    layers: layersOf(written.layers),
    placeholder: placeholderOf(written.placeholder),
    function: functionOf(written.function),
    locals: localsOf(written.locals),
    loops: loopsOf(written.loops),
    keySortOrders: keySortOrdersOf(written.key_sort_orders),
    validator: validatorOf(written.validator),
    performance: performanceOf(written.performance),
    scopes: scopesOf(written.scopes),
    declarations: written.declarations.map(declarationOf),
    references: written.references.map(referenceOf),
  };
}

/**
 * A template language as the editor's model of it: its DSL's model, with the
 * template's own files and schemas, and its definition for the template reader.
 */
function templateDslOf(definition, written, dsl) {
  return {
    ...dsl,
    id: written.id,
    fileIncludes: written.file_includes,
    fileExcludes: written.file_excludes,
    schemaSearchPaths: written.schema_search_paths,
    template: { definition },
  };
}

/**
 * A `yaml-dsl.yml`'s DSLs and template languages, read by the YAML DSL standard's
 * reader: `{ ok, problems, dsls }`, its problems each a diagnostic at the field it
 * is about.
 */
function parseConfig(text, file = CONFIG_FILE_NAME) {
  const read = readDefinitions(file, text);
  if (read.problems) return { ok: false, problems: read.problems, dsls: [] };
  const dsls = read.dsls.map(({ block }) => dslOf(block.toJson()));
  const templateDsls = read.templates.map(({ definition, block }) => {
    const written = block.toJson();
    return templateDslOf(definition, written, dsls.find((dsl) => dsl.id === written.dsl));
  });
  return { ok: true, problems: [], dsls: [...dsls, ...templateDsls] };
}

/**
 * Reads each folder's `yaml-dsl.yml`, and keeps the DSLs it last read cleanly while
 * the file holds problems, so the folder's documents keep their DSLs as it is edited.
 */
function createConfigReader() {
  const lastCleanDslsByDir = new Map();
  return function readConfig(dir, text) {
    const parsed = parseConfig(text, path.join(dir, CONFIG_FILE_NAME));
    if (parsed.ok) {
      lastCleanDslsByDir.set(dir, parsed.dsls);
      return parsed;
    }
    return { ...parsed, dsls: lastCleanDslsByDir.get(dir) || [] };
  };
}

function slashedPath(filePath) {
  return String(filePath).replaceAll('\\', '/').replace(/\/$/, '');
}

function insideDir(filePath, dir) {
  const file = slashedPath(filePath);
  const root = slashedPath(dir);
  if (!root) return false;
  return file === root || file.startsWith(`${root}/`);
}

function configRootRelative(spec) {
  return spec.startsWith(`${CONFIG_ROOT_TOKEN}/`) ? spec.slice(CONFIG_ROOT_TOKEN.length + 1) : null;
}

function configPathOf(spec, configDir) {
  const relative = configRootRelative(spec);
  if (relative === null) return spec;
  return path.join(configDir, relative);
}

function globMatches(globs, filePath, configDir) {
  return globs.some((glob) => {
    const relative = configRootRelative(glob);
    if (relative === null) return matchAny([glob], filePath);
    return Boolean(configDir) && insideDir(filePath, configDir)
      && matchAny([relative], slashedPath(filePath).slice(slashedPath(configDir).length + 1));
  });
}

function ownsFile(dsl, filePath) {
  const definitionFile = path.basename(String(filePath)) === CONFIG_FILE_NAME;
  if (dsl.readsDefinitions || definitionFile) return Boolean(dsl.readsDefinitions) && definitionFile;
  if (dsl.dir && !insideDir(filePath, dsl.dir)) return false;
  const nameMatch = dsl.layers
    ? commonLayerNameMatchOf(dsl.layers.commonLayerFiles, path.basename(String(filePath)))
    : null;
  const namesConcernCommonLayer = Boolean(nameMatch && nameMatch.concern !== null);
  return (globMatches(dsl.fileIncludes, filePath, dsl.dir) || namesConcernCommonLayer)
    && !globMatches(dsl.fileExcludes, filePath, dsl.dir);
}

function deepestConfigDirOf(filePath, dirs) {
  return dirs
    .filter((dir) => insideDir(filePath, dir))
    .reduce((deepest, dir) => (deepest === null || slashedPath(dir).length > slashedPath(deepest).length
      ? dir
      : deepest), null);
}

function claimFile(filePath, dsls) {
  const configDir = deepestConfigDirOf(filePath, dsls.map((dsl) => dsl.dir).filter(Boolean));
  const owners = dsls.filter((dsl) => (!dsl.dir || dsl.dir === configDir) && ownsFile(dsl, filePath));
  const templateOwners = owners.filter((dsl) => dsl.template);
  const hits = templateOwners.length > 0 ? templateOwners : owners;
  if (hits.length === 0) return { status: 'none' };
  if (hits.length > 1) return { status: 'many', ids: hits.map((dsl) => dsl.id) };
  return { status: 'one', dsl: hits[0] };
}

module.exports = {
  OVERLAY_INCLUDES,
  CONFIG_VERSIONS: YAML_DSL_VERSIONS,
  CONFIG_FILE_NAME,
  CONFIG_ROOT_TOKEN,
  DEFINITION_DSL,
  DEFINITION_LANGUAGE,
  definitionVersionOf,
  parseConfig,
  createConfigReader,
  claimFile,
  configPathOf,
  configRootRelative,
  insideDir,
  ownsFile,
};
