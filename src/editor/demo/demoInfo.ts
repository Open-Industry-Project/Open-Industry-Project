/**
 * The scene-tab name a fork of the demo gets - whichever way the demo was reached (`?scene=demo` or the
 * in-app "Demo" action; both open it as an ephemeral view via EditorStore.enterDemoSession). The fork is
 * the user's first persisting edit, handled by EditorStore.stashDemoSession, which names the slot.
 * The demo itself is never a saved scene: it is rebuilt from {@link createPlcDemoScene} every time it is
 * shown, so it always matches the running build.
 */
export const DEMO_SCENE_NAME = 'Palletizing demo'

/**
 * The opening camera for a `?scene=demo` visit, applied once at controller mount (controller.ts).
 *
 * Every scene otherwise opens at the view's fixed default - (9,7,9) looking at the origin (view.ts) - which
 * suits the empty warehouse but crops this one, whose origin is the infeed tail: most of the line falls outside
 * the shot.
 *
 * This is a 3/4 from the south-west at ~28 deg elevation, aimed past the cell toward the racks, so the flow reads
 * in the order it runs: the trailer flex at the lower left, the line and the arm in the middle, the pallet supply
 * beside it, the rack line at the back. The dock sits just off the left edge; framed in too, the line and the arm
 * shrink to a strip. The camera stands over the walkway, north of the viewing gallery: from behind it (z 12), the
 * deck filled the lower right quarter of the frame.
 *
 * Only an opening view: it frames a scene nobody has framed yet, and the first orbit
 * controls the camera from then on. Where that orbit ends up is remembered per scene and takes precedence
 * over this on every later visit (editor/store/storePrefs viewport state, EditorController.restoreCamera). That
 * also makes opening the demo and reloading it agree, since the peek's camera carries over when
 * the first edit turns it into the user's own scene. "Reset View" puts it back.
 */
export const DEMO_OPENING_VIEW = { px: -9, py: 9, pz: 4.5, tx: 4, ty: 0.6, tz: -5 } as const
