// Raw positions in micrometres from the reference solver's negative controls.
// The live runs exercise the same inputs and keep the physical tolerances.
import capture from './contactReference.json?raw'

const samples: {
  source: string
  rate: number
  unit: string
  crestX: number[][]
  slopeXY: [number, number][][]
  stepX: number[]
  loadY: number[][]
} = JSON.parse(capture)

if (samples.rate !== 60 || samples.unit !== 'micrometre') throw Error('Unexpected contact trace units')
const metres = (n: number) => n * 1e-6
export const contactReference = {
  crestX: samples.crestX.map(xs => xs.map(metres)),
  slopeXY: samples.slopeXY.map(rows => rows.map(([x, y]) => [metres(x), metres(y)] as const)),
  stepX: samples.stepX.map(metres),
  loadY: samples.loadY.map(ys => ys.map(metres)),
}
