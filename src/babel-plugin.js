'use strict';

const nodePath = require('path');
const fs = require('fs');

const TOP_LEVEL_API = new Set(['runOnJS', 'runOnNewJS']);

const METHOD_API = new Set(['run']);

const SKIP_KEYS = new Set([
  'type',
  'start',
  'end',
  'loc',
  'leadingComments',
  'trailingComments',
  'innerComments',
  'extra',
  'range',
]);

module.exports = function reactNativeThreadPlugin({
  types: t,
  template,
  ...babel
}) {
  // Prefer the parser Babel already has loaded rather than requiring it separately.
  const parser = babel.parser || require('@babel/parser');

  // ── Cross-module import resolution ─────────────────────────────

  const RESOLVE_EXTS = ['.ts', '.tsx', '.js', '.jsx', ''];

  /**
   * Given a relative import source (e.g. './Utility') and the
   * filename of the importing file, try to resolve, read, parse,
   * and extract the source of the named export `exportName`.
   *
   * Returns the raw function source string or null.
   */
  function resolveImportedFnSource(importSource, exportName, state) {
    const currentFile = state.filename || state.file.opts.filename;
    if (!currentFile || !importSource.startsWith('.')) return null;

    const dir = nodePath.dirname(currentFile);
    let resolvedFile = null;

    for (const ext of RESOLVE_EXTS) {
      const candidate = nodePath.resolve(dir, importSource + ext);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        resolvedFile = candidate;
        break;
      }
    }
    if (!resolvedFile) {
      // Try as directory with index file
      for (const ext of RESOLVE_EXTS) {
        const candidate = nodePath.resolve(dir, importSource, 'index' + ext);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          resolvedFile = candidate;
          break;
        }
      }
    }
    if (!resolvedFile) return null;

    let source;
    try {
      source = fs.readFileSync(resolvedFile, 'utf8');
    } catch {
      return null;
    }

    let ast;
    try {
      ast = parser.parse(source, {
        sourceType: 'module',
        plugins: ['typescript', 'jsx'],
      });
    } catch {
      return null;
    }

    // Walk top-level statements to find the exported function
    for (const stmt of ast.program.body) {
      // export function foo() { ... }
      if (t.isExportNamedDeclaration(stmt) && stmt.declaration) {
        if (
          t.isFunctionDeclaration(stmt.declaration) &&
          stmt.declaration.id &&
          stmt.declaration.id.name === exportName
        ) {
          const raw = source.slice(
            stmt.declaration.start,
            stmt.declaration.end
          );
          return transpileForThread(raw, { filename: resolvedFile });
        }
        // export const foo = () => { ... }
        if (t.isVariableDeclaration(stmt.declaration)) {
          for (const decl of stmt.declaration.declarations) {
            if (
              t.isVariableDeclarator(decl) &&
              t.isIdentifier(decl.id) &&
              decl.id.name === exportName &&
              decl.init &&
              (t.isFunctionExpression(decl.init) ||
                t.isArrowFunctionExpression(decl.init))
            ) {
              const raw = source.slice(decl.init.start, decl.init.end);
              return transpileForThread(raw, { filename: resolvedFile });
            }
          }
        }
      }
    }

    return null;
  }

  // ── AST helpers ────────────────────────────────────────────────

  /** Collect all identifiers that appear in reference position inside `node`. */
  function collectReferencedIds(node) {
    const ids = new Set();
    function walk(n, skipId) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        n.forEach((el) => walk(el, false));
        return;
      }
      if (!n.type) return;
      if (t.isIdentifier(n) && !skipId) {
        ids.add(n.name);
        return;
      }
      if (t.isMemberExpression(n)) {
        walk(n.object, false);
        if (n.computed) walk(n.property, false);
        return;
      }
      if (t.isObjectProperty(n)) {
        if (n.computed) walk(n.key, false);
        walk(n.value, false);
        return;
      }
      if (
        t.isFunctionExpression(n) ||
        t.isArrowFunctionExpression(n) ||
        t.isFunctionDeclaration(n)
      ) {
        return;
      }
      for (const key of Object.keys(n)) {
        if (SKIP_KEYS.has(key)) continue;
        walk(n[key], false);
      }
    }
    walk(node, false);
    return ids;
  }

  /** Collect names declared locally inside a function (params + body). */
  function collectLocalNames(fnNode) {
    const names = new Set();
    if (fnNode.params) {
      for (const p of fnNode.params) {
        if (t.isIdentifier(p)) names.add(p.name);
        if (t.isAssignmentPattern(p) && t.isIdentifier(p.left))
          names.add(p.left.name);
        if (t.isRestElement(p) && t.isIdentifier(p.argument))
          names.add(p.argument.name);
      }
    }
    if (fnNode.id && t.isIdentifier(fnNode.id)) names.add(fnNode.id.name);
    function walk(n) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) {
        n.forEach(walk);
        return;
      }
      if (!n.type) return;
      if (t.isVariableDeclarator(n) && t.isIdentifier(n.id))
        names.add(n.id.name);
      if (t.isFunctionDeclaration(n) && n.id) {
        names.add(n.id.name);
        return;
      }
      if (t.isFunctionExpression(n) || t.isArrowFunctionExpression(n)) return;
      for (const key of Object.keys(n)) {
        if (SKIP_KEYS.has(key)) continue;
        walk(n[key]);
      }
    }
    if (fnNode.body) walk(fnNode.body);
    return names;
  }

  /**
   * For each free variable in `fnNode`, try to resolve it to a
   * compile-time value (literal or function) via scope bindings.
   * Handles transitive closures: if a captured function itself has
   * free variables, those are captured too.
   *
   * Returns an array of source strings like `"var b = 3;"` or
   * `"var add = (x) => x + b;"`.
   */
  function getCaptureDecls(fnNode, scope, state) {
    const captures = [];
    const seen = new Set();

    function capture(targetFnNode) {
      const referenced = collectReferencedIds(targetFnNode.body);
      const locals = collectLocalNames(targetFnNode);

      for (const name of referenced) {
        if (locals.has(name) || seen.has(name)) continue;
        seen.add(name);

        const binding = scope.getBinding(name);
        if (!binding) continue;

        const bNode = binding.path.node;

        // const/let/var x = <literal>
        if (
          t.isVariableDeclarator(bNode) &&
          bNode.init &&
          t.isLiteral(bNode.init)
        ) {
          const initSrc = state.file.code.slice(
            bNode.init.start,
            bNode.init.end
          );
          captures.push('var ' + name + ' = ' + initSrc + ';');
          continue;
        }

        // const/let/var x = <arrow / function expression / already transformed>
        if (t.isVariableDeclarator(bNode)) {
          if (
            bNode.init &&
            (t.isFunctionExpression(bNode.init) ||
              t.isArrowFunctionExpression(bNode.init))
          ) {
            // Recursively capture the inner function's free vars first
            capture(bNode.init);
            const initSrc = state.file.code.slice(
              bNode.init.start,
              bNode.init.end
            );
            captures.push(
              'var ' + name + ' = ' + transpileForThread(initSrc, state) + ';'
            );
          } else if (bNode.id && bNode.start != null && bNode.end != null) {
            // Fallback for already-transformed init
            const declaratorSrc = state.file.code.slice(bNode.start, bNode.end);
            const eqIdx = declaratorSrc.indexOf('=');
            if (eqIdx !== -1) {
              const rawInit = declaratorSrc.slice(eqIdx + 1).trim();
              if (/^(async\s+)?(\(|function\b|[a-zA-Z_$])/.test(rawInit)) {
                captures.push(
                  'var ' +
                    name +
                    ' = ' +
                    transpileForThread(rawInit, state) +
                    ';'
                );
              }
            }
          }
          continue;
        }

        // function declaration
        if (t.isFunctionDeclaration(bNode)) {
          capture(bNode);
          const fnSrc = state.file.code.slice(bNode.start, bNode.end);
          captures.push(transpileForThread(fnSrc, state));
          continue;
        }
      }
    }

    capture(fnNode);
    return captures;
  }

  // ── Core transform helpers ─────────────────────────────────────

  // Cache the @babel/core reference and per-file-type plugin arrays so we
  // don't rebuild them on every extracted snippet.
  let _babelCore = null;
  function getBabelCore() {
    if (!_babelCore) _babelCore = require('@babel/core');
    return _babelCore;
  }

  // Plugin lists are the same for every snippet from the same file type,
  // so build them once and reuse.
  const _pluginCache = {}; // key: 'js' | 'ts' | 'js-async' | 'ts-async'
  function getPlugins(isTS, hasAsync) {
    const key = (isTS ? 'ts' : 'js') + (hasAsync ? '-async' : '');
    if (_pluginCache[key]) return _pluginCache[key];
    const plugins = [];
    if (isTS)
      plugins.push([
        '@babel/plugin-transform-typescript',
        { isTSX: true, allExtensions: true },
      ]);
    if (hasAsync) {
      try {
        require.resolve('@babel/plugin-transform-async-to-generator');
        plugins.push('@babel/plugin-transform-async-to-generator');
      } catch {
        /* plugin unavailable — async code sent as-is */
      }
    }
    _pluginCache[key] = plugins;
    return plugins;
  }

  /**
   * Transpile extracted source for the thread engine.
   * - Strips TypeScript annotations when the host file is TS/TSX.
   * - Transforms async/await → generator (Hermes eval doesn't support async).
   *
   * Uses @babel/plugin-transform-typescript and
   * @babel/plugin-transform-async-to-generator — both already listed in the
   * project's dev dependencies via @react-native/babel-preset.
   */
  function transpileForThread(code, state) {
    try {
      const fn =
        state.filename ||
        (state.file && state.file.opts && state.file.opts.filename) ||
        '';
      const isTS = /\.tsx?$/.test(fn);
      const hasAsync = /\basync\b/.test(code);

      if (!isTS && !hasAsync) return code.replace(/;\s*$/, '');

      const plugins = getPlugins(isTS, hasAsync);
      if (plugins.length === 0) return code.replace(/;\s*$/, '');

      const babelCore = getBabelCore();
      const hasAsyncPlugin =
        hasAsync &&
        plugins.some((p) =>
          (Array.isArray(p) ? p[0] : p).includes('async-to-generator')
        );

      // Wrap in a var assignment so Babel can hoist the _asyncToGenerator
      // helper as a sibling statement, then re-extract it into an IIFE.
      const MARKER = 'var __rnthread__ = ';
      const inputCode = hasAsyncPlugin ? MARKER + '(' + code + ')' : code;

      const result = babelCore.transformSync(inputCode, {
        plugins,
        configFile: false,
        babelrc: false,
        filename: isTS ? 'thread.tsx' : 'thread.js',
      });

      let output = ((result && result.code) || inputCode).replace(/;\s*$/, '');

      if (hasAsyncPlugin) {
        const idx = output.lastIndexOf(MARKER);
        if (idx >= 0 && output.includes('_asyncToGenerator')) {
          const helpers = output.substring(0, idx);
          const expr = output
            .substring(idx + MARKER.length)
            .replace(/;\s*$/, '');
          output = '(function(){' + helpers + 'return ' + expr + '})()';
        } else if (idx >= 0) {
          output = output.substring(idx + MARKER.length);
        }
      }

      return output.replace(/;\s*$/, '');
    } catch {
      return code;
    }
  }

  function maybeTransformArg(callPath, state, argNode, index) {
    if (
      !t.isArrowFunctionExpression(argNode) &&
      !t.isFunctionExpression(argNode)
    ) {
      return;
    }

    const originalCode = state.file.code;
    const fnSource = transpileForThread(
      originalCode.slice(argNode.start, argNode.end),
      state
    );
    const iife = `(${fnSource})(__params__, resolveThreadMessage)`;

    callPath.node.arguments[index] = t.stringLiteral(iife);
  }

  /**
   * Resolve a node to its function source **and** any captured free-variable
   * declarations.  Returns the ready-to-eval source string, or null.
   */
  function extractFnSource(node, callPath, state) {
    let fnNode = null;
    let fnSource = null;
    let isImported = false;

    if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) {
      fnNode = node;
      fnSource = state.file.code.slice(node.start, node.end);
    } else if (t.isIdentifier(node)) {
      const binding = callPath.scope.getBinding(node.name);
      if (!binding) return null;
      const bNode = binding.path.node;
      if (t.isFunctionDeclaration(bNode)) {
        fnNode = bNode;
        fnSource = state.file.code.slice(bNode.start, bNode.end);
      } else if (t.isVariableDeclarator(bNode)) {
        if (
          bNode.init &&
          (t.isFunctionExpression(bNode.init) ||
            t.isArrowFunctionExpression(bNode.init))
        ) {
          // Normal case: init hasn't been transformed by another plugin yet
          fnNode = bNode.init;
          fnSource = state.file.code.slice(bNode.init.start, bNode.init.end);
        } else if (bNode.id && bNode.start != null && bNode.end != null) {
          // Fallback: another plugin (e.g. async-to-generator) already replaced
          // bNode.init. Use the original source text by slicing after the `=`.
          // bNode covers "isPrime = async (num) => {...}" (no `const`/`let`).
          const declaratorSrc = state.file.code.slice(bNode.start, bNode.end);
          const eqIdx = declaratorSrc.indexOf('=');
          if (eqIdx !== -1) {
            const rawInit = declaratorSrc.slice(eqIdx + 1).trim();
            if (/^(async\s+)?(\(|function\b|[a-zA-Z_$])/.test(rawInit)) {
              fnSource = rawInit;
              // Parse rawInit to get a proper fnNode for getCaptureDecls
              try {
                const parsed = parser.parse(rawInit, {
                  sourceType: 'module',
                  plugins: ['typescript', 'jsx'],
                });
                const stmt = parsed.program.body[0];
                if (stmt && stmt.type === 'ExpressionStatement') {
                  fnNode = stmt.expression;
                } else {
                  fnNode = bNode.init; // may be transformed, captures skipped
                }
              } catch {
                fnNode = bNode.init;
              }
            }
          }
        }
      } else if (
        t.isImportSpecifier(bNode) ||
        t.isImportDefaultSpecifier(bNode)
      ) {
        // Cross-module import: resolve the source file and extract the function
        const importDecl = binding.path.parentPath.node;
        const importSource = importDecl.source.value;
        const exportName =
          t.isImportSpecifier(bNode) && bNode.imported
            ? t.isIdentifier(bNode.imported)
              ? bNode.imported.name
              : bNode.imported.value
            : 'default';
        const imported = resolveImportedFnSource(
          importSource,
          exportName,
          state
        );
        if (imported) {
          fnSource = imported;
          isImported = true;
        }
      }
    }

    if (!fnSource) return null;

    // For imported functions we already have the full source (no local AST node
    // to walk for captures — the function must be self-contained or only depend
    // on its own module's scope which was already inlined).
    if (isImported) return fnSource;

    if (!fnNode) return null;

    fnSource = transpileForThread(fnSource, state);

    const captures = getCaptureDecls(fnNode, callPath.scope, state);
    if (captures.length > 0) {
      fnSource =
        '(function(){' + captures.join('\n') + '\nreturn ' + fnSource + ';})()';
    }

    return fnSource;
  }

  function tagFnValue(source) {
    return t.objectExpression([
      t.objectProperty(t.identifier('__rnThreadFn'), t.stringLiteral(source)),
    ]);
  }

  function maybeTransformParams(callPath, state, paramsNode) {
    if (!t.isObjectExpression(paramsNode)) return;
    for (const prop of paramsNode.properties) {
      if (!t.isObjectProperty(prop)) continue;
      const fnSrc = extractFnSource(prop.value, callPath, state);
      if (fnSrc) {
        prop.value = tagFnValue(fnSrc);
        prop.shorthand = false;
      } else if (t.isObjectExpression(prop.value)) {
        maybeTransformParams(callPath, state, prop.value);
      } else if (t.isArrayExpression(prop.value)) {
        maybeTransformArrayParams(callPath, state, prop.value);
      }
    }
  }

  function maybeTransformArrayParams(callPath, state, arrNode) {
    for (let i = 0; i < arrNode.elements.length; i++) {
      const el = arrNode.elements[i];
      if (!el) continue;
      const fnSrc = extractFnSource(el, callPath, state);
      if (fnSrc) {
        arrNode.elements[i] = tagFnValue(fnSrc);
      } else if (t.isObjectExpression(el)) {
        maybeTransformParams(callPath, state, el);
      } else if (t.isArrayExpression(el)) {
        maybeTransformArrayParams(callPath, state, el);
      }
    }
  }

  // ── Visitor ────────────────────────────────────────────────────

  return {
    name: 'react-native-thread',
    visitor: {
      // Collect the local names that were actually imported from this library
      // so we never accidentally intercept same-named APIs (e.g. Reanimated's
      // runOnJS / runOnNewJS) or generic .run() methods from other libraries.
      Program: {
        enter(programPath, state) {
          const threadLocalNames = new Set(); // runOnJS, runOnNewJS, createThread …
          const threadHandleNames = new Set(); // const t = createThread(…)

          programPath.traverse({
            ImportDeclaration(importPath) {
              if (
                importPath.node.source.value === '@rn-org/react-native-thread'
              ) {
                for (const specifier of importPath.node.specifiers) {
                  threadLocalNames.add(specifier.local.name);
                }
              }
            },
          });

          // Second pass: track variables initialised by a library call so
          // that `thread.run(fn)` is only transformed for real thread handles.
          if (threadLocalNames.size > 0) {
            programPath.traverse({
              VariableDeclarator(varPath) {
                if (
                  t.isIdentifier(varPath.node.id) &&
                  t.isCallExpression(varPath.node.init) &&
                  t.isIdentifier(varPath.node.init.callee) &&
                  threadLocalNames.has(varPath.node.init.callee.name)
                ) {
                  threadHandleNames.add(varPath.node.id.name);
                }
              },
            });
          }

          state.rnThreadLocalNames = threadLocalNames;
          state.rnThreadHandleNames = threadHandleNames;
        },
      },

      CallExpression(path, state) {
        const { callee, arguments: args } = path.node;
        const localNames = state.rnThreadLocalNames;
        const handleNames = state.rnThreadHandleNames;

        // runOnJS / runOnNewJS — only when imported from THIS library,
        // not Reanimated's same-named exports.
        if (t.isIdentifier(callee) && TOP_LEVEL_API.has(callee.name)) {
          if (!localNames || !localNames.has(callee.name)) return;
          if (args.length >= 1) {
            maybeTransformArg(path, state, args[0], 0);
          }
          if (args.length >= 2) {
            maybeTransformParams(path, state, args[1]);
          }
          return;
        }

        // thread.run() — only on identifiers we can trace to a thread handle.
        if (
          t.isMemberExpression(callee) &&
          !callee.computed &&
          t.isIdentifier(callee.property) &&
          METHOD_API.has(callee.property.name)
        ) {
          // If we have no thread imports at all in this file, skip entirely.
          if (!localNames || localNames.size === 0) return;
          // If the object is an identifier we can check, require it to be a
          // known handle.  If it's a complex expression (memberExpr, call, …)
          // we skip to avoid false positives.
          if (t.isIdentifier(callee.object)) {
            if (!handleNames || !handleNames.has(callee.object.name)) return;
          } else {
            return;
          }
          if (args.length >= 1) {
            maybeTransformArg(path, state, args[0], 0);
          }
          if (args.length >= 2) {
            maybeTransformParams(path, state, args[1]);
          }
        }
      },
    },
  };
};
