import { copyFile, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { buildPresentations } from '../../../tools/presentation-build.mjs'

const directory = fileURLToPath(new URL('../bundled-plugins/computer-use/', import.meta.url))
const source = fileURLToPath(new URL('../../computer-use/', import.meta.url))
export async function buildComputerUsePayload({ buildClient = true, pairedMacOutput } = {}) {
  const license = await readFile(join(source, 'computer-use/node_modules/@sinclair/typebox/license'), 'utf8')

  const result = await build({
    entryPoints: [join(source, 'computer-use/src/index.ts')],
    define: { __AGH_PAIRED_MAC__: pairedMacOutput ? 'true' : 'false' },
    format: 'esm',
    platform: 'browser',
    target: 'es2023',
    bundle: true,
    write: false,
    metafile: true,
    legalComments: 'eof',
    banner: { js: '/*!\n' + license.replaceAll('\r\n', '\n') + '\n*/' },
  })
  for (const path of Object.keys(result.metafile.inputs)) {
    if (
      !path.includes('node_modules/') &&
      !/computer-use\/(?:computer-use\/src\/index\.ts|cua-contract\/src\/index\.ts|cua\/src\/tool\/[^/]+\.ts)$/.test(
        path,
      )
    )
      throw new Error(`Unexpected plugin dependency: ${path}`)
  }
  if (buildClient) await buildPresentations({ names: ['computer-use'] })
  await copyFile(join(source, 'cua-ui/src/agnes.client.json'), join(directory, 'src/agnes.client.json'))
  const entry = join(pairedMacOutput ?? directory, 'index.mjs')
  const temp = entry + '.' + process.pid + '.tmp'
  await writeFile(temp, result.outputFiles[0].contents)
  await rename(temp, entry)
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildComputerUsePayload()
