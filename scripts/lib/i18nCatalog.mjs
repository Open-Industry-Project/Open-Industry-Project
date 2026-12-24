// Extracts every declared i18n message (`MessageId -> English source`) from src/ via the TypeScript AST.
// Handles:
// - `defineMessages('prefix', { key: 'text' | { one, other } })`
// - `defineMessage('id', 'text' | { one, other })`
// - `src/core/keymap.ts` (`KEY_BINDINGS` labels/hints and `KEY_GROUPS`)
// - `src/editor/commands.ts` (`COMMAND_DEFS` labels and menu sections)
// - `src/editor/locales/part-text.json` (the built-in parts' names, settings and hover texts, written by build-parts)
//
// Used by scripts/i18n-extract.mjs to extract the English message catalog.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

function walkSourceFiles(dir) {
  const out = []
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, d.name)
    if (d.isDirectory()) out.push(...walkSourceFiles(p))
    else if ((d.name.endsWith('.ts') || d.name.endsWith('.tsx')) && !d.name.includes('.test.')) out.push(p)
  }
  return out
}

/** Resolve a static string expression (string literal, no-sub template, or string concatenation). */
function readStaticString(node) {
  if (!node) return null
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return readStaticString(node.expression)
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = readStaticString(node.left)
    const right = readStaticString(node.right)
    if (left !== null && right !== null) return left + right
  }
  return null
}

function readPropName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return null
}

function addEntry(entries, id, text, file) {
  const prev = entries.get(id)
  if (prev !== undefined && prev !== text) {
    throw new Error(`i18nCatalog: conflicting source for '${id}' in ${file}: '${prev}' vs '${text}'`)
  }
  entries.set(id, text)
}

function readMessageValue(node, id, entries, file) {
  const str = readStaticString(node)
  if (str !== null) {
    addEntry(entries, id, str, file)
    return true
  }
  if (ts.isObjectLiteralExpression(node)) {
    let one = null
    let other = null
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) continue
      const key = readPropName(prop.name)
      if (key === 'one') one = readStaticString(prop.initializer)
      else if (key === 'other') other = readStaticString(prop.initializer)
    }
    if (one !== null && other !== null) {
      addEntry(entries, `${id}#one`, one, file)
      addEntry(entries, `${id}#other`, other, file)
      return true
    }
  }
  return false
}

function unwrap(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
  ) {
    node = node.expression
  }
  return node
}

function extractKeymap(sf, entries, rel) {
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer)
      if (node.name.text === 'KEY_BINDINGS' && ts.isArrayLiteralExpression(init)) {
        for (const el of init.elements) {
          if (!ts.isObjectLiteralExpression(el)) continue
          let id = null
          let label = null
          let hint = null
          for (const prop of el.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const k = readPropName(prop.name)
            if (k === 'id') id = readStaticString(prop.initializer)
            else if (k === 'label') label = readStaticString(prop.initializer)
            else if (k === 'hint') hint = readStaticString(prop.initializer)
          }
          if (id && label !== null) addEntry(entries, `keymap.${id}.label`, label, rel)
          if (id && hint !== null) addEntry(entries, `keymap.${id}.hint`, hint, rel)
        }
      } else if (node.name.text === 'KEY_GROUPS' && ts.isArrayLiteralExpression(init)) {
        for (const el of init.elements) {
          const g = readStaticString(el)
          if (g !== null) addEntry(entries, `keymap.group.${g}`, g, rel)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

function extractDockLayout(sf, entries, rel, dockCommandTitles) {
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer)
      if (node.name.text === 'DOCK_PANEL_TITLES' && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const k = readPropName(prop.name)
          const v = readStaticString(prop.initializer)
          if (k !== null && v !== null) {
            dockCommandTitles.set(k, v)
            addEntry(entries, `dock.panel.${k}`, v, rel)
          }
        }
      } else if (node.name.text === 'DOCK_COMMAND_TITLES' && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const k = readPropName(prop.name)
          const v = readStaticString(prop.initializer)
          if (k !== null && v !== null) {
            dockCommandTitles.set(k, v)
            if (k === 'events') addEntry(entries, 'dock.events', v, rel)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

function extractSimSpeeds(sf) {
  const speeds = []
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'SIM_SPEEDS' && node.initializer) {
      const init = unwrap(node.initializer)
      if (ts.isArrayLiteralExpression(init)) {
        for (const el of init.elements) {
          if (ts.isNumericLiteral(el)) speeds.push(el.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return speeds
}

function extractReplayCommands(sf, entries, rel) {
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'replayCommands' && node.initializer) {
      const findObjects = (n) => {
        if (ts.isObjectLiteralExpression(n)) {
          let id = null
          let label = null
          for (const prop of n.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const k = readPropName(prop.name)
            if (k === 'id') id = readStaticString(prop.initializer)
            else if (k === 'label') label = readStaticString(prop.initializer)
          }
          if (id && label !== null) addEntry(entries, `command.${id}.label`, label, rel)
        }
        ts.forEachChild(n, findObjects)
      }
      findObjects(node.initializer)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

function extractCommands(sf, entries, rel, dockCommandTitles, simSpeeds) {
  const speedNotes = new Map()
  const panelCommands = []
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer)
      if (node.name.text === 'SPEED_NOTE' && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const k = readPropName(prop.name)
          const v = readStaticString(prop.initializer)
          if (k !== null && v !== null) speedNotes.set(k, v)
        }
      } else if (node.name.text === 'PANEL_COMMANDS' && ts.isArrayLiteralExpression(init)) {
        for (const el of init.elements) {
          if (!ts.isArrayLiteralExpression(el) || el.elements.length < 2) continue
          const id = readStaticString(el.elements[0])
          const panel = readStaticString(el.elements[1])
          if (id && panel) panelCommands.push([id, panel])
        }
      } else if (node.name.text === 'COMMAND_DEFS' && ts.isArrayLiteralExpression(init)) {
        for (const el of init.elements) {
          if (ts.isObjectLiteralExpression(el)) {
            let id = null
            let label = null
            for (const prop of el.properties) {
              if (!ts.isPropertyAssignment(prop)) continue
              const k = readPropName(prop.name)
              if (k === 'id') id = readStaticString(prop.initializer)
              else if (k === 'label') label = readStaticString(prop.initializer)
            }
            if (id && label !== null) addEntry(entries, `command.${id}.label`, label, rel)
          } else if (ts.isCallExpression(el) && ts.isIdentifier(el.expression) && el.expression.text === 'axisView' && el.arguments.length >= 2) {
            const id = readStaticString(el.arguments[0])
            const label = readStaticString(el.arguments[1])
            if (id && label !== null) addEntry(entries, `command.${id}.label`, label, rel)
          }
        }
      } else if (node.name.text === 'GROUP_MESSAGES') {
        // Look for the array literal of menu sections inside Object.fromEntries((['File', ...] as const).map(...))
        const findSections = (n) => {
          if (ts.isArrayLiteralExpression(n)) {
            const strs = n.elements.map(readStaticString)
            if (strs.length >= 3 && strs.every((s) => s !== null)) {
              for (const g of strs) addEntry(entries, `menu.section.${g}`, g, rel)
            }
          }
          ts.forEachChild(n, findSections)
        }
        findSections(init)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  for (const v of simSpeeds) {
    addEntry(entries, `command.sim.speed${v.replace('.', '_')}.label`, `Speed: ${v}×${speedNotes.get(v) ?? ''}`, rel)
  }
  for (const [id, panel] of panelCommands) {
    const title = dockCommandTitles.get(panel)
    if (title !== undefined) addEntry(entries, `command.${id}.label`, title, rel)
  }
}

/**
 * Extract all declared i18n messages under `root/src`, sorted by MessageId.
 * @param {string} root
 * @returns {Map<string, string>}
 */
export function extractCatalog(root) {
  const entries = new Map()
  const srcDir = join(root, 'src')
  const dockCommandTitles = new Map()
  const simSpeedsFile = join(root, 'src/editor/simSpeeds.ts')
  const simSpeeds = extractSimSpeeds(
    ts.createSourceFile('src/editor/simSpeeds.ts', readFileSync(simSpeedsFile, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
  )
  const dockFile = join(root, 'src/editor/dockLayout.ts')
  extractDockLayout(
    ts.createSourceFile('src/editor/dockLayout.ts', readFileSync(dockFile, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
    entries,
    'src/editor/dockLayout.ts',
    dockCommandTitles,
  )

  for (const file of walkSourceFiles(srcDir)) {
    const rel = relative(root, file).replaceAll('\\', '/')
    const text = readFileSync(file, 'utf8')
    if (
      !text.includes('defineMessage') &&
      rel !== 'src/core/keymap.ts' &&
      rel !== 'src/editor/commands.ts' &&
      rel !== 'src/editor/replayCommands.ts'
    ) {
      continue
    }
    const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind)

    if (rel === 'src/core/keymap.ts') extractKeymap(sf, entries, rel)
    if (rel === 'src/editor/commands.ts') extractCommands(sf, entries, rel, dockCommandTitles, simSpeeds)
    if (rel === 'src/editor/replayCommands.ts') extractReplayCommands(sf, entries, rel)

    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const fn = node.expression.text
        if (fn === 'defineMessage' && node.arguments.length >= 2) {
          const id = readStaticString(node.arguments[0])
          if (id !== null) readMessageValue(node.arguments[1], id, entries, rel)
        } else if (fn === 'defineMessages' && node.arguments.length >= 2) {
          const prefix = readStaticString(node.arguments[0])
          const obj = unwrap(node.arguments[1])
          if (prefix !== null && obj && ts.isObjectLiteralExpression(obj)) {
            for (const prop of obj.properties) {
              if (!ts.isPropertyAssignment(prop)) continue
              const key = readPropName(prop.name)
              if (key !== null) readMessageValue(prop.initializer, `${prefix}.${key}`, entries, rel)
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  for (const text of JSON.parse(readFileSync(join(root, 'src/editor/locales/part-text.json'), 'utf8'))) {
    addEntry(entries, `partText.${text}`, text, 'src/editor/locales/part-text.json')
  }
  return new Map([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

// Extra plural forms use the English 'other' template for their placeholders.
export function localeCatalog(catalog, tag) {
  const extra = {
    cs: ['few', 'many'],
    pl: ['few', 'many'],
    ru: ['few', 'many'],
    uk: ['few', 'many'],
    ar: ['zero', 'two', 'few', 'many'],
  }[tag]
  if (!extra) return catalog
  const entries = new Map(catalog)
  for (const [id, text] of catalog) {
    if (!id.endsWith('#other')) continue
    for (const category of extra) entries.set(id.replace(/#other$/, '#' + category), text)
  }
  return entries
}
