// The manifest of everything.c. Count must stay the ninth variable: the module holds it by that number.
const line = (name, type, at, more) => ({ name: 'Line.' + name, type, at, ...more })

export const everything = {
  oip: 1,
  tasks: [
    { name: 'Main', intervalNs: 4_000_000, priority: 1, programs: ['Line'] },
    { name: 'Slow', intervalNs: 25_000_000, priority: 2, programs: [] },
    { name: 'Edge', kind: 'event', trigger: 'Line.Flag', priority: 0, programs: [] },
  ],
  variables: [
    line('Eye', 'BOOL', 4096, { dir: 'in' }), line('Run', 'BOOL', 4097, { dir: 'out' }), line('Flag', 'BOOL', 4098),
    line('Bits', 'BYTE', 4099), line('Sint', 'SINT', 4100), line('Usint', 'USINT', 4101),
    line('Integer', 'INT', 4102, { dir: 'in' }), line('Uint', 'UINT', 4104), line('Count', 'DINT', 4108),
    line('Word', 'WORD', 4106), line('Udint', 'UDINT', 4112), line('Dword', 'DWORD', 4116, { dir: 'in' }),
    line('Real', 'REAL', 4120, { dir: 'in' }), line('Out', 'REAL', 4124, { dir: 'out' }), line('Lint', 'LINT', 4128),
    line('Ulint', 'ULINT', 4136), line('Lreal', 'LREAL', 4144), line('Time', 'TIME', 4152),
    line('Milli', 'TIME', 4160, { unit: 'ms', size: 4 }), line('Slow', 'DINT', 4164), line('Date', 'DT', 4168),
    line('Text', 'STRING', 4176, { length: 10 }), line('Zero', 'STRING', 4188, { length: 9, form: 'zero' }),
    line('After', 'STRING', 4198, { length: 9, form: 'after' }), line('Wide', 'WSTRING', 4210, { length: 6 }),
    line('Table', 'INT', 4224, { dims: [{ lo: -1, hi: 1 }, { lo: 4, hi: 5 }] }),
    line('Belts[].Speed', 'INT', 4236, { dims: [{ lo: 1, hi: 3, stride: 4 }] }),
    line('Belts[].On', 'BOOL', 4238, { dims: [{ lo: 1, hi: 3, stride: 4 }] }),
    line('Letter', 'CHAR', 4248), line('Events', 'DINT', 4252),
    line('Math', 'LREAL', 4256, { dims: [{ lo: 0, hi: 15 }] }), line('Wall', 'LINT', 4384),
    line('Noise', 'BYTE', 4392, { dims: [{ lo: 0, hi: 7 }] }), line('Told', 'DINT', 4400),
    line('Last', 'DINT', 4404, { dims: [{ lo: 0, hi: 3 }] }),
    { name: 'In', type: 'BOOL', at: 4099, bit: 0, address: '%IX0.0' },
    { name: 'Lamp', type: 'BOOL', at: 4099, bit: 4, address: '%QX0.0' },
    line('Fixed', 'REAL', 4120, { constant: true }),
  ],
}
