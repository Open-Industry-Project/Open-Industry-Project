import { CALENDAR_TYPE_NAMES, SCALAR_TYPES } from './types'

/** Every reserved word. Shared by the lexer, editor tooling and validation so they stay in step. */
export const KEYWORDS = new Set<string>([
  // Calendar types are omitted so `dt` can remain a time-step variable name in older programs.
  ...SCALAR_TYPES.filter((t) => !(t in CALENDAR_TYPE_NAMES)),
  // Standard function-block names (TON, CTU, ...) are not reserved: a user definition may shadow them.
  'VAR', 'VAR_INPUT', 'VAR_OUTPUT', 'VAR_TEMP', 'VAR_GLOBAL', 'VAR_IN_OUT', 'VAR_EXTERNAL', 'END_VAR', 'CONSTANT',
  // PROGRAM, CONFIGURATION, RESOURCE, TASK, WITH and ON are contextual so variable names like `task` keep working.
  'IF', 'THEN', 'ELSIF', 'ELSE', 'END_IF',
  'CASE', 'OF', 'END_CASE',
  'FOR', 'TO', 'BY', 'DO', 'END_FOR',
  'WHILE', 'END_WHILE',
  'REPEAT', 'UNTIL', 'END_REPEAT',
  'EXIT', 'CONTINUE', 'RETURN',
  'FUNCTION_BLOCK', 'END_FUNCTION_BLOCK',
  'FUNCTION', 'END_FUNCTION',
  'ARRAY',
  'TYPE', 'END_TYPE', 'STRUCT', 'END_STRUCT',
  'AND', 'OR', 'XOR', 'NOT', 'MOD', 'TRUE', 'FALSE',
])
