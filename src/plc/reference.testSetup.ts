import { installCompiler } from './rustCompiler'
import { wasmCompiler } from './rustCompilerWasm'

// Run the unit suite on the Rust PLC compiler by default.
installCompiler(wasmCompiler())
