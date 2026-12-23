// Write a robot part's OIP Script from its declaration and parameters.

import type { RobotDeclaration } from '../parts/partPackage'
import type { ParamSchema } from '../parts/partApi'

const PORT: Readonly<Record<string, string>> = { BOOL: 'bool', INT: 'int', DINT: 'dint', REAL: 'real' }
const LINE = 110

function literal(value: unknown, indent: string): string {
  if (typeof value !== 'object' || value === null) return JSON.stringify(value)
  const list = Array.isArray(value)
  const pad = indent + '  '
  const items = list ? value.map((v) => literal(v, pad)) : Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${literal(v, pad)}`)
  if (items.length === 0) return list ? '[]' : '{}'
  const [open, close] = list ? ['[', ']'] : ['{ ', ' }']
  const inline = open + items.join(', ') + close
  if (indent.length + inline.length <= LINE && !inline.includes('\n')) return inline
  return `${open.trim()}\n${pad}${items.join(`,\n${pad}`)}\n${indent}${close.trim()}`
}

function paramText(name: string, spec: Record<string, unknown>): string {
  const { type, default: value, dir, stType, ...meta } = spec
  const head = type === 'tag' ? `${dir === 'in' ? 'input' : 'output'} ${name}: ${PORT[String(stType)]}` : `param ${name}: ${type === 'boolean' ? 'bool' : String(type)}`
  const options = Object.values(meta).some((v) => v !== undefined) ? ' ' + literal(meta, '  ') : ''
  return `  ${head} = ${literal(value, '  ')}${options};`
}

/** The script's own name: the letters and digits of the part's, or Robot when it starts with neither. */
function scriptName(partName: string): string {
  const name = (partName.match(/[A-Za-z0-9]+/g) ?? []).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('')
  return /^[A-Z]/.test(name) ? name : 'Robot' + name
}

/** A script that only declares settings, as passive cargo has. */
export function passiveScript(partName: string, params: ParamSchema): string {
  return [`oip ${scriptName(partName)} {`, ...Object.entries(params).map(([name, spec]) => paramText(name, spec as unknown as Record<string, unknown>)), '  passive;', '}', ''].join('\n')
}

/** `comment` is the lines above the script, each starting with //. */
export function robotScript(partName: string, comment: readonly string[], decl: RobotDeclaration, params: ParamSchema): string {
  const { joints, gripper, lamp, tool, gripJoint, hand } = decl
  return [
    ...comment,
    `oip ${scriptName(partName)} {`,
    ...Object.entries(params).map(([name, spec]) => paramText(name, spec as unknown as Record<string, unknown>)),
    `  controller robot ${literal({ joints, gripper, lamp, tool, gripJoint, hand }, '  ')};`,
    '}',
    '',
  ].join('\n')
}
