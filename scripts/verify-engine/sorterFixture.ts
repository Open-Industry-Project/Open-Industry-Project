import type { PartDefinition } from '../../src/core/parts/partApi'

export { editController, oip } from '../../src/sim/fixtures/oipSorter.ts'

export function sdk(length: number, offset: number) {
  const i = ['index'] as const
  const part: PartDefinition = {
    params: {
      eyes: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Eye', length },
      block: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Block', length },
      reset: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Reset' },
      lane: { type: 'tag', dir: 'in', stType: 'DINT', default: 'Lane' },
      divert: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Divert', length },
    },
    components: [{
      kind: 'logic', name: 'Sorter',
      state: { latched: { length, initial: false } },
      next: { latched: ['each', ['and',
        ['and', ['and', ['not', ['input', 'reset']], ['not', ['input', 'block', i]]], ['input', 'eyes', i]],
        ['or', ['state', 'latched', i], ['==', ['+', ['input', 'lane'], offset], i]],
      ]] },
      outputs: { divert: ['each', ['state', 'latched', i]] },
    }],
  }
  return 'definePart(' + JSON.stringify(part) + ')'
}
