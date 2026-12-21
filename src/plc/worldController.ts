import { linkOf, registerMemory, type WasmBody } from './scanWasmBase'
import { scanModule } from './scanModule'
import { environment } from './scanWasmModule'
import { blocksOver, MotionChannels } from './motionChannels'

/** Only compiler-generated modules reach this host. Keep their zero-based
 * address spaces separate from the Rust world's allocator and other PLCs. */
class Controller {
  readonly memory: WebAssembly.Memory
  readonly link: ReturnType<typeof linkOf>
  readonly imports: WebAssembly.Imports
  private channels = new MotionChannels()
  private axis: ReturnType<typeof blocksOver>['blk_AXIS_KERNEL']
  private readonly transfer: Uint8Array
  private worldArena?: Uint8Array
  private plainBody?: WasmBody
  private readonly plainSlots = new Map<number, WasmBody>()
  private heldBody?: WasmBody
  private readonly heldSlots = new Map<number, WasmBody>()
  private holding = false
  private forceApply?: () => void
  private capturedMotion?: Uint8Array
  body?: WasmBody
  trap = ''

  constructor(bytes: number, slots: number, used: number) {
    if (!Number.isInteger(used) || used <= 0 || used > bytes) throw Error('Invalid PLC image extent')
    this.memory = new WebAssembly.Memory({ initial: Math.max(1, Math.ceil(bytes / 65536)) })
    registerMemory(this.memory)
    // Only the compiler's image (including temporaries) can change on a
    // release. The rest of the final WebAssembly page stays in the world.
    this.transfer = new Uint8Array(this.memory.buffer, 0, used)
    this.link = linkOf(this.memory)
    const { table } = this.link
    if (slots > table.length) table.grow(slots - table.length)
    this.axis = blocksOver(this.memory.buffer, this.channels).blk_AXIS_KERNEL
    const env = environment(this.memory, this.link)
    env.blk_AXIS_KERNEL = ((b, cmd, p, v, acc, dec, buffered, limits, high, low, limitDec, now) =>
      this.axis(b, cmd, p, v, acc, dec, buffered, limits, high, low, limitDec, now)) satisfies typeof this.axis
    this.imports = { e: env } as WebAssembly.Imports
  }

  shareMotion(source: Controller) {
    this.channels = source.channels
    this.axis = blocksOver(this.memory.buffer, this.channels).blk_AXIS_KERNEL
  }

  motionActive() {
    return this.channels.active ? 1 : 0
  }

  resetMotion() {
    this.channels.clear()
    this.capturedMotion = undefined
  }

  captureMotion(dst: Uint8Array | null) {
    if (!dst) {
      const bytes = this.channels.capture()
      this.capturedMotion = bytes
      return bytes ? bytes.length : -1
    }
    const bytes = this.capturedMotion
    this.capturedMotion = undefined
    if (!bytes) return -1
    dst.set(bytes.subarray(0, dst.length))
    return bytes.length
  }

  restoreMotion(bytes: Uint8Array) {
    try {
      this.channels.restore(bytes.slice())
      return 1
    } catch { return 0 }
  }

  install(slot: number, bytes: Uint8Array, held = false) {
    const { module, axisKernel } = scanModule(bytes)
    const body = new WebAssembly.Instance(module, this.imports).exports.body as WasmBody
    if (held) {
      if (slot === -1) this.heldBody = body
      else this.heldSlots.set(slot, body)
      if (this.holding) {
        if (slot === -1) this.body = body
        else this.link.table.set(slot, body)
      }
    } else {
      if (slot === -1) this.plainBody = body
      else this.plainSlots.set(slot, body)
      if (!this.holding) {
        if (slot === -1) this.body = body
        else this.link.table.set(slot, body)
      }
    }
    return axisKernel ? 1 : 0
  }

  setHolding(on: boolean) {
    if (this.holding === on) return
    this.holding = on
    const slots = on ? this.heldSlots : this.plainSlots
    this.body = on ? this.heldBody : this.plainBody
    for (const [slot, fn] of slots) this.link.table.set(slot, fn)
  }

  forces(slot: number, module: WebAssembly.Module) {
    const f = new WebAssembly.Instance(module, { e: { mem: this.memory } }).exports
    this.forceApply = f.apply as () => void
    for (const [i, name] of ['apply', 'input', 'input64'].entries()) {
      this.link.table.set(slot + i, f[name] as CallableFunction)
    }
  }

  applyForces() {
    this.forceApply?.()
  }

  readMem(offset: number, dst: Uint8Array) {
    dst.set(new Uint8Array(this.memory.buffer, offset >>> 0, dst.length))
  }

  writeMem(offset: number, src: Uint8Array) {
    new Uint8Array(this.memory.buffer, offset >>> 0, src.length).set(src)
  }

  release(buffer: ArrayBufferLike, at: number, base: number, clock: number, task: number) {
    if (at === 0) {
      // Standalone host runs directly on this controller's memory without copying.
      this.link.clock.value = clock
      try {
        this.body!(base, 0, task)
        return 1
      } catch (error) {
        this.trap = error instanceof Error ? error.message : 'PLC task trapped'
        return 0
      }
    }
    // Growth replaces the world buffer. An online edit can also move the arena
    // without growing memory. Keep the view only while both identities match.
    let view = this.worldArena
    if (view?.buffer !== buffer || view.byteOffset !== at) {
      this.worldArena = view = new Uint8Array(buffer, at, this.transfer.length)
    }
    this.transfer.set(view)
    this.link.clock.value = clock
    try {
      this.body!(base, 0, task)
      return 1
    } catch (error) {
      this.trap = error instanceof Error ? error.message : 'PLC task trapped'
      return 0
    } finally {
      // The trap record in the first bytes belongs to Rust's fault handler.
      view.set(this.transfer)
    }
  }
}

export function createControllerHost(memory: () => WebAssembly.Memory) {
  const controllers = new Map<number, Controller>()
  let serial = 0
  // World allocation can grow the memory between imports.
  const view = (at: number, size: number) => new Uint8Array(memory().buffer, at >>> 0, size)
  const imports = {
    create(bytes: number, slots: number, used: number) {
      try {
        controllers.set(++serial, new Controller(bytes, slots, used))
        return serial
      } catch { return 0 }
    },
    install(id: number, slot: number, at: number, size: number) {
      try {
        return controllers.get(id)!.install(slot, view(at, size), false)
      } catch (error) {
        console.warn('[sim] PLC module unavailable', error)
        return -1
      }
    },
    install_held(id: number, slot: number, at: number, size: number) {
      try {
        return controllers.get(id)!.install(slot, view(at, size), true)
      } catch (error) {
        console.warn('[sim] PLC held module unavailable', error)
        return -1
      }
    },
    set_holding(id: number, on: number) {
      controllers.get(id)!.setHolding(on !== 0)
    },
    apply_forces(id: number) {
      controllers.get(id)!.applyForces()
    },
    read_mem(id: number, offset: number, dst: number, size: number) {
      controllers.get(id)!.readMem(offset, view(dst, size))
    },
    write_mem(id: number, offset: number, src: number, size: number) {
      controllers.get(id)!.writeMem(offset, view(src, size))
    },
    release(id: number, at: number, base: number, clock: number, task: number) {
      return controllers.get(id)!.release(memory().buffer, at >>> 0, base, clock, task)
    },
    trap(id: number, at: number, size: number) {
      return new TextEncoder().encodeInto(controllers.get(id)!.trap, view(at, size)).written
    },
    forces(id: number, slot: number, at: number, size: number) {
      try {
        controllers.get(id)!.forces(slot, scanModule(view(at, size)).module)
        return 1
      } catch { return 0 }
    },
    motion(id: number, source: number) {
      controllers.get(id)!.shareMotion(controllers.get(source)!)
    },
    motion_active(id: number) {
      return controllers.get(id)!.motionActive()
    },
    reset_motion(id: number) {
      controllers.get(id)!.resetMotion()
    },
    capture_motion(id: number, dst: number, cap: number) {
      return controllers.get(id)!.captureMotion(dst === 0 ? null : view(dst, cap))
    },
    restore_motion(id: number, src: number, size: number) {
      return controllers.get(id)!.restoreMotion(view(src, size))
    },
    dispose(id: number) { controllers.delete(id) },
  }
  return {
    imports,
    memoryOf(id: number): WebAssembly.Memory | undefined {
      return controllers.get(id)?.memory
    },
  }
}

export function controllerImports(memory: () => WebAssembly.Memory) {
  return createControllerHost(memory).imports
}
