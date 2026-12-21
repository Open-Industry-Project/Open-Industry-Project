import { describe, expect, it } from 'vitest'
import { LocalPlcLink } from '../../plc/link/plcLink'
import { compiler, installCompiler } from '../../plc/rustCompiler'
import { sourceWords } from '../../plc/sourceFacts'
import { listTags } from '../../plc/tags'
import { compiledOnce, prepareProgramCompiler } from './compiledProgram'

describe('the open program, compiled once for its readers', () => {
  it('reads the same declarations again once the page lexer has loaded', async () => {
    const restore = installCompiler(undefined)
    const source = 'PROGRAM Station VAR_INPUT Bank : ARRAY[-1..65536] OF DINT; END_VAR END_PROGRAM'
    try {
      expect(listTags(source)).toEqual([])
      expect(sourceWords(source)).toBeNull()
      await prepareProgramCompiler()
      expect(listTags(source)[0]?.name).toBe('Bank')
      expect(sourceWords(source)?.idents.has('BANK')).toBe(true)
    } finally {
      restore()
    }
  })

  it('uses the page compiler for declarations and Play once it has loaded', async () => {
    const restore = installCompiler(undefined)
    try {
      const source = 'VAR_OUTPUT result : INT; END_VAR result := 42;'
      const early = compiledOnce(source)
      expect(compiler()).toBeUndefined()
      await prepareProgramCompiler()
      const wasm = compiler()!
      const calls: string[] = []
      const backend = { ...wasm, compileProgram(text: string) {
        calls.push(text)
        const program = wasm.compileProgram(text)
        expect(program).toBeDefined()
        return program
      } }
      installCompiler(backend)
      await prepareProgramCompiler()
      expect(compiler()).toBe(backend)
      const ready = compiledOnce(source)
      expect(ready.program?.outputs).toEqual(['result'])
      expect(ready.program).not.toBe(early.program)
      expect(compiledOnce(source)).toBe(ready)
      const run = source.replace('42', '43')
      const link = new LocalPlcLink(run)
      link.step({}, 0.01)
      expect(link.tagView.result).toBe(43)
      expect(calls).toEqual([source, run])
    } finally {
      restore()
    }
  })

  it('keeps why a program does not compile, and does not try again for the same text', () => {
    const broken = compiledOnce('n := ;')
    expect(broken.program).toBeNull()
    expect(broken.error).toBeTruthy()
    expect(compiledOnce('n := ;')).toBe(broken)
  })
})
