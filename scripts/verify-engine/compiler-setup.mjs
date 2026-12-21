import { installCompiler } from '../../src/plc/rustCompiler.ts'
import { wasmCompiler } from '../../src/plc/rustCompilerWasm.ts'

installCompiler(wasmCompiler())
