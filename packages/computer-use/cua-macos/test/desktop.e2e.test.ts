import { execFileSync } from 'node:child_process'
import { createHash, randomUUID, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Action, Call, LaunchSpec, ReadOp, WriteOp } from '@agnes/cua-contract'
import { expect, it } from 'vitest'
import { createProvider, macDevelopmentDial } from '../src/index.js'

const dir = fileURLToPath(new URL(`../dist/native/darwin-${process.arch}/`, import.meta.url))
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const stage = (name: string) => readFileSync(join(dir, 'staged', name))

it.skipIf(process.env.AGH_CUA_MACOS_LIVE !== '1')(
  'runs the signed app against two isolated AppKit windows and verifies background changes',
  async () => {
    const raw = stage('manifest.json')
    const m = JSON.parse(raw.toString())
    expect(m.channel).toBe('debug')
    expect(verify(null, raw, readFileSync(join(dir, 'raw/debug.pub')), stage('manifest.sig'))).toBe(true)
    expect(sha(stage('helper.zip'))).toBe(m.sha256)
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'agh-mac-'))
    try {
      execFileSync('/usr/bin/unzip', ['-q', join(dir, 'staged/helper.zip'), '-d', root])
      const app = join(root, 'AGH Computer Use.app')
      const spec: LaunchSpec = {
        platform: 'darwin',
        arch: process.arch as 'arm64' | 'x64',
        device: 'demo',
        desktop: 'local',
        helperBuild: m.helperBuild,
        manifestDigest: sha(raw),
        protocol: 1,
      }
      const ticket = randomUUID()
      const allowedActions: Action[] = [
        'list_apps',
        'find_apps',
        'get_app',
        'list_windows',
        'capture',
        'set_value',
        'invoke',
        'click',
        'perform_action',
        'get_action_schema',
        'list_actions',
        'wait',
        'select_text',
        'type',
      ]
      const install = {
        app,
        contractSha256: m.contractSha256,
        helperBuild: m.helperBuild,
        manifestDigest: sha(raw),
        executableSha256: sha(readFileSync(join(app, 'Contents/MacOS/AGH Computer Use'))),
        allowedActions,
        grantCurrent: () => true,
        consume: (_: unknown, op: { token: string }) => op.token === ticket,
      }
      const signal = AbortSignal.timeout(25000)
      const provider = createProvider(macDevelopmentDial(install))
      await expect(provider.connect({ ...spec, manifestDigest: '0'.repeat(64) }, signal)).rejects.toThrow(
        'UNVERIFIED_HELPER',
      )
      const conn = await provider.connect(spec, signal)
      try {
        const call: Call = {
          actor: 'tester',
          profile: 'sample',
          generation: 'v1',
          device: 'demo',
          desktop: 'local',
          rootId: 'root',
          session: 's',
          lane: 'main',
          toolUseId: 't',
          cancelEpoch: 0,
          definitionFingerprint: 'test',
          permissionMode: 'app',
        }
        const lease = await conn.open(call, signal)
        const bound = {
          lease,
          grantRevision: 1,
          cancelEpoch: 0,
          scopes: ['ax', 'som', 'vision'],
          targetDigest: 'target',
          argumentDigest: 'args',
        }
        const reader = (lease: typeof bound.lease) => (request: ReadOp) =>
          conn.read({ ...bound, lease, operationId: randomUUID(), request }, signal).catch((e) => {
            throw new Error('conn.read ' + request.action + ' ' + e.message)
          })
        const read = reader(lease)
        async function discover(read: ReturnType<typeof reader>) {
          const apps = await read({ action: 'list_apps' })
          if (!('apps' in apps.data) || apps.data.apps.length !== 1) throw new Error('No isolated app')
          const query = apps.data.apps[0].label
          expect((await read({ action: 'find_apps', query })).data).toEqual(apps.data)
          const selected = await read({
            action: 'get_app',
            app: apps.data.apps[0].app,
            ensureRunning: false,
            interaction: 'background',
          })
          if (!('instance' in selected.data)) throw new Error('No instance')
          const list = await read({ action: 'list_windows', instance: selected.data.instance })
          if (!('windows' in list.data)) throw new Error('No windows')
          return list.data.windows
        }
        const windows = await discover(read)
        expect(windows.map((w) => w.label).sort()).toEqual(['Sample A', 'Sample B'])
        const target = windows.find((w) => w.label === 'Sample A')?.target ?? ''
        const other = windows.find((w) => w.label === 'Sample B')?.target ?? ''
        const caps = await conn.probe(lease, target, signal)
        expect(caps.map((item) => item.action)).toEqual(expect.arrayContaining(allowedActions))
        const capture = async (target: string) => {
          const shot = await read({ action: 'capture', mode: 'ax', target })
          if (!('elements' in shot.data) || !shot.rev) throw new Error('No tree')
          return { ...shot.data, rev: shot.rev }
        }
        const before = await capture(target)
        const protectedTree = await capture(other)
        const text = before.elements.find((e) => e.role === 'AXTextArea')
        expect(text).toBeDefined()
        const run = async (tree: typeof before, request: WriteOp, content?: string) => {
          const basis = {
            kind: 'observation' as const,
            observation: tree.observation,
            rev: tree.rev,
            validUntilTick: Math.ceil(performance.now() + 9000),
          }
          const operationId = randomUUID()
          const plan = await conn.prepare({ ...bound, operationId, request, basis }, signal).catch((e) => {
            throw new Error('conn.prepare ' + request.action + ' ' + e.message)
          })
          const op = {
            planId: plan.planId,
            planRevision: plan.planRevision,
            basis,
            operationId,
            cancelEpoch: 0,
            token: ticket,
            subjectRevision: 'review',
            actionId: randomUUID(),
            effectId: randomUUID(),
            ...(content ? { content } : {}),
          }
          const result = await conn.execute(lease, op, signal).catch((e) => {
            throw new Error('conn.execute ' + request.action + ' ' + e.message)
          })
          expect(result).toMatchObject({
            code: 'OK',
            effect: 'confirmed',
            dispatch: 'sent',
            cleanup: 'clear',
          })
          await expect(
            conn.execute(lease, op, signal).catch((e) => {
              throw new Error('conn.execute ' + request.action + ' ' + e.message)
            }),
          ).rejects.toThrow()
        }
        const write = {
          action: 'set_value',
          target,
          observation: before.observation,
          element: text?.element ?? '',
          textRef: 'draft',
        } as const
        await run(before, write, 'Hello 👩🏽‍🔬\n世界')
        await expect(run(before, write, 'duplicate')).rejects.toThrow('STALE_TARGET')
        const after = await capture(target)
        const editor = after.elements.find((e) => e.role === 'AXTextArea')
        expect(editor?.textRef).toBeTruthy()
        await run(after, {
          action: 'select_text',
          target,
          observation: after.observation,
          element: editor?.element ?? '',
          textRef: editor?.textRef ?? '',
          selection: 'text',
        })
        const cursor = await capture(target)
        const note = cursor.elements.find((e) => e.role === 'AXTextArea')
        if (!note?.textRef) throw new Error('Missing draft')
        const typing = {
          action: 'type',
          target,
          observation: cursor.observation,
          element: note.element,
          interaction: 'background',
          textRef: 'suffix',
        } as const
        await expect(run(cursor, typing, 'replace selection')).rejects.toThrow('DENIED')
        await run(cursor, {
          action: 'select_text',
          target,
          observation: cursor.observation,
          element: note.element,
          textRef: note.textRef,
          selection: 'cursor_after',
        })
        const insert = await capture(target)
        const focused = insert.elements.find((e) => e.role === 'AXTextArea')
        if (!focused) throw new Error('Missing editor')
        const append = { ...typing, observation: insert.observation, element: focused.element }
        await expect(run(insert, append, '\t')).rejects.toThrow('DENIED')
        await run(insert, append, ' 确认✓')
        const fresh = await capture(target)
        const checkbox = fresh.elements.find((e) => e.role === 'AXCheckBox')
        if (!checkbox) throw new Error('Missing checkbox')
        await run(fresh, {
          action: 'invoke',
          target,
          observation: fresh.observation,
          element: checkbox.element,
        })
        const checkBoxRef = (tree: typeof before) => {
          const box = tree.elements.find((e) => e.role === 'AXCheckBox')
          if (!box) throw new Error('Missing checkbox')
          return { target, observation: tree.observation, element: box.element }
        }
        const observed = await capture(target)
        const ref = checkBoxRef(observed)
        const actions = await read({ action: 'list_actions', ...ref })
        if (!('actions' in actions.data)) throw new Error('Missing actions')
        const { actionRef, schemaRevision } = actions.data.actions[0]
        const schema = await read({ action: 'get_action_schema', ...ref, actionRef })
        expect(schema.data).toMatchObject({ name: 'AXPress', schemaRevision, actionRef })
        const press = { action: 'perform_action', ...ref, actionRef, schemaRevision } as const
        await expect(run(observed, { ...press, schemaRevision: randomUUID() })).rejects.toThrow('DENIED')
        await run(observed, press)
        const watcher = await conn.open({ ...call, lane: 'monitor' }, signal)
        const watch = reader(watcher)
        const watching = (await discover(watch)).find((w) => w.label === 'Sample A')?.target ?? ''
        expect(watching).not.toBe(target)
        await expect(watch({ action: 'capture', mode: 'ax', target })).rejects.toThrow('STALE_TARGET')
        const prior = await watch({ action: 'capture', mode: 'ax', target: watching })
        if (!('observation' in prior.data)) throw new Error('Missing watched tree')
        const next = await capture(target)
        await run(next, {
          action: 'click',
          ...checkBoxRef(next),
          button: 'left',
          count: 1,
          interaction: 'background',
        })
        const changed = await watch({
          action: 'wait',
          target: watching,
          after: prior.data.observation,
          condition: 'tree',
          timeoutMs: 1000,
        })
        expect(changed.data).toMatchObject({ matched: true, changed: true, timedOut: false })
        await conn.close(watcher, signal)
        const untouched = protectedTree.elements.find((e) => e.role === 'AXTextArea')
        await expect(
          run(
            protectedTree,
            {
              ...write,
              target: other,
              observation: protectedTree.observation,
              element: untouched?.element ?? '',
            },
            'overwrite',
          ),
        ).rejects.toThrow('DENIED')
        const image = await read({ action: 'capture', mode: 'som', target, maxEdge: 640 })
        expect(image.privateImage?.slice(0, 4)).toEqual(Buffer.from([137, 80, 78, 71]))
        image.privateImage?.fill(0)
        const vision = await read({ action: 'capture', mode: 'vision', target, maxEdge: 640 })
        expect(vision.data).not.toHaveProperty('elements')
        expect(vision.privateImage?.slice(0, 4)).toEqual(Buffer.from([137, 80, 78, 71]))
        vision.privateImage?.fill(0)
        if (!('observation' in vision.data)) throw new Error('Missing observation')
        await expect(
          read({
            action: 'wait',
            target,
            after: vision.data.observation,
            condition: 'tree',
            timeoutMs: 350,
          }),
        ).rejects.toThrow('STALE_TARGET')
        const current = await capture(target)
        const wait = { action: 'wait', target, after: current.observation, condition: 'tree' } as const
        expect((await read({ ...wait, timeoutMs: 200 })).data).toMatchObject({
          changed: false,
          matched: false,
          timedOut: true,
        })
        const pending = expect(read({ ...wait, timeoutMs: 4000 })).rejects.toThrow('CANCELLED')
        await new Promise((resolve) => setTimeout(resolve, 100))
        const stop = await conn.interrupt({ leaseId: lease.id, epoch: 1 }, 'revoke', signal)
        await pending
        expect(stop).toMatchObject({ cleanup: 'clear', inFlight: [] })
        await expect(capture(target)).rejects.toThrow()
        await conn.close(lease, signal)
      } finally {
        await conn.dispose()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  30000,
)
