import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Action, Basis, Call, LaunchSpec, ReadOp, ReadResult, WriteOp } from '@agnes/cua-contract'
import { expect, it } from 'vitest'
import { createProvider, macControlStamp, macDevelopmentDial } from '../src/index.js'

const dir = fileURLToPath(new URL(`../dist/native/darwin-${process.arch}/`, import.meta.url))
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const stage = (name: string) => readFileSync(join(dir, 'staged', name))

function verifyImage({ data, privateImage }: ReadResult) {
  try {
    expect(data).toMatchObject({ mime: 'image/png', redacted: true })
    expect(privateImage?.slice(0, 4)).toEqual(Buffer.from([137, 80, 78, 71]))
  } finally {
    privateImage?.fill(0)
  }
}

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
      const supported: Action[] = [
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
        'key',
        'scroll',
      ]
      // Let these reach the sample helper so the client allowlist can't mask a missing refusal.
      const unsupported: Action[] = ['launch_app', 'show_window', 'focus_app', 'mouse_move', 'drag', 'paste']
      const desktopControl = macControlStamp(join(app, 'Contents/MacOS/AGH Computer Use'))
      const install = {
        desktopControl,
        app,
        contractSha256: m.contractSha256,
        helperBuild: m.helperBuild,
        manifestDigest: sha(raw),
        executableSha256: sha(readFileSync(join(app, 'Contents/MacOS/AGH Computer Use'))),
        allowedActions: [...supported, ...unsupported],
        grantCurrent: () => true,
        consume: (_: unknown, op: { token: string }) => op.token === ticket,
      }
      const signal = AbortSignal.timeout(25000)
      const provider = createProvider(macDevelopmentDial(install, { kind: 'sample' }))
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
          cancelEpoch: desktopControl.controlEpoch,
          definitionFingerprint: 'test',
          permissionMode: 'app',
        }
        const lease = await conn.open(call, signal)
        const bound = {
          lease,
          grantRevision: 1,
          cancelEpoch: desktopControl.controlEpoch,
          scopes: ['ax'],
          targetDigest: 'target',
          argumentDigest: 'args',
        }
        const reader =
          (lease: typeof bound.lease) =>
          (request: ReadOp, scopes = bound.scopes) =>
            conn
              .read(
                { ...bound, lease, cancelEpoch: lease.epoch, scopes, operationId: randomUUID(), request },
                signal,
              )
              .catch((e) => {
                throw new Error(`conn.read ${request.action} ${e.message}`)
              })
        const read = reader(lease)
        const prepare = (request: WriteOp, basis: Basis, operationId = randomUUID()) =>
          conn.prepare({ ...bound, operationId, request, basis }, signal).catch((e) => {
            throw new Error(`conn.prepare ${request.action} ${e.message}`)
          })
        async function discover(read: ReturnType<typeof reader>) {
          const apps = await read({ action: 'list_apps' })
          if (!('apps' in apps.data)) throw new Error('No apps')
          expect(apps.data.apps).toHaveLength(1)
          const [sample] = apps.data.apps
          if (!sample) throw new Error('Missing sample')
          expect(sample.running).toBe(true)
          const query = sample.label.toLowerCase()
          expect((await read({ action: 'find_apps', query })).data).toEqual(apps.data)
          expect((await read({ action: 'find_apps', query: randomUUID() })).data).toEqual({ apps: [] })
          const selected = await read({
            action: 'get_app',
            app: sample.app,
            ensureRunning: false,
            interaction: 'background',
          })
          if (!('instance' in selected.data)) throw new Error('No instance')
          expect(selected.data).toMatchObject({ started: false, needsWindow: false })
          const list = await read({ action: 'list_windows', instance: selected.data.instance })
          if (!('windows' in list.data)) throw new Error('No windows')
          return { ...list.data, app: sample.app, instance: selected.data.instance }
        }
        const { windows, app: sampleApp, instance, snapshot } = await discover(read)
        expect(windows.map((w) => w.label).sort()).toEqual(['Sample A', 'Sample B'])
        const target = windows.find((w) => w.label === 'Sample A')?.target ?? ''
        const other = windows.find((w) => w.label === 'Sample B')?.target ?? ''
        expect(target).not.toBe(other)
        for (const w of windows)
          expect(w).toMatchObject({ visibility: 'available', onCurrentSpace: 'unknown' })
        const refreshed = await read({ action: 'list_windows', instance })
        expect(refreshed.data).toMatchObject({
          windows: expect.arrayContaining(
            windows.map(({ label, target }) => expect.objectContaining({ label, target })),
          ),
        })
        await expect(
          read({ action: 'wait', condition: 'windows', instance, after: snapshot, timeoutMs: 200 }),
        ).rejects.toThrow('DENIED')
        const caps = await conn.probe(lease, target, signal)
        expect(new Set(caps.map((item) => item.action))).toEqual(new Set(supported))
        expect(
          caps
            .filter((c) => c.action === 'capture')
            .map((c) => c.variant)
            .sort(),
        ).toEqual(['ax', 'som', 'vision'])
        expect(caps.filter((c) => c.action === 'wait').map((c) => c.variant)).toEqual(['tree'])
        const installation = { kind: 'installation', identity: sampleApp, catalogRevision: 1 } as const
        const background = { app: sampleApp, interaction: 'background' } as const
        await expect(
          prepare({ action: 'launch_app', ...background, newInstance: true }, installation),
        ).rejects.toThrow('DENIED')
        await expect(
          prepare({ action: 'get_app', ...background, ensureRunning: true }, installation),
        ).rejects.toThrow('DENIED')
        await expect(read({ action: 'capture', mode: 'vision', target, maxEdge: 320 })).rejects.toThrow(
          'DENIED',
        )
        const limited = await read({ action: 'capture', mode: 'ax', target, limit: 1 })
        expect(limited.data).toMatchObject({
          integrity: 'partial',
          truncated: true,
          limits: ['elements'],
          elements: [{ role: 'AXWindow' }],
        })
        const capture = async (target: string) => {
          const shot = await read({ action: 'capture', mode: 'ax', target })
          if (!('elements' in shot.data) || !shot.rev) throw new Error('No tree')
          expect(shot.rev).toMatchObject({
            bindingId: target,
            grantRevision: bound.grantRevision,
            controlEpoch: lease.epoch,
            fenceEpoch: lease.epoch,
          })
          expect(shot.privateImage).toBeUndefined()
          return { ...shot.data, rev: shot.rev }
        }
        const before = await capture(target)
        expect(before).toMatchObject({
          integrity: 'complete',
          truncated: false,
          limits: [],
          hasUnreadableElements: false,
        })
        const windowBasis = { kind: 'window', rev: { ...before.rev, observationSeq: 0 } } as const
        await expect(prepare({ action: 'show_window', target }, windowBasis)).rejects.toThrow('DENIED')
        await expect(prepare({ action: 'focus_app', target }, windowBasis)).rejects.toThrow('DENIED')
        const protectedTree = await capture(other)
        const text = before.elements.find((e) => e.role === 'AXTextArea')
        if (!text) throw new Error('Missing blank editor')
        expect(text.textRef).toBeUndefined()
        const basisFor = (tree: typeof before) => ({
          kind: 'observation' as const,
          observation: tree.observation,
          rev: tree.rev,
          validUntilTick: Math.ceil(performance.now() + 9000),
        })
        const planWrite = async (tree: typeof before, request: WriteOp, content?: string) => {
          const basis = basisFor(tree)
          const operationId = randomUUID()
          const plan = await prepare(request, basis, operationId)
          expect(plan).toMatchObject({ way: 'background', effects: [request.action] })
          return {
            planId: plan.planId,
            planRevision: plan.planRevision,
            basis,
            operationId,
            cancelEpoch: desktopControl.controlEpoch,
            token: ticket,
            subjectRevision: 'review',
            actionId: randomUUID(),
            effectId: randomUUID(),
            ...(content ? { content } : {}),
          }
        }
        const run = async (tree: typeof before, request: WriteOp, content?: string) => {
          const op = await planWrite(tree, request, content)
          const result = await conn.execute(lease, op, signal).catch((e) => {
            throw new Error(`conn.execute ${request.action} ${e.message}`)
          })
          expect(result).toMatchObject({
            code: 'OK',
            effect: 'confirmed',
            dispatch: 'sent',
            cleanup: 'clear',
            next: 'continue',
          })
          await expect(conn.execute(lease, op, signal)).rejects.toThrow('INVALID_REQUEST')
        }
        const write = {
          action: 'set_value',
          target,
          observation: before.observation,
          element: text.element,
          textRef: 'draft',
        } as const
        await run(before, write, 'Hello 👩🏽‍🔬\n世界')
        await expect(run(before, write, 'duplicate')).rejects.toThrow('STALE_TARGET')
        const after = await capture(target)
        const editor = after.elements.find((e) => e.role === 'AXTextArea')
        if (!editor?.textRef) throw new Error('Missing text reference')
        const selection = {
          action: 'select_text',
          target,
          observation: after.observation,
          element: editor.element,
          selection: 'cursor_before',
        } as const
        await expect(prepare({ ...selection, textRef: randomUUID() }, basisFor(after))).rejects.toThrow(
          'DENIED',
        )
        await run(after, { ...selection, textRef: editor.textRef })
        const start = await capture(target)
        const first = start.elements.find((e) => e.role === 'AXTextArea')
        if (!first?.textRef) throw new Error('Missing text after moving cursor')
        await run(start, {
          action: 'select_text',
          target,
          observation: start.observation,
          element: first.element,
          textRef: first.textRef,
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
        const checkBoxRef = (tree: typeof before) => {
          const box = tree.elements.find((e) => e.role === 'AXCheckBox')
          if (!box) throw new Error('Missing checkbox')
          return { target, observation: tree.observation, element: box.element }
        }
        const fresh = await capture(target)
        const oldRef = checkBoxRef(fresh)
        const retired = await planWrite(fresh, { action: 'invoke', ...oldRef })
        // A masked history frame must preserve the reviewed AX observation.
        const history = await read({ action: 'capture', mode: 'vision', target, maxEdge: 320 }, [
          'vision',
          'readPixels',
          'historyScreenshots',
        ])
        verifyImage(history)
        expect((await read({ action: 'list_actions', ...oldRef })).data).toMatchObject({
          actions: [{ name: 'AXPress' }],
        })
        const renewed = await capture(target)
        expect(renewed.rev.observationSeq).toBeGreaterThan(fresh.rev.observationSeq)
        await expect(conn.execute(lease, retired, signal)).rejects.toThrow('STALE_TARGET')
        await expect(read({ action: 'list_actions', ...oldRef })).rejects.toThrow('STALE_TARGET')
        await run(renewed, { action: 'invoke', ...checkBoxRef(renewed) })
        const observed = await capture(target)
        const ref = checkBoxRef(observed)
        const input = { ...ref, interaction: 'background' } as const
        const plane = {
          target,
          observation: ref.observation,
          space: 'relative',
          interaction: 'background',
        } as const
        // Prepare only. The checkbox is not a scroll area and Cmd+A is never a creation shortcut.
        const refusals: [WriteOp, 'DENIED' | 'STALE_TARGET'][] = [
          [{ action: 'mouse_move', ...input }, 'STALE_TARGET'],
          [
            { action: 'drag', ...plane, from: [100, 100], to: [200, 200], button: 'left', durationMs: 200 },
            'STALE_TARGET',
          ],
          [{ action: 'paste', ...input, format: 'text', textRef: 'draft' }, 'STALE_TARGET'],
          [{ action: 'scroll', ...plane, point: [500, 500], deltaLinesX: 0, deltaLinesY: 1 }, 'STALE_TARGET'],
          [{ action: 'key', ...input, key: 'a', modifiers: ['meta'] }, 'DENIED'],
          [{ action: 'click', ...input, button: 'right', count: 1 }, 'DENIED'],
          [{ action: 'click', ...input, button: 'left', count: 2 }, 'DENIED'],
          [{ action: 'set_value', ...ref, value: 0.5 }, 'DENIED'],
        ]
        for (const [request, code] of refusals) {
          await expect(prepare(request, basisFor(observed)), request.action).rejects.toThrow(code)
        }
        const actions = await read({ action: 'list_actions', ...ref })
        if (!('actions' in actions.data)) throw new Error('Missing actions')
        const [pressAction] = actions.data.actions
        if (!pressAction) throw new Error('Missing AXPress')
        const { actionRef, schemaRevision } = pressAction
        await expect(read({ action: 'get_action_schema', ...ref, actionRef: randomUUID() })).rejects.toThrow(
          'DENIED',
        )
        const schema = await read({ action: 'get_action_schema', ...ref, actionRef })
        expect(schema.data).toMatchObject({
          name: 'AXPress',
          schemaRevision,
          actionRef,
          schema: { type: 'object', additionalProperties: false },
        })
        const press = { action: 'perform_action', ...ref, actionRef, schemaRevision } as const
        await expect(run(observed, { ...press, schemaRevision: randomUUID() })).rejects.toThrow('DENIED')
        await run(observed, press)
        // A second lane cannot even discover an editable window or its draft.
        await expect(conn.open({ ...call, lane: 'monitor' }, signal)).rejects.toThrow('RESOURCE_BUSY')
        await expect(conn.open({ ...call, session: 'other' }, signal)).rejects.toThrow('RESOURCE_BUSY')
        const next = await capture(target)
        await run(next, {
          action: 'click',
          ...checkBoxRef(next),
          button: 'left',
          count: 1,
          interaction: 'background',
        })
        const untouched = protectedTree.elements.find((e) => e.role === 'AXTextArea')
        expect(untouched?.textRef).toBeTruthy()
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
        // Only the debug child owns this single-use, in-memory receiver.
        const shot = await read({ action: 'capture', mode: 'ax', target: other })
        if (!shot.privateSubmission || !shot.rev || !('elements' in shot.data))
          throw Error('Missing submission')
        const element = shot.privateSubmission.submit
        const observation = shot.data.observation
        const basis = basisFor({ ...shot.data, rev: shot.rev })
        const operationId = randomUUID()
        const plan = await prepare(
          { action: 'invoke', target: other, element, observation },
          basis,
          operationId,
        )
        expect(plan.effects).toEqual(['invoke', 'outward'])
        const actionId = randomUUID()
        const effectId = randomUUID()
        const op = {
          basis,
          operationId,
          actionId,
          effectId,
          planId: plan.planId,
          planRevision: plan.planRevision,
          token: ticket,
          subjectRevision: 'review',
          cancelEpoch: desktopControl.controlEpoch,
        }
        expect(await conn.execute(lease, op, signal)).toMatchObject({ dispatch: 'sent' })
        const proof = await conn.read(
          {
            ...bound,
            basis,
            operationId,
            request: { action: 'list_actions', target: other, element, observation },
          },
          signal,
        )
        expect(proof.privateRecord).toEqual({
          ...shot.privateSubmission,
          actionId,
          effectId,
          operationId,
          seq: 1,
          proof: 'accepted',
          mayStillSend: false,
        })
        await expect(conn.execute(lease, op, signal)).rejects.toThrow('INVALID_REQUEST')
        const image = await read({ action: 'capture', mode: 'som', target, maxEdge: 640 }, [
          'ax',
          'som',
          'readPixels',
          'publishModel',
        ])
        verifyImage(image)
        expect(image.data).toHaveProperty('marks.0.number', 1)
        expect(image.data).toMatchObject({
          elements: expect.arrayContaining([expect.objectContaining({ role: 'AXCheckBox' })]),
        })
        const vision = await read({ action: 'capture', mode: 'vision', target, maxEdge: 640 }, [
          'vision',
          'readPixels',
          'publishModel',
        ])
        verifyImage(vision)
        expect(vision.data).toMatchObject({ integrity: 'partial' })
        expect(vision.data).not.toHaveProperty('elements')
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
        // Cmd+N must resolve the sample's actual File menu item. No synthetic keystrokes.
        const source = await capture(target)
        const anchor = source.elements.find((e) => e.role === 'AXWindow')
        if (!anchor) throw new Error('No window anchor')
        await run(source, {
          action: 'key',
          target,
          observation: source.observation,
          element: anchor.element,
          key: 'n',
          modifiers: ['meta'],
          interaction: 'background',
        })
        const added = await read({ action: 'list_windows', instance })
        if (!('windows' in added.data)) throw new Error('No created window')
        expect(added.data.windows.map((w) => w.label).sort()).toEqual(['Sample A', 'Sample B', 'Sample C'])
        const created = added.data.windows.find((w) => w.label === 'Sample C')
        if (!created) throw new Error('No new document')
        const page = await capture(created.target)
        expect(page.elements.some((e) => e.role === 'AXScrollArea')).toBe(true)
        // The helper re-reads normalized AXValue and confirms both direction and destination.
        await run(page, {
          action: 'scroll',
          target: created.target,
          observation: page.observation,
          space: 'relative',
          point: [800, 500],
          deltaLinesX: 0,
          deltaLinesY: -1,
          interaction: 'background',
        })
        const current = await capture(target)
        const wait = { action: 'wait', target, after: current.observation, condition: 'tree' } as const
        for (const condition of ['pixels', 'state', 'focus'] as const) {
          await expect(read({ ...wait, condition, timeoutMs: 200 })).rejects.toThrow('STALE_TARGET')
        }
        await expect(
          read({ ...wait, condition: 'stable', source: 'tree', quietMs: 100, timeoutMs: 200 }),
        ).rejects.toThrow('DENIED')
        expect((await read({ ...wait, timeoutMs: 200 })).data).toMatchObject({
          changed: false,
          matched: false,
          timedOut: true,
        })
        const revoked = await planWrite(current, { action: 'invoke', ...checkBoxRef(current) })
        const pending = expect(read({ ...wait, timeoutMs: 4000 })).rejects.toThrow('CANCELLED')
        await new Promise((resolve) => setTimeout(resolve, 100))
        const stop = await conn.interrupt({ leaseId: lease.id, epoch: lease.epoch + 1 }, 'revoke', signal)
        await pending
        expect(stop).toMatchObject({ epoch: lease.epoch + 1, cleanup: 'clear', inFlight: [] })
        await expect(conn.execute(lease, revoked, signal)).rejects.toThrow('INVALID_REQUEST')
        await expect(capture(target)).rejects.toThrow()
        await conn.close(lease, signal)
        const watcher = await conn.open({ ...call, cancelEpoch: lease.epoch + 1 }, signal)
        const watch = reader(watcher)
        await expect(watch({ action: 'get_app', ...background, ensureRunning: false })).rejects.toThrow(
          'DENIED',
        )
        await expect(watch({ action: 'list_windows', instance })).rejects.toThrow('STALE_TARGET')
        const watching = (await discover(watch)).windows.find((w) => w.label === 'Sample A')?.target ?? ''
        expect(watching).not.toBe(target)
        await expect(watch({ action: 'capture', mode: 'ax', target })).rejects.toThrow('STALE_TARGET')
        expect(await conn.close(watcher, signal)).toMatchObject({ cleanup: 'clear', inFlight: [] })
        await expect(watch({ action: 'list_apps' })).rejects.toThrow('INVALID_REQUEST')
      } finally {
        await conn.dispose()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  30000,
)

it.skipIf(process.env.AGH_CUA_DENIED_LAB !== '1')(
  'declines a Desktop pairing without AX or screen permission before emitting an offer or pixels',
  ({ skip }) => {
    const manifest = stage('manifest.json')
    expect(verify(null, manifest, readFileSync(join(dir, 'raw/debug.pub')), stage('manifest.sig'))).toBe(true)
    expect(JSON.parse(manifest.toString())).toMatchObject({
      channel: 'debug',
      sha256: sha(stage('helper.zip')),
    })
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'agh-denied-'))
    try {
      execFileSync('/usr/bin/unzip', ['-q', join(dir, 'staged/helper.zip'), '-d', root])
      const bin = join(root, 'AGH Computer Use.app/Contents/MacOS/AGH Computer Use')
      const digest = sha(readFileSync(bin))
      const wrong = spawnSync(bin, ['--launch', '--capability-status', '0'.repeat(64)], {
        env: {},
        timeout: 5000,
      })
      expect(wrong.status).toBe(78)
      expect(wrong.stdout).toHaveLength(0)
      const permissions = JSON.parse(
        execFileSync(bin, ['--launch', '--capability-status', digest], { env: {}, timeout: 7000 }).toString(),
      )
      if (permissions.accessibility && permissions.screen) return skip('Already authorized')
      expect([permissions.accessibility, permissions.screen]).toContain(false)
      expect(spawnSync(bin, ['--desktop-session'], { env: {}, timeout: 5000 }).status).toBe(77)
      const result = spawnSync(bin, ['--launch', '--desktop-session', digest], {
        env: {},
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      })
      expect(result.status).toBe(77)
      for (const channel of [1, 3, 4, 5, 6]) expect(result.output[channel]).toHaveLength(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  15000,
)
