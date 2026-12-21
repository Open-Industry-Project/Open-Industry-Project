// Run after the 90-second palletizer checkpoint. This function executes
// inside the page on both desktop and web, so keep it self-contained.
export async function verifyWorldHandoff({ native, end, hz, checks }) {
  const { controller, sim, getPackage } = window.__oip
  const linked = () => native
    ? sim.physicsInfo?.nativeWorld === true && sim.stepStats.nativeWorld === true
    : Number.isInteger(sim.stepStats.rustSteps)
  async function advance(action, steps = 1) {
    const reply = await controller.stepBy({ steps })
    if (!reply || reply.interrupted || reply.steps !== 1 || !linked())
      throw Error(action + ' failed to advance one Rust step: ' + JSON.stringify(reply))
    return reply
  }

  sim.setTags({ Start: true })
  await advance('External tag')
  sim.recordWatch(['Start'])
  await advance('Watch')
  sim.setFlowBreakpoints({ kinds: ['stalled'], stallSeconds: 60 })
  await advance('Stall breakpoint')

  // Tip a real case away from the factory. Expect a pause on the first
  // observation, with the same event in the step reply and the live log.
  const frame = controller.lastFrame
  const index = frame.kinds.findIndex((kind, i) => kind === 0 && frame.partIds[i])
  if (index < 0) throw Error('No authored case on the palletizer')
  const cargo = frame.ids[index], partId = frame.partIds[index]
  sim.setFlowBreakpoints({ kinds: ['stalled', 'tipped'], stallSeconds: 60 })
  sim.moveBody(partId, [-24, 1.5, 12], [1, 0, 0, 0])
  const paused = await advance('Tip breakpoint', 10)
  const hit = paused.breakpoint
  if (hit?.kind !== 'tipped' || hit.cargo !== cargo || hit.cargoPart !== partId || hit.angle !== 180 ||
      hit.id !== sim.flowFacts.lastHit?.id || Math.round(paused.simTime * hz) !== end + 4)
    throw Error('Rust missed the tipped case: ' + JSON.stringify(paused))
  sim.setFlowBreakpoints({ kinds: [], stallSeconds: 3 })

  // A source hot reload requires the script host. It must replay the
  // pause and inputs exactly before accepting the replacement definition.
  const button = getPackage('oip.push-button')
  sim.reloadPackage({ ...button, behavior: button.behavior + '\n// live reload' })
  const next = await controller.stepBy({ steps: 1 })
  const resumed = await sim.readRun()
  const [tag, move, reload] = resumed.inputs.slice(-3)
  if (sim.physicsInfo?.nativeWorld || sim.stepStats.nativeWorld || sim.stepStats.rustSteps !== undefined ||
      next?.steps !== 1 || next.interrupted || next.breakpoint || resumed.end !== end + 5 || resumed.cutoff ||
      tag?.step !== end || tag.input.type !== 'setTags' || tag.input.tags.Start !== true ||
      move?.step !== end + 3 || move.input.type !== 'moveBody' || move.input.partId !== partId ||
      reload?.step !== end + 4 || reload.input.type !== 'reloadPackage' || reload.input.pkg.id !== button.id ||
      checks.length !== resumed.checks.length || checks.some(({ world, plc, step }, i) => {
        const row = resumed.checks[i]
        return world !== row.world || plc !== row.plc || step !== row.step
      })) throw Error('The script host did not resume the Rust recording')
  return { partId, cargo, step: resumed.end }
}
