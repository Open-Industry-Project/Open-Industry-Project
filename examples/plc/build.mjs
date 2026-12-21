// Build the two diagram examples with the same scenes and tests as their ST references.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { declareBuiltIns } from '../../scripts/lib/builtIns.mjs'
import { lockDownForParts } from '../../scripts/lib/cliLockdown.mjs'
import { createServer } from '../../scripts/lib/cliVite.mjs'
import { readProjectForCheck } from '../../scripts/lib/projectFolderFiles.mjs'

const file = name => fileURLToPath(new URL(name, import.meta.url))
const vite = await createServer({ logLevel: 'error' })
try {
  await lockDownForParts(vite)
  await declareBuiltIns(vite)
  const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
  const { projectToOipBytes } = await load('core/project/projectArchive')
  const { FOLDER_OPTIONS } = await load('editor/project/folderOptions')
  const { runProjectTest } = await load('editor/project/projectTestRunner')
  const { default: initContacts } = await load('sim/contactModule')
  const contacts = await initContacts()
  for (const [folder, source, archive] of [
    ['gantry-motion', 'gantry.sfc', 'Gantry-SFC.oip'],
    ['jam-detect', 'jam.fbd', 'Jam-FBD.oip'],
  ]) {
    const loaded = await readProjectForCheck(vite, file('../projects/' + folder), true)
    if (!loaded.ok) throw new Error(loaded.errors.join('\n'))
    const project = {
      ...loaded.project,
      name: loaded.project.name + ' (' + source.split('.')[1].toUpperCase() + ')',
      stProgram: readFileSync(file(source), 'utf8').replaceAll('\r\n', '\n'),
    }
    if (!project.tests?.length) throw new Error('No project tests in ' + folder)
    for (const spec of project.tests) {
      const result = runProjectTest(contacts, project, spec)
      if (!result.ok) throw new Error(result.checks.filter(c => !c.ok).map(c => c.detail).join('\n'))
    }
    writeFileSync(file(archive), await projectToOipBytes(project, FOLDER_OPTIONS))
    console.log(archive, 'passed', project.tests.length, 'project test(s)')
  }
} finally {
  await vite.close()
}
