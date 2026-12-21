import { describe, expect, it } from 'vitest'
import { compile } from './compile'
import { exportProgram } from './exchange/export'
import { importPlcopenXml } from './exchange/importXml'
import { aliasesOfProgram } from './link/plcLink'

const mutex = `VAR gate : MUTEX; first, nested, owner : UDINT; ok : BOOL; END_VAR
gate.LOCK();
first := gate.LOCK_COUNT;
owner := gate.OWNER;
ok := MUTEX_TRYLOCK(gate);
nested := gate.LOCK_COUNT;
MUTEX_UNLOCK(gate);
gate.UNLOCK();`
const semaphore = `VAR token : SEMA; ok, busy, again : BOOL; END_VAR
ok := token.TRY_ACQUIRE();
busy := token.BUSY;
again := SEMA_TRY_ACQUIRE(token);
SEMA_RELEASE(token);
token.ACQUIRE();
token.RELEASE();`
const tasks = `VAR_GLOBAL gate : MUTEX; releaseNow : BOOL; END_VAR
PROGRAM OwnerTask
VAR locked : BOOL; END_VAR
IF releaseNow THEN
  IF locked THEN gate.UNLOCK(); locked := FALSE; END_IF;
ELSIF NOT locked THEN
  MUTEX_LOCK(gate); locked := TRUE;
END_IF;
END_PROGRAM
PROGRAM OtherTask
VAR_OUTPUT got : BOOL; who : UDINT; END_VAR
got := gate.TRYLOCK();
who := gate.OWNER;
IF got THEN MUTEX_UNLOCK(gate); END_IF;
END_PROGRAM
CONFIGURATION Plant
RESOURCE Cpu ON PLC
TASK First(INTERVAL := T#10ms, PRIORITY := 0);
TASK Second(INTERVAL := T#10ms, PRIORITY := 1);
PROGRAM A WITH First : OwnerTask;
PROGRAM B WITH Second : OtherTask;
END_RESOURCE
END_CONFIGURATION`

function exchanged(src: string) {
  return [src, exportProgram(src, 'iec-text').content, importPlcopenXml(exportProgram(src, 'plcopen-xml').content).source]
}

describe('typed task synchronization', () => {
  it('tracks ownership and recursion on the same mutex through both spellings', () => {
    for (const text of exchanged(mutex)) {
      const p = compile(text)
      p.scan(0.01)
      const names = aliasesOfProgram(p)
      for (const [key, value] of Object.entries({ first: 1, nested: 2, ok: true, owner: 1 })) {
        expect(p.get(names.get(key) ?? key)).toBe(value)
      }
    }
  })
  it('acquires and releases a semaphore through both spellings', () => {
    for (const text of exchanged(semaphore)) {
      const p = compile(text)
      p.scan(0.01)
      const names = aliasesOfProgram(p)
      for (const [key, value] of Object.entries({ ok: true, busy: true, again: false })) {
        expect(p.get(names.get(key) ?? key)).toBe(value)
      }
      expect(p.watch[names.get('token.BUSY') ?? 'token.BUSY']).toBe(false)
    }
  })
  it('prevents another task from acquiring a held lock and permits it after release', () => {
    for (const text of exchanged(tasks)) {
      const p = compile(text)
      p.scan(0.01)
      expect(p.get('B.got')).toBe(false)
      expect(p.get('B.who')).toBe(1)
      expect(p.watch['gate.LOCK_COUNT']).toBe(1)
      p.setInput('releaseNow', true)
      p.scan(0.01)
      expect(p.get('B.got')).toBe(true)
      expect(p.get('B.who')).toBe(2)
      expect(p.watch['gate.OWNER']).toBe(0)
    }
  })
  it('faults on contention or an unlock by a different task before changing the mutex', () => {
    for (const stmt of ['gate.LOCK();', 'MUTEX_UNLOCK(gate);']) {
      const p = compile(tasks.replace('got := gate.TRYLOCK();', stmt))
      expect(() => p.scan(0.01)).toThrow(/task/)
      expect(p.watch['gate.OWNER']).toBe(1)
      expect(p.watch['gate.LOCK_COUNT']).toBe(1)
    }
  })
  it('shares the binary permit with the block pins and keeps separate array elements independent', () => {
    const p = compile(`VAR tokens : ARRAY[-1..0] OF SEMA; a,b,c : BOOL; END_VAR
      tokens[-1](CLAIM := TRUE);
      a := tokens[-1].TRY_ACQUIRE();
      b := SEMA_TRY_ACQUIRE(tokens[0]);
      tokens[-1].RELEASE();
      c := tokens[-1].TRY_ACQUIRE();`)
    p.scan(0.01)
    expect([p.get('a'), p.get('b'), p.get('c')]).toEqual([false, true, true])
    expect(() => p.scan(0.01)).not.toThrow()
  })
  it('reports a blocking acquire on a busy semaphore', () => {
    const p = compile('VAR token : SEMA; END_VAR SEMA_ACQUIRE(token); token.ACQUIRE();')
    expect(() => p.scan(0.01)).toThrow(/busy/)
  })
})

it('resets ownership and permits between runs', () => {
  const src = 'VAR RETAIN gate : MUTEX; token : SEMA; END_VAR gate.LOCK(); token.ACQUIRE();'
  const p = compile(src)
  for (const mode of ['warm', 'cold'] as const) {
    p.scan(0.01)
    expect(p.watch['gate.LOCK_COUNT']).toBe(1)
    expect(p.watch['token.BUSY']).toBe(true)
    p.restart!(mode)
    expect(p.watch['gate.LOCK_COUNT']).toBe(0)
    expect(p.watch['token.BUSY']).toBe(false)
  }
})

it.each(['gate();', 'gate.LOCK(TRUE);', 'SEMA_RELEASE(gate);', 'MUTEX_UNLOCK();', 'token.UNLOCK();',
  'MUTEX_LOCK(token);', 'x := gate.UNLOCK();', 'x := SEMA_ACQUIRE(token);', 'gate.OWNER := 4;'])('rejects invalid operation %s', stmt => {
  expect(() => compile('VAR gate : MUTEX; token : SEMA; x : BOOL; END_VAR ' + stmt)).toThrow()
})
