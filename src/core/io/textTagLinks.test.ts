import { describe, expect, it } from 'vitest'
import { modbusClientFromTags, modbusServerFromTags } from './externalIo'
import { s7ClientFromTags } from './s7Io'
import { slmpClientFromTags } from './slmpIo'

// A text tag has no direct address. One given an address anyway is left out of a link that carries a bit or a number
// an address, with the reason, and never sent as a number.
describe('a text tag on a link that goes by address', () => {
  const left = (r: { io: { points: readonly { tag: string }[] }; problems: { tag: string; message: string }[] }, kept: string, out: string): void => {
    expect(r.io.points.map((p) => p.tag)).toEqual([kept])
    expect(r.problems).toEqual([{ tag: out, message: expect.stringMatching(/carry text/) }])
  }
  it('Modbus, as the server and as the client', () => {
    const tags = [{ name: '%QW1', type: 'INT' as const }, { name: '%QW3', type: 'STRING' as const }]
    left(modbusServerFromTags({ host: '127.0.0.1', port: 5020 }, tags), '%QW1', '%QW3')
    left(modbusClientFromTags({ host: '127.0.0.1', port: 502 }, tags), '%QW1', '%QW3')
  })
  it('S7, by an area address and by a data block address', () => {
    left(s7ClientFromTags({ host: '10.0.0.7' }, [{ name: '%QW2', type: 'INT' }, { name: '%QW4', type: 'STRING' }]), '%QW2', '%QW4')
    left(s7ClientFromTags({ host: '10.0.0.7' }, [{ name: '%QW2', type: 'INT' }, { name: 'DB1.DBW4', type: 'STRING' }]), '%QW2', 'DB1.DBW4')
  })
  it('SLMP', () => {
    left(slmpClientFromTags({ host: 'cpu' }, [{ name: 'D10', type: 'INT' }, { name: 'D20', type: 'STRING' }]), 'D10', 'D20')
  })
})
