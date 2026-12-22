import { scriptCapabilities } from '../../core/parts/oipBackend'
import type { PackageManifest } from '../../core/parts/partPackage'
import { laneCounter } from '../program/oipTemplates'
import { JS_PARTS_END } from '../../core/parts/oipSource'

// The CLI and desktop tool read the same examples. Only SDK queries load this module.
const manifests = import.meta.glob<PackageManifest>('../../../examples/oip-script/*/manifest.json', { eager: true, import: 'default' })
const sources = import.meta.glob<string>('../../../examples/oip-script/*/behavior.oips', { eager: true, query: '?raw', import: 'default' })
const sequences = import.meta.glob<unknown[]>('../../../examples/oip-script/*/sequence.json', { eager: true, import: 'default' })
const examples = Object.keys(manifests).sort().map(path => {
  const folder = path.slice(0, -'/manifest.json'.length)
  const key = folder.slice(folder.lastIndexOf('/') + 1)
  const { id: _id, name, ...manifest } = manifests[path]!
  const behavior = sources[folder + '/behavior.oips']
  const sequence = sequences[folder + '/sequence.json']
  if (!behavior || !sequence?.length) throw Error('Incomplete OIP Script example ' + key)
  return { key, name, manifest, behavior, sequence }
})

export async function oipScriptGuide() {
  return {
    ...await scriptCapabilities(),
    files: { manifest: 'manifest.json', behavior: 'behavior.oips' },
    snippets: { laneCounter: 'oip LaneCounter {\n' + laneCounter('16') + '\n}' },
    verification: {
      mcp: 'Pass manifest, behavior and sequence from get_part_sdk({example:"array-io"}) to check_part. Read diagnostics for compile errors and test.failures for checkpoint errors.',
      cli: 'npm run check-part -- examples/oip-script/array-io --test examples/oip-script/array-io/sequence.json --checks-only --json',
      checkpoints: 'Each checkpoint patches params and replaces all driven inputs. Run steps (default 1), then check expect. Use zero-based indices. An omitted input is disconnected.',
      portBudget: 'For a port binding budget error, shorten base tags or reduce array lengths. Each direction allows 32 MiB. For each slot, count the base tag in UTF-8 bytes and add nine bytes. Each array element uses one slot. An output read with previous also counts toward inputs.',
      laneCounter: 'Replace all four widths of 16 in snippets.laneCounter with 10000. Test the last lane using laneCounterSequence with the new behavior.',
      laneCounterSequence: [
        { inputs: { 'Eye[9999]': true }, steps: 2, expect: { 'tags.Count[9999]': 1, 'tags.Count[0]': 0 } },
        { inputs: { 'Eye[9999]': false }, expect: { 'tags.Count[9999]': 1 } },
        { inputs: { 'Eye[9999]': true }, expect: { 'tags.Count[9999]': 2 } },
      ],
    },
    useFor: 'Combine logic with sensors, actuators, conveyor drives and encoders. Keep joints, beams, load cells, lamps and zones in the manifest. See checkweigher for physical weighing in kilograms. See algorithms and spatial for typed functions, fixed arrays, records, loops and 3D math. Use geometry for rig links and draw for procedural visual meshes. See draw.commands and draw.limits, try belt-transfer for profiles and paths, and roller-conveyor for lathes and mesh instances on a pitch grid. Use controllers.kinds and drawings.kinds for named catalog controllers and drawings.',
    useJavaScriptFor: 'Only to edit a part that is already JavaScript. That SDK is frozen and support for it ends on ' + JS_PARTS_END + ', and check_part, save_part_definition and check-part refuse a new JavaScript part. If OIP Script cannot express something a part needs, tell the user what is missing. Placing a JavaScript part selects the script worker. Keep an existing part in its source language unless asked to migrate.',
    rigDiagnostics: ['unknown_beam', 'unknown_loadCell', 'unknown_lamp', 'unknown_joint', 'unknown_gripper', 'unknown_zone', 'unknown_link', 'invalid_rig', 'invalid_drawing'],
    examples: examples.map(({ key, name, manifest }) => ({
      key, name, description: manifest.description, folder: 'examples/oip-script/' + key,
    })),
  }
}

export function oipScriptExample(key: string) {
  const example = examples.find(e => e.key === key)
  if (!example) throw Error('Unknown OIP Script example. Choose ' + examples.map(e => e.key).join(', '))
  const { name, manifest, behavior, sequence } = example
  return { name, manifest, behavior, sequence }
}
