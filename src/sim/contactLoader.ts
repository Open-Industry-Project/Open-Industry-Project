import type { ContactModule } from './worldTypes'

/** One module per worker. An idle request, scene start and interaction
 * can all ask at once. A failed download may be retried on the next Play. */
export class ContactLoader {
  private module?: ContactModule
  private task?: Promise<ContactModule>

  constructor(private readonly init: () => Promise<ContactModule>) {}

  get ready() { return this.module !== undefined }

  get current(): ContactModule {
    if (!this.module) throw new Error('Contact module is not ready')
    return this.module
  }

  load(): Promise<ContactModule> {
    return this.task ??= this.init().then(module => {
      this.module = module
      return module
    }, error => {
      this.task = undefined
      throw error
    })
  }
}
