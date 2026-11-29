const { spell } = require('./symbols');
const { pathMatches } = require('./document-path');
const { createLocalValues, localsScopeName } = require('./local-values');
const { loopOfVariableAt, boundValuesOf } = require('./loops');

function targetScopeOf(ref) {
  const { rule } = ref;
  return rule.scopeGroup ? ref.groups[rule.scopeGroup] : rule.scopeName;
}

function referenceScopeOf(symbol) {
  return symbol.delimiterMappedScope === undefined ? symbol.scope : symbol.delimiterMappedScope;
}

function sameTarget(symbol, ref, symbolName = symbol.name, referencedName = ref.groups[ref.rule.nameGroup]) {
  if (symbol.scopeName !== ref.rule.scopeName) return false;
  if (referenceScopeOf(symbol) !== targetScopeOf(ref)) return false;
  if (symbol.namePattern) return symbol.namePattern.test(referencedName);
  return symbol.everyName || symbolName === referencedName;
}

function declaredScopeOf(symbol, dsl) {
  return dsl && dsl.scopes ? dsl.scopes[symbol.scopeName] || null : null;
}

function inRegions(regions, site) {
  const documentPath = site && site.documentPath ? site.documentPath : [];
  return regions.some((tokens) => pathMatches(tokens, documentPath, { includesSubtree: true }));
}

function listPosition(documentPath) {
  for (let index = documentPath.length - 1; index >= 0; index -= 1) {
    if (typeof documentPath[index] === 'number') {
      return { listPath: documentPath.slice(0, index), itemIndex: documentPath[index] };
    }
  }
  return null;
}

function followsInList(symbol, site) {
  if (!site || symbol.file !== site.file || !site.documentPath) return false;
  const position = listPosition(symbol.documentPath || []);
  if (!position) return false;
  const { listPath, itemIndex } = position;
  const inList = listPath.every((step, index) => site.documentPath[index] === step);
  const siteIndex = site.documentPath[listPath.length];
  return inList && typeof siteIndex === 'number' && siteIndex > itemIndex;
}

function isVisible(symbol, site, dsl) {
  const scope = declaredScopeOf(symbol, dsl);
  if (!scope) return false;
  return inRegions(scope.regions, site) || (scope.laterItemsOfDeclaringList && followsInList(symbol, site));
}

function localValuesOf(stack, activeFile) {
  return stack.localValues || createLocalValues(stack, activeFile);
}

function substitutedName(symbol, stack, activeFile) {
  if (!stack.dsl || !stack.dsl.placeholder || !localsScopeName(stack.dsl) || symbol.everyName) return null;
  return localValuesOf(stack, activeFile)
    .substitutedText(symbol.name, (value) => spell(value, symbol.nameSpelling, symbol.qualifiedNameDelimiterMapping));
}

function substitutedReferenceName(ref, stack, activeFile) {
  if (!stack.dsl || !stack.dsl.placeholder || !localsScopeName(stack.dsl)) return null;
  return localValuesOf(stack, activeFile).substitutedText(ref.groups[ref.rule.nameGroup]);
}

function declaresExplicitly(symbol) {
  return !symbol.namePattern;
}

function explicitOverPatterns(matches) {
  const explicit = matches.filter(declaresExplicitly);
  return explicit.length > 0 ? explicit : matches;
}

function pickSymbol(matches, activeFile, commonFile) {
  if (!matches || matches.length === 0) return null;
  return matches.find((symbol) => symbol.file === activeFile)
    || matches.find((symbol) => symbol.file === commonFile)
    || matches[0];
}

function builtinFor(ref, dsl) {
  const scopeName = ref.rule.scopeName;
  const scope = dsl && dsl.scopes ? dsl.scopes[scopeName] : null;
  const name = ref.groups[ref.rule.nameGroup];
  if (!scope || !scope.builtinNames.includes(name)) return null;
  if (!inRegions(scope.regions, { documentPath: ref.documentPath })) return null;
  return { builtin: true, scope: scopeName, name };
}

function readingsOf(ref) {
  if (!ref.alternatives || ref.alternatives.length === 0) return [ref];
  return ref.alternatives.map((alternative) => ({ ...ref, rule: alternative.rule, groups: alternative.groups }));
}

function loopVariableFor(stack, ref) {
  const loopScope = stack.dsl && stack.dsl.loops ? stack.dsl.loops.scopeName : null;
  if (!loopScope || ref.rule.scopeName !== loopScope) return null;
  const name = ref.groups[ref.rule.nameGroup];
  const loops = (stack.loops || []).filter((loop) => loop.file === ref.file);
  const loop = loopOfVariableAt(loops, ref.documentPath || [], name);
  if (!loop) return null;
  return {
    loopVariable: true,
    name,
    loop,
    values: boundValuesOf(loop, name),
    file: loop.file,
    keyRange: loop.variableRanges[loop.variables.indexOf(name)],
  };
}

function resolveReading(stack, ref, activeFile) {
  const loopVariable = loopVariableFor(stack, ref);
  if (loopVariable) return loopVariable;
  const builtin = builtinFor(ref, stack.dsl);
  if (builtin) return builtin;
  const site = { file: ref.file, documentPath: ref.documentPath };
  const visible = stack.symbols.filter((symbol) => isVisible(symbol, site, stack.dsl));
  const matches = visible.filter((symbol) => sameTarget(symbol, ref));
  if (matches.some(declaresExplicitly)) {
    return pickSymbol(explicitOverPatterns(matches), activeFile, stack.common);
  }
  const referencedNames = [ref.groups[ref.rule.nameGroup], substitutedReferenceName(ref, stack, activeFile)]
    .filter((name) => name !== null);
  const substituted = visible.filter((symbol) => {
    const symbolName = substitutedName(symbol, stack, activeFile);
    return referencedNames.some((referencedName) => (
      sameTarget(symbol, ref, symbolName ?? symbol.name, referencedName)
    ));
  });
  return pickSymbol(explicitOverPatterns(substituted), activeFile, stack.common);
}

function resolveInStack(stack, ref, activeFile) {
  for (const reading of readingsOf(ref)) {
    const resolved = resolveReading(stack, reading, activeFile);
    if (resolved) return resolved;
  }
  return null;
}

function resolveTargets(stack, ref, activeFile) {
  if (!stack.foldsHolding) {
    const resolved = resolveInStack(stack, ref, activeFile);
    return resolved ? [resolved] : [];
  }
  const targets = [];
  for (const fold of stack.foldsHolding(ref)) {
    const resolved = resolveInStack(fold.stack, ref, fold.file);
    if (!resolved) return [];
    if (resolved.builtin) return [resolved];
    if (!targets.some((target) => sameDeclaration(target, resolved))) targets.push(resolved);
  }
  return targets;
}

function sameDeclaration(target, resolved) {
  if (target === resolved) return true;
  if (target.file !== resolved.file || !target.keyRange || !resolved.keyRange) return false;
  return target.keyRange.start.line === resolved.keyRange.start.line
    && target.keyRange.start.character === resolved.keyRange.start.character;
}

function resolveSymbol(stack, ref, activeFile) {
  return resolveTargets(stack, ref, activeFile)[0] || null;
}

module.exports = {
  referenceScopeOf,
  targetScopeOf,
  isVisible,
  localValuesOf,
  substitutedName,
  resolveSymbol,
  resolveTargets,
};
