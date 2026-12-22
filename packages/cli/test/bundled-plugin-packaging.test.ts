import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { type ActionReviewPort, ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, fakeSeams, openSession, toolTurn } from '@agnes/core/testkit'
import { checkToolDef, type ToolDef } from '@agnes/extension-api'
import {
  BUNDLED_EXAMPLES,
  BUNDLED_PLUGIN_DIGESTS,
  bundledPluginDigest,
  DEFAULT_ENABLED_BUNDLED_PACKAGES,
  hashDirectory,
  OPTIONAL_BUNDLED_PACKAGES,
} from '@agnes/package-manager'
import { validateAgainst } from '@agnes/protocol'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { Ajv } from 'ajv/dist/ajv.js'
import { build } from 'esbuild'
import { afterEach, expect, it, vi } from 'vitest'
import { verifyPresentation } from '../../../tools/presentation-build.mjs'
import { copyBundledExamples, copyBundledPlugins } from '../tools/build-local.js'
import { copyExamplePayload } from '../tools/example-payload.js'
import { compileMacChat } from './fixtures/mac-chat-schema.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
it.each([
  { name: 'skill-helper', exportName: 'skillHelper', tools: 4 },
  { name: 'mcp-helper', exportName: 'mcpHelper', tools: 1 },
  { name: 'plugin-helper', exportName: 'pluginHelper', tools: 4 },
  { name: 'document-reader', exportName: 'documentReader', tools: 1 },
])('ships and relocates $name outside source workspace', async (helper) => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-helper-delivery-'))
  roots.push(root)
  const output = join(root, 'runtime')
  await copyBundledPlugins(output)
  expect(OPTIONAL_BUNDLED_PACKAGES.map((pkg) => pkg.name)).toEqual(['computer-use', 'jev-loop', 'judgment'])
  // The release digest is the same formula boot would otherwise compute over the final payload.
  const payload = { root: output, path: `bundled-plugins/${helper.name}` }
  expect(bundledPluginDigest(payload)).toBe(hashDirectory(join(output, payload.path)))
  expect(Object.keys(JSON.parse(await readFile(join(output, BUNDLED_PLUGIN_DIGESTS), 'utf8')))).toHaveLength(
    DEFAULT_ENABLED_BUNDLED_PACKAGES.length + OPTIONAL_BUNDLED_PACKAGES.length,
  )
  expect((await readdir(join(output, 'bundled-plugins'))).sort()).toEqual(
    [...DEFAULT_ENABLED_BUNDLED_PACKAGES, ...OPTIONAL_BUNDLED_PACKAGES].map((pkg) => pkg.name).sort(),
  )
  expect((await readdir(join(output, 'bundled-plugins', helper.name))).sort()).toEqual(
    [
      'LICENSE',
      'README.md',
      ...(helper.name === 'document-reader' ? ['dist'] : []),
      'index.mjs',
      'package.json',
      'src',
    ].sort(),
  )
  if (helper.name === 'document-reader') {
    const notices = await readdir(
      join(output, 'bundled-plugins', helper.name, 'dist/runtime/THIRD-PARTY-NOTICES'),
    )
    expect(notices).toEqual(
      expect.arrayContaining([
        'saxes.txt',
        'pdfium-third-party.txt',
        'tesseract.txt',
        'leptonica.txt',
        'tessdata-Apache-2.0.txt',
      ]),
    )
  }
  const resolver = fileURLToPath(
    new URL('../../package-manager/src/bundled-plugin-source.ts', import.meta.url),
  )
  await build({
    stdin: {
      contents: `import { bundledPluginSourceRoot, BUNDLED_HELPERS } from ${JSON.stringify(resolver)}; import { readFileSync } from 'node:fs'; import { join } from 'node:path'; import { pathToFileURL } from 'node:url'; const tools = []; (await import(pathToFileURL(join(bundledPluginSourceRoot(BUNDLED_HELPERS.find(h=>h.name===${JSON.stringify(helper.name)}).ref), 'bundled-plugins/'+${JSON.stringify(helper.name)}+'/index.mjs')).href))[${JSON.stringify(helper.exportName)}].apply({effect: factory => factory(), tools:{register: tool => tools.push(tool.name)}}); if (tools.length !== ${helper.tools}) throw new Error('Missing tools'); console.log(JSON.parse(readFileSync(join(bundledPluginSourceRoot(BUNDLED_HELPERS.find(h=>h.name===${JSON.stringify(helper.name)}).ref), 'bundled-plugins/'+${JSON.stringify(helper.name)}+'/package.json'), 'utf8')).name)`,
      resolveDir: root,
    },
    outfile: join(output, 'probe.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    define: { AGNES_PACKAGED_BUILTINS: 'true' },
  })
  const relocated = join(root, 'relocated-runtime')
  await rename(output, relocated)
  expect(
    execFileSync(process.execPath, [join(relocated, 'probe.mjs')], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    }).trim(),
  ).toBe(`@agnes/${helper.name}`)
  if (helper.name === 'plugin-helper') {
    const dir = join(relocated, 'bundled-plugins', 'computer-use')
    await verifyPresentation(dir)
    const { main } = await import(pathToFileURL(join(dir, 'index.mjs')).href)
    const names: string[] = []
    main.apply({
      profileRuntime: { register: ({ id }: { id: string }) => names.push(id) },
      tools: { register: ({ name }: { name: string }) => names.push(name) },
    })
    expect(names).toEqual(['aghdesktop', 'computer_use'])
  }
  // A missing sidecar must not fall back to a same-named folder in the user's cwd.
  const impostor = join(root, 'bundled-plugins', helper.name)
  await mkdir(impostor, { recursive: true })
  await writeFile(join(impostor, 'package.json'), JSON.stringify({ name: 'impostor' }))
  await rename(join(relocated, 'bundled-plugins'), join(relocated, 'payload-backup'))
  expect(() =>
    execFileSync(process.execPath, [join(relocated, 'probe.mjs')], {
      cwd: root,
      windowsHide: true,
      stdio: 'pipe',
    }),
  ).toThrow()
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  expect(pkg.files).toEqual(
    expect.arrayContaining(['dist/local/bundled-plugins', 'dist/sea/bundled-plugins']),
  )
  expect(await readFile(new URL('../sea/build.mjs', import.meta.url), 'utf8')).toContain("'bundled-plugins'")
})

function checkMacSchemas(tool: ToolDef, legacy: ToolDef, pixels: boolean) {
  const launch = { action: 'launch_app', app: 'a', newInstance: true, interaction: 'background' }
  const capture = { action: 'capture', mode: 'ax', target: 't' }
  const valid = [
    [0, 1, 0, 0],
    [65535, 65536, 65536, 65536],
    [4, 2, 1, 0],
  ]
  const base: unknown[] = [0, 1, 0, 0]
  const invalid = [
    [],
    [0, 1, 0],
    [0, 1, 0, 0, 0],
    ...[65535, 65536, 65536, 65536].flatMap((max, i) =>
      [i === 1 ? 0 : -1, max + 1, 1.5, true, '1'].map((value) => base.with(i, value)),
    ),
  ]
  for (const field of ['modelParameters', 'parameters'] as const) {
    const schema = tool[field]
    if (!schema) throw Error('Missing schema')
    const json = JSON.parse(JSON.stringify(schema))
    const old = JSON.parse(JSON.stringify(legacy[field]))
    const current = new Ajv2020({ strict: false }).compile(json)
    const previous = new Ajv({ strict: false }).compile(old)
    const model = field === 'parameters' ? json.anyOf[0] : json
    const branches: { properties: { action: { const: string } } }[] = model.properties.request.anyOf
    expect(new Set(branches.map((branch) => branch.properties.action.const)).size).toBe(29)
    const check = (request: unknown, expected: boolean) => {
      for (const args of [{ request }, request]) {
        const allowed = expected && (args !== request || field === 'parameters')
        const label = `${field} ${JSON.stringify(args)}`
        expect(current(args), label).toBe(allowed)
        expect(previous(args), label).toBe(allowed)
        expect(validateAgainst(schema, args).ok, label).toBe(allowed)
      }
    }
    for (const locate of valid) check({ ...capture, locate }, true)
    for (const locate of invalid) check({ ...capture, locate }, false)
    check({ ...capture, locate: valid[0], extra: true }, false)
    check({ ...capture, mode: 'vision' }, pixels)
    check({ ...capture, mode: 'som', locate: valid[0] }, false)
    check({ action: 'list_windows', instance: 'i', layout: true }, true)
    check({ action: 'close_window', target: 'w', force: true }, false)
    check({ action: 'move_window', target: 'w', x: 1, y: -2 }, true)
    check(launch, true)
    check({ ...launch, newInstance: false }, false)
    check({ ...launch, interaction: 'focus' }, false)
  }
  expect(tool.classify?.({ request: launch })).toMatchObject({
    isReadOnly: false,
    requiresApproval: 'destructive',
    replay: 'never',
  })
}

it.each([false, true])('registers the packaged computer tool (paired Mac: %s)', async (paired) => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-computer-delivery-'))
  roots.push(root)
  await copyBundledPlugins(root, '0.0.0', paired)
  const entry = join(root, 'bundled-plugins', 'computer-use', 'index.mjs')
  const { main, createToolDefinition } = await import(pathToFileURL(entry).href)
  const text: ToolDef = createToolDefinition('text')
  const vision: ToolDef = createToolDefinition('vision')
  const reviewed: unknown[] = []
  const unexpected = vi.fn((): never => {
    throw new Error('No approval or dispatch expected')
  })
  const actionReview: ActionReviewPort = {
    generation: 'g',
    instanceId: 'i',
    integrity: 'digest',
    textModelParameters: () => text.modelParameters ?? text.parameters,
    textModelDescription: () => text.description,
    async prepare(_, args) {
      reviewed.push(args)
      return { kind: 'deny', code: 'DENIED' }
    },
    recheck: unexpected,
    commitCheck: unexpected,
    issuePermit: unexpected,
    invocation: unexpected,
  }
  function register(registry: ToolRegistry, tool: ToolDef) {
    expect(checkToolDef(tool, { prefix: '' })).toEqual({ ok: true })
    registry.add(tool, {
      source: 'test/desktop',
      packageIdentity: '@agnes/computer-use',
      packageVersion: '1',
      trust: 'trusted',
      executionDomain: 'host-native-action',
      actionReview,
    })
  }
  const registry = new ToolRegistry()
  const resources: string[] = []
  await main.apply({
    profileRuntime: { register: ({ id }: { id: string }) => resources.push(id) },
    tools: { register: (tool: ToolDef) => register(registry, tool) },
  })
  expect(resources).toEqual(['aghdesktop'])
  expect(registry.list().map((tool) => tool.name)).toEqual(['computer_use'])
  for (const tool of [text, vision]) register(new ToolRegistry(), tool)
  const read = { request: { action: 'list_apps' } }
  const registered = registry.resolve('computer_use')
  if (!registered) throw new Error('Missing registered tool')
  if (!paired) {
    expect(registered.classify?.(read.request)).toMatchObject({ isReadOnly: true })
    expect(() => registered.classify?.(read)).toThrow('INVALID_REQUEST')
    return
  }
  expect(text.description).not.toMatch(/\b(vision|som|pixels?|frame)\b/i)
  expect(vision.description).toContain('som')
  checkMacSchemas(text, createToolDefinition('text', 'draft-07'), false)
  const legacyVision = createToolDefinition('vision', 'draft-07')
  checkMacSchemas(vision, legacyVision, true)
  checkMacSchemas(registered, legacyVision, true)
  const navigation = {
    action: 'key',
    interaction: 'focus',
    target: 't',
    observation: 'o',
    element: 'e',
    key: 'ArrowUp',
    modifiers: ['meta', 'shift'],
  }
  for (const tool of [text, vision, registered]) {
    expect(tool?.description).toContain('Never send or submit.')
    expect(tool?.description).toContain('shift+Tab')
    expect(tool?.classify?.({ request: { ...navigation, key: 'Tab', modifiers: ['shift'] } })).toMatchObject({
      isReadOnly: false,
      replay: 'never',
    })
    expect(tool?.classify?.({ request: navigation })).toMatchObject({ isReadOnly: false, replay: 'never' })
    for (const patch of [{ key: 'Enter' }, { key: 'v' }, { holdMs: 1 }, { interaction: 'system_input' }])
      expect(() => tool?.classify?.({ request: { ...navigation, ...patch } })).toThrow('INVALID_REQUEST')
  }
  const capture = { request: { action: 'capture', mode: 'vision', target: 't', maxEdge: 1456 } }
  expect(() => text.classify?.(capture)).toThrow('INVALID_REQUEST')
  expect(vision.classify?.(capture)).toMatchObject({ isReadOnly: true })
  expect(registered.classify?.(capture)).toMatchObject({ isReadOnly: true })
  const provider = fakeProvider([toolTurn('computer_use', read)])
  const { session } = await openSession({
    registry,
    provider,
    seams: fakeSeams({ approval: { ask: unexpected } }),
    hostToolDispatch: { dispatch: unexpected },
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'List apps' }] })
  await session.acceptInput()
  expect(await session.runInference()).toEqual({ phase: 'tools' })
  expect(provider.requests[0]?.tools.map((tool) => tool.name)).toEqual(['computer_use'])
  // Only the JSON schema crosses the model boundary, without TypeBox symbols.
  expect(provider.requests[0]?.tools[0]?.parameters).toEqual(structuredClone(text.modelParameters))
  const disclosed = provider.requests[0]?.tools[0]
  if (!disclosed) throw new Error('Missing chat tool')
  expect(disclosed.description).toBe(text.description)
  expect(registered.description).toBe(vision.description)
  compileMacChat(JSON.parse(JSON.stringify(disclosed)))
  const write = { request: { action: 'invoke', target: 't', observation: 'o', element: 'e' } }
  for (const args of [read, write]) {
    await expect(session.invokeTool('computer_use', args, { depth: 1 })).rejects.toMatchObject({
      code: 'TOOL_NOT_FOUND',
    })
  }
  expect(reviewed).toEqual([])
  await session.runToolsPhase()
  expect(reviewed).toEqual([read])
  expect(unexpected).not.toHaveBeenCalled()
})

it('ships the optional Jev loop payload with a bundle generated from loop-jev', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-jev-delivery-'))
  roots.push(root)
  await copyBundledPlugins(root)
  const payload = join(root, 'bundled-plugins', 'jev-loop')
  expect((await readdir(payload)).sort()).toEqual([
    'LICENSE',
    'NOTICE',
    'README.md',
    'index.mjs',
    'package.json',
  ])
  // @agnes/extension-api is host-provided, so the bundle cannot load here; check its text instead.
  const bundle = await readFile(join(payload, 'index.mjs'), 'utf8')
  expect(bundle).toMatch(/^export \{[^}]*\bjevLoopPlugin\b[^}]*\}/m)
  expect(bundle).toContain('from "@agnes/extension-api"')
})

it('ships all official example payloads with runnable community entries and no checkout-only files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-example-delivery-'))
  roots.push(root)
  await copyBundledExamples(root)
  const families = await readdir(join(root, 'bundled-examples'))
  // The catalog is the single source of truth for which example families and payloads ship.
  expect(families.sort()).toEqual([...new Set(BUNDLED_EXAMPLES.map((example) => example.family))].sort())
  expect((await readdir(join(root, 'bundled-examples/fde'))).sort()).toEqual(
    BUNDLED_EXAMPLES.filter((example) => example.family === 'fde')
      .map((example) => example.name)
      .sort(),
  )
  expect(await readdir(join(root, 'bundled-examples/loops'))).toHaveLength(2)
  for (const name of ['tool-panel', 'mcp-skills', 'dag-loop-adapter']) {
    const payload = join(root, 'bundled-examples/community', name)
    expect(await readFile(join(payload, 'dist/index.js'), 'utf8')).toContain('export')
    expect(await readdir(payload)).not.toEqual(expect.arrayContaining(['test', 'node_modules', 'src']))
    expect(await readFile(join(payload, 'LICENSE'), 'utf8')).toContain('Apache')
  }
})

it('packages a declared TypeScript entry and public Markdown without a family privilege or prebuilt dist', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-example-source-'))
  roots.push(root)
  const source = join(root, 'source'),
    output = join(root, 'payload')
  await mkdir(join(source, 'src'), { recursive: true })
  await writeFile(
    join(source, 'package.json'),
    JSON.stringify({
      name: '@fictional/quality',
      version: '1.0.0',
      type: 'module',
      exports: './dist/index.js',
      files: ['dist', 'DEMO.md', 'DOMAIN-NOTES.md'],
    }),
  )
  await writeFile(
    join(source, 'src/index.ts'),
    'const value: string = "fictional"; export const main = { apply() {} }; export { value };',
  )
  for (const name of ['DEMO.md', 'DOMAIN-NOTES.md', 'unpublished.md'])
    await writeFile(join(source, name), name)
  await copyExamplePayload(source, output)
  const loaded = await import(pathToFileURL(join(output, 'dist/index.js')).href)
  expect(loaded.value).toBe('fictional')
  expect(typeof loaded.main.apply).toBe('function')
  expect(await readFile(join(output, 'DEMO.md'), 'utf8')).toBe('DEMO.md')
  expect(await readFile(join(output, 'DOMAIN-NOTES.md'), 'utf8')).toBe('DOMAIN-NOTES.md')
  expect(await readdir(output)).not.toEqual(expect.arrayContaining(['src', 'unpublished.md']))
})

it('ships the optional judgment payload with its callable plugin and release digest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-judgment-delivery-'))
  roots.push(root)
  await copyBundledPlugins(root)
  const payload = join(root, 'bundled-plugins', 'judgment')
  expect((await readdir(payload)).sort()).toEqual([
    'LICENSE',
    'NOTICE',
    'README.md',
    'client-build.json',
    'index.mjs',
    'package.json',
    'src',
  ])
  const manifest = JSON.parse(await readFile(join(payload, 'package.json'), 'utf8'))
  expect(manifest.agnes.plugins[0]).toMatchObject({ export: 'judgmentPlugin', apiRange: '^5.28.0' })
  expect(bundledPluginDigest({ root, path: 'bundled-plugins/judgment' })).toBe(hashDirectory(payload))
  const bundle = await readFile(join(payload, 'index.mjs'), 'utf8')
  expect(bundle).toMatch(/^export \{[^}]*\bjudgmentPlugin\b[^}]*\}/m)
  expect(bundle).toContain('from "@agnes/extension-api"')
  expect(bundle).not.toContain('from "@agnes/core"')
})

it('ships the default Superagent payload with its resource folders, callable plugin and release digest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-superagent-delivery-'))
  roots.push(root)
  await copyBundledPlugins(root)
  // Superagent reads its generated prompts, skills and locale folders next to its entry.
  const superagent = join(root, 'bundled-plugins', 'superagent')
  expect((await readdir(superagent)).sort()).toEqual([
    'LICENSE',
    'NOTICE',
    'README.md',
    'client-build.json',
    'index.mjs',
    'locale',
    'package.json',
    'prompts',
    'skills',
    'src',
  ])
  // The panel ships as built bytes with its descriptor and stylesheet, and the build record matches them.
  expect((await readdir(join(superagent, 'src'))).sort()).toEqual([
    'agnes.client.json',
    'client.js',
    'superagent.css',
  ])
  await verifyPresentation(superagent)
  expect(JSON.parse(await readFile(join(superagent, 'package.json'), 'utf8')).agnes.plugins[0]).toMatchObject(
    {
      export: 'superagentPlugin',
      apiRange: '^5.22.0',
    },
  )
  expect(bundledPluginDigest({ root, path: 'bundled-plugins/superagent' })).toBe(hashDirectory(superagent))
  const superagentBundle = await readFile(join(superagent, 'index.mjs'), 'utf8')
  expect(superagentBundle).toMatch(/^export \{[^}]*\bsuperagentPlugin\b[^}]*\}/m)
  expect(superagentBundle).not.toMatch(/from "@agnes\/(?:core|daemon|host|worker-runtime)/)
})
