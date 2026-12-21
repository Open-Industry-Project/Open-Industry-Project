# Instancing in the Rust viewport

Extending a roller conveyor adds rollers. Duplicating it adds another set
of rollers with their own poses and speeds. Both operations can reuse one
mesh and one draw for the roller surfaces. The number of instances is part
of the scene data, so changing it keeps the same render pipeline.

## What shares a draw

[Scene templates](../src/render/scene/templates.ts) turn rig links, model
primitives and procedural geometry into pieces. The [mesh cache](../src/render/scene/mesh.ts)
checks the vertex and index data before sharing a procedural mesh.
[SceneTable](../src/render/scene/table.ts) groups instances by mesh, compatible
surface flags and texture page. Each batch has a contiguous range of rows.
Each row stores a transform, colour and material fields. Two rollers can
turn independently in the same batch. A surface change that requires
another pass or texture page needs a new slot in the appropriate batch.

The [OIR2 writer](../src/render/scene/packet.ts) includes each mesh once per
packet, even when several batches use it. The [Rust renderer](renderer-parity.md)
owns the buffers. WebGPU and the [native Windows viewport](native-desktop.md)
can compact visible instances for indirect draws. WebGL 2 submits direct
ranges trimmed at both ends. Hidden rows inside a range stay in that draw.

## What happens during a resize

1. The table reuses free slots before extending a batch. Moving, repainting
   and scrolling queue changes against the slot. A slot reused before the
   next flush receives only the new instance's data.
2. If a batch runs out of rows, the table asks Rust to [insert hidden rows](../engine/renderer/src/scene.rs)
   after the old range. For a requested size above one, the table reserves
   an extra quarter, rounded up and capped at 512 extra rows. A new batch
   arrives as a geometry packet.
3. [Renderer::grow](../engine/renderer/src/lib.rs) updates the picking index,
   invalidates tool data and rebuilds the GPU tables, bindings and recorded
   draws that depend on them. The table rebinds body and link motion for the
   new layout and submits the pending row edits.
4. Compaction packs the live slots and sends a replacement packet. A project
   load can request this to release unused meshes and texture pages while
   keeping the device and pipelines.

**Keep the instance handle and resolve `rowOf(slot)` at submission.** Growing
an earlier batch can shift every later row. Compaction can also change a
slot's index within its own batch. A cached row can therefore point to a
different part by the time a pick or highlight uses it.

A resize can also change the shape of a rail. If the last instance releases
its mesh during the edit, the table can reuse the vertex range for a compatible
replacement with the same vertex count and index layout. A mesh still in use
by another part or material variant stays intact.

## Verification

Run `npm test -- src/render/scene/table.test.ts` for slot reuse, growth,
compaction, motion and vertex updates. The [Rust tests](../engine/renderer/src/tests.rs)
check draw order and material preservation across insertions.

Run these [browser checks](e2e-and-budgets.md) from the repository root.

| Command | What it checks |
| --- | --- |
| `node e2e/verify-webgpu-resize-no-recompile.mjs` | An extension that fits in the spare rows keeps the draw IDs and capacities. |
| `node e2e/verify-webgpu-resize-drag-mints.mjs` | A continuous drag adds hardware while bounding the number of replaced draws. |
| `node e2e/verify-webgpu-resize-no-gpu-errors.mjs` | A pointer drag leaves the device free of validation errors. |
| `node e2e/verify-webgpu-duplicate-amortizes.mjs` | Repeated hardware in two duplicates still shares the original batches. |
| `node e2e/verify-draw-budget.mjs` | Main-pass draws stay within budget for the demo, identical copies and varied sizes. |
