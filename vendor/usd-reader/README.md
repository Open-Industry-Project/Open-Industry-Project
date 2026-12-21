# USD composition worker

Extracted from the MIT-licensed npm package [@huggingface/usd-web-viewer 0.2.1](https://registry.npmjs.org/@huggingface/usd-web-viewer/-/usd-web-viewer-0.2.1.tgz).
The archive integrity is `sha512-3O518YCdmrjU86PGp78VDIc7yIA4z4AXru65252mRGm9IvURPc78oMtaBBpgkSGCZOHNf6M/Peld1RkVm6jniA==`.

OIP uses the Rust reader independently of the viewer. Installing the full package also
installs the viewer's rendering library. To update, verify the archive and copy
`LICENSE`, `THIRD_PARTY_LICENSES`, `dist/wasm/{usd_wasm.js,usd_wasm_bg.wasm}`
and `dist/esm/{errors,load-core,worker}.js` here, omitting the `dist/` prefix.
Keep the local package metadata in sync for the bundled notices.

Two local changes keep imports offline. In `load-core.js`, limit `requestFor` to the
provided local files. In `worker.js`, pass the root URL directly to `composeStage`
and omit Hub prefetch. The binary and its generated bindings are unchanged.
Check the worker protocol in `src/editor/usdReader.ts` and run `e2e/verify-usd-import.mjs`
against a production build after updating.
