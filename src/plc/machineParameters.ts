import type { Controller } from '../core/controller'
import type { TagValue } from './types'

interface ParameterSpec {
  kind: 'boolean' | 'number' | 'text'
  integer?: boolean
  min?: number
  max?: number
  unit?: string
}

/** A setting must fit the input without rounding an integer or wrapping its sign. */
export function plcParameterSpec(type: string): ParameterSpec | undefined {
  switch (type) {
    case 'BOOL': return { kind: 'boolean' }
    case 'STRING': case 'WSTRING': case 'USTRING': case 'CHAR': case 'WCHAR': case 'UCHAR': return { kind: 'text' }
    case 'TIME': return { kind: 'number', unit: 'ms' }
    case 'REAL': return { kind: 'number', min: -3.4028234663852886e38, max: 3.4028234663852886e38 }
    case 'LREAL': return { kind: 'number' }
    case 'SINT': return { kind: 'number', integer: true, min: -128, max: 127 }
    case 'INT': return { kind: 'number', integer: true, min: -32768, max: 32767 }
    case 'DINT': return { kind: 'number', integer: true, min: -2147483648, max: 2147483647 }
    case 'USINT': case 'BYTE': return { kind: 'number', integer: true, min: 0, max: 255 }
    case 'UINT': case 'WORD': return { kind: 'number', integer: true, min: 0, max: 65535 }
    case 'UDINT': case 'DWORD': return { kind: 'number', integer: true, min: 0, max: 4294967295 }
  }
}

export function plcParameterAccepts(type: string, value: unknown): boolean {
  const spec = plcParameterSpec(type)
  if (!spec) return false
  if (spec.kind === 'boolean') return typeof value === 'boolean'
  if (spec.kind === 'text') return typeof value === 'string'
  return typeof value === 'number' && Number.isFinite(value) && (!spec.integer || Number.isInteger(value))
    && (spec.min === undefined || value >= spec.min) && (spec.max === undefined || value <= spec.max)
}

/** Settings use the placement's public name. A device may call the same instance Main. */
export function machineParameterInputs(table: Controller | null | undefined): Record<string, TagValue> {
  const inputs: Record<string, TagValue> = {}
  for (const program of table?.programs ?? []) {
    for (const parameter of program.parameters ?? []) {
      for (const t of parameter.targets) {
        if (t.kind === 'plc') inputs[program.name + '.' + t.variable] = parameter.value
      }
    }
  }
  return inputs
}
