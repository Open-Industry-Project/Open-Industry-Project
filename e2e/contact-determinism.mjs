// Compare interleaved independent Rust instances and fresh worlds in a reused Wasm heap.
// Run with --webkit for the same checks under JavaScriptCore.
/* global process, console, window, localStorage */
import { startServer } from './_server.mjs'
import { chromium, webkit } from 'playwright'

const { port: PORT, vite } = await startServer()

async function main() {
  const engine = process.argv.includes('--webkit') ? webkit : chromium
  const browser = await engine.launch({ headless: true })
  const page = await browser.newPage()
  await page.addInitScript(() => { try { localStorage.setItem('oip-web/tutorial-done', '1') } catch { /* ok */ } })
  page.on('pageerror', (e) => console.log('[pageerror]', String(e).split('\n')[0]))
  try {
    await page.goto(`http://localhost:${PORT}/app/`)
    if (!(await page.evaluate(() => window.crossOriginIsolated))) {
      throw new Error('dev server is not sending COOP/COEP - restart it')
    }
    console.log('page isolated; importing modules...')

    const result = await page.evaluate(async () => {
      const { SimWorld } = await import('/src/sim/world.ts')
      const { registerPackage } = await import('/src/core/parts/partRegistry.ts')
      const { SCENE_VERSION } = await import('/src/core/types/index.ts')
      const { default: physics } = await import('/src/sim/contactModule.ts')
      const primary = await physics()
      const secondary = await physics()
      const beltParams = {
        segments: { type: 'numberList', arity: 2, default: [[4, 0]], handle: { kind: 'path', lengthCol: 0, tiltCol: 1 } },
        width: { type: 'number', default: 0.6 },
        height: { type: 'number', default: 0.5 },
        speed: { type: 'number', default: 1.5 },
      }
      registerPackage({
        format: 3, id: 'test.mtbox', name: 'Box',
        params: {
          length: { type: 'number', default: 0.6 }, height: { type: 'number', default: 0.4 },
          width: { type: 'number', default: 0.4 }, mass: { type: 'number', default: 10 },
          color: { type: 'color', default: '#ffffff' },
        },
        behavior: 'definePart({ step(){} })',
        geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.6, width: 0.4, height: 0.4 } },
      })
      registerPackage({
        format: 3, id: 'test.mtbelt', name: 'Belt', params: beltParams,
        behavior: `definePart({
          params: ${JSON.stringify(beltParams)},
          step(ctx) { var s = ctx.params.speed; ctx.setSurfaceVelocity({ x: ctx.forward.x * s, y: 0, z: ctx.forward.z * s }) },
        })`,
        geometry: { kind: 'drawn', bounds: { length: 4, width: 0.6, top: 0.5 }, conveys: true },
      })
      registerPackage({
        format: 3, id: 'test.mtcurve', name: 'Curve',
        params: {
          innerRadius: { type: 'number', default: 0.5 },
          width: { type: 'number', default: 1.524 },
          sweepDeg: { type: 'number', default: 90, handle: { kind: 'arc', innerRadiusParam: 'innerRadius', widthParam: 'width' } },
          speed: { type: 'number', default: 2 },
        },
        behavior: `definePart({
          params: {
            innerRadius: { type: 'number', default: 0.5 }, width: { type: 'number', default: 1.524 },
            sweepDeg: { type: 'number', default: 90 }, speed: { type: 'number', default: 2 },
          },
          geometry(g) { return [{ desc: g.sweep([[-0.05, -0.5], [-0.05, 0.5], [0, 0.5], [0, -0.5]], [[0, 0, 0], [1, 0, 0]]), finish: 'belt' }] },
          step(ctx) {
            var rc = ctx.params.innerRadius + ctx.params.width / 2
            ctx.setArcSurfaceVelocity({ center: { x: ctx.position.x, z: ctx.position.z }, omega: ctx.params.speed / rc })
          },
        })`,
        geometry: { kind: 'drawn', bounds: { length: 2.274, width: 2.274, top: 0.5 }, conveys: true },
      })

      const part = (id, packageId, pos, params) => ({ id, type: 'part', packageId, position: pos, rotationY: 0, params })
      const box = (id, pos) => part(id, 'test.mtbox', pos, { length: 0.6, height: 0.4, width: 0.4, mass: 10, color: '#e0a030' })
      const makeScene = () => {
        const parts = [
          part('belt', 'test.mtbelt', [0, 1, 0], { segments: [[4, 0]], width: 0.6, height: 0.5, speed: 1.5 }),
          part('curve', 'test.mtcurve', [6, 1, 0], { innerRadius: 0.5, width: 1.524, sweepDeg: 90, speed: 2 }),
        ]
        for (let i = 0; i < 4; i++) parts.push(box(`b${i}`, [-1.6 + i * 0.6, 1.35, 0]))
        for (let i = 0; i < 6; i++) parts.push(box(`c${i}`, [6 + 0.9 * Math.cos(i), 1.35, 0.9 * Math.sin(i)]))
        return { version: SCENE_VERSION, parts }
      }

      // ---- lockstep + bitwise compare ----
      const bits = (a) => new Uint32Array(a.buffer, a.byteOffset, a.length)
      const compare = (wa, wb, label) => {
        const fa = wa.frame()
        const fb = wb.frame()
        if (fa.count !== fb.count) return `${label}: count ${fa.count} vs ${fb.count}`
        for (const key of ['positions', 'quats']) {
          const a = bits(fa[key])
          const b = bits(fb[key])
          for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return `${label}: ${key}[${i}] ${fa[key][i]} vs ${fb[key][i]}`
          }
        }
        return null
      }
      const run = (wa, wb, label) => {
        for (let s = 1; s <= 360; s++) {
          wa.step()
          wb.step()
          if (s % 60 === 0) {
            const err = compare(wa, wb, `${label} @step ${s}`)
            if (err) return err
          }
        }
        return null
      }
      const record = (w) => {
        const snaps = []
        for (let s = 1; s <= 360; s++) {
          w.step()
          if (s % 60 === 0) {
            const f = w.frame()
            snaps.push({ count: f.count, positions: bits(f.positions).slice(), quats: bits(f.quats).slice() })
          }
        }
        return snaps
      }
      const compareSnaps = (sa, sb, label) => {
        for (let k = 0; k < sa.length; k++) {
          const a = sa[k]
          const b = sb[k]
          if (a.count !== b.count) return `${label} @checkpoint ${k}: count ${a.count} vs ${b.count}`
          for (const key of ['positions', 'quats']) {
            for (let i = 0; i < a[key].length; i++) {
              if (a[key][i] !== b[key][i]) return `${label} @checkpoint ${k}: ${key} bits[${i}] differ`
            }
          }
        }
        return null
      }

      const out = { isolated: null, repeated: null, moved: 0, count: 0 }
      {
        const first = new SimWorld(primary, makeScene())
        const second = new SimWorld(secondary, makeScene())
        out.isolated = run(first, second, 'separate instances')
        const f = first.frame()
        out.count = f.count
        out.moved = Math.max(...f.positions.filter((_, i) => i % 3 === 0))
        first.dispose()
        second.dispose()
      }
      {
        const wa = new SimWorld(secondary, makeScene())
        const snapsA = record(wa)
        wa.dispose()
        const wb = new SimWorld(secondary, makeScene())
        const snapsB = record(wb)
        wb.dispose()
        out.repeated = compareSnaps(snapsA, snapsB, 'reused instance')
      }
      return out
    })

    console.log(`\ncargo bodies: ${result.count}, max carried x: ${result.moved.toFixed(2)} m (sanity: sim did real work)`)
    console.log(`separate instances (360 steps, checked every 60): ${result.isolated ?? 'BIT-IDENTICAL'}`)
    console.log(`reused instance repeatability:                 ${result.repeated ?? 'BIT-IDENTICAL'}`)
    if (result.isolated || result.repeated || result.count === 0 || result.moved < 0.5) {
      console.log('\nVERDICT: FAIL - divergent physics')
      process.exitCode = 1
    } else {
      console.log('\nVERDICT: PASS - bitwise repeatable across instances')
    }
  } finally {
    await browser.close()
    vite.kill('SIGTERM')
  }
  process.exit(process.exitCode ?? 0)
}
main().catch((e) => { console.error('contact-determinism crashed:', e); process.exit(1) })
