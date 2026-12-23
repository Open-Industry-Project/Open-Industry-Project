import { expect, it } from 'vitest'
import { canonicalJson } from './canonicalJson'

it('is one text for one value, whatever the key order or spacing', () => {
  expect(canonicalJson({ b: 1, a: [{ d: 2, c: 'x' }] })).toBe('{"a":[{"c":"x","d":2}],"b":1}')
  expect(canonicalJson(JSON.parse('{ "a" : [ { "c":"x" , "d":2 } ] ,"b":1 }'))).toBe(canonicalJson({ b: 1, a: [{ d: 2, c: 'x' }] }))
})
