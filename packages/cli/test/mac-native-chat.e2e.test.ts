import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import { readDaemonDiscovery, resolveDaemonScope } from '@agnes/daemon'
import { initializeHome } from '@agnes/host'
import { demoProvider } from '@agnes/package-manager'
import { createClient, memoryJournal } from '@agnes/sdk'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { expect, it } from 'vitest'

type ProviderMessage = {
  role: string
  content?: unknown
}

async function chatProvider() {
  const actions: string[] = []
  let expectedWrite: unknown
  const server = createServer(async (req, res) => {
    if (new URL(req.url ?? '/', 'http://fixture').pathname === '/v1/models') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }))
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      model: string
      messages: ProviderMessage[]
      tools?: Array<{
        function: { name: string; parameters: Record<string, unknown>; description: string }
      }>
    }
    const tool = body.tools?.find((t) => t.function.name === 'computer_use')?.function
    const accepts = tool && new Ajv2020({ strict: false }).compile(tool.parameters)
    if (
      tool &&
      accepts &&
      (!tool.description.includes('data.input') ||
        JSON.stringify(tool.parameters).includes('launch_app') ||
        !accepts({ request: { action: 'list_apps' } }) ||
        accepts({ request: { action: 'list_apps', query: 'extra' } }) ||
        accepts({ request: { action: 'list_apps' }, instance: 'extra' }))
    )
      actions.push('wrong Mac tool view')
    const results = body.messages.filter((m) => m.role === 'tool')
    const result = results.at(-1)?.content
    if (
      body.tools?.some((t) => t.function.name === 'computer_use') &&
      JSON.stringify(body.messages).includes('Computer Use is configured but is not offered')
    )
      actions.push('contradictory prompt')
    const raw = typeof result === 'string' ? result.match(/>(\{.*\})<\/untrusted/)?.[1] : undefined
    const last = raw ? JSON.parse(raw) : undefined

    const data = last?.data
    if (last?.ok) actions.push(last.action)
    if (last?.action === 'set_value' && data?.verification !== 'confirmed') actions.push('unconfirmed')
    const args = !results.length
      ? { action: 'find_apps', query: 'AGH Computer Use' }
      : last?.action === 'find_apps' && data?.apps[0]
        ? { action: 'get_app', app: data.apps[0].app, ensureRunning: false, interaction: 'background' }
        : last?.action === 'get_app' && data?.instance
          ? { action: 'list_windows', instance: data.instance }
          : last?.action === 'list_windows' && data?.windows.length
            ? {
                action: 'capture',
                target: data.windows.find((w: { label: string }) => w.label.includes('Sample A'))?.target,
                mode: 'ax',
              }
            : last?.action === 'capture' && data?.input
              ? {
                  action: 'set_value',
                  target: data.target,
                  observation: data.observation,
                  element: data.input.element,
                  textRef: data.input.textRef,
                }
              : last?.action === 'set_value' && data?.target
                ? { action: 'capture', target: data.target, mode: 'ax' }
                : undefined
    const input = { request: args }
    if (args && accepts && !accepts(input)) actions.push('invalid advertised action')
    if (args?.action === 'set_value') expectedWrite = input
    if (
      last?.action === 'capture' &&
      actions.includes('set_value') &&
      !data?.elements.some((e: { role: string; textRef?: string }) => e.role === 'AXTextArea' && e.textRef)
    )
      actions.push('empty')
    const finished =
      !args || results.length > 6 || !body.tools?.some((t) => t.function.name === 'computer_use')
    const delta = finished
      ? { content: 'finished' }
      : {
          ...(args?.action === 'capture' && last?.action === 'list_windows'
            ? { content: '```agh-draft\n月光照在窗前\n\n风过一池星影 👩🏽‍🔬\n```' }
            : {}),
          tool_calls: [
            {
              index: 0,
              id: 'call-' + results.length,
              type: 'function',
              function: { name: 'computer_use', arguments: JSON.stringify(input) },
            },
          ],
        }
    const event = { id: 'fixture', object: 'chat.completion.chunk', created: 0, model: body.model }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    )
    res.end(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta: {}, finish_reason: finished ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })}\n\ndata: [DONE]\n\n`,
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing provider address')
  return {
    actions,
    matches: (input: unknown) => !!expectedWrite && isDeepStrictEqual(input, expectedWrite),
    baseUrl: `http://127.0.0.1:${address.port}/v1`,

    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

const cli = fileURLToPath(new URL('../dist/local/agnes.mjs', import.meta.url))
it.skipIf(process.env.AGH_CUA_MACOS_CHAT !== '1')(
  'uses the shipped desktop plugin in an attended daemon session with the installed sample only',
  async () => {
    const home = mkdtempSync(join(realpathSync(tmpdir()), 'aghchat-'))
    const workspace = join(home, 'workspace')
    initializeHome(home)
    mkdirSync(workspace)
    const dir = join(home, 'profiles/local-dev')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'profile.yaml'), JSON.stringify({ name: 'local-dev', provider: demoProvider() }))
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      AGH_HOME: home,
      AGH_TELEMETRY_DISABLED: '1',
      LANG: 'en_US.UTF-8',
    }
    const run = async (...args: string[]) => {
      const p = promisify(execFile)(process.execPath, [cli, ...args], {
        env,
        cwd: workspace,
        timeout: 45000,
        maxBuffer: 4000000,
      })
      p.child.stdin?.end()
      return (await p).stdout
    }
    // Register this isolated test profile only on a machine that already has
    // the same managed debug build. Never confirm last-owner removal.
    const unregister = async () => {
      const { stdout } = await promisify(execFile)(
        '/usr/bin/expect',
        [
          '-c',
          String.raw`
set timeout 8
spawn -noecho $env(NODE_BIN) $env(CLI_BIN) computer-use uninstall
expect {
  -glob "*保留共享应用*确认 > " { send -- "uninstall\r" }
  timeout {exit 1}
  eof {exit 2}
}
expect {
  -glob "*已从当前配置移除*" { expect eof }
  timeout {exit 3}
  eof {exit 4}
}
`,
        ],
        {
          env: { ...env, NODE_BIN: process.execPath, CLI_BIN: cli },
          cwd: workspace,
          timeout: 20000,
        },
      )
      expect(stdout).toContain('已从当前配置移除')
    }
    const upstream = await chatProvider()
    let registered = false
    let client: ReturnType<typeof createClient> | undefined
    try {
      await expect(run('computer-use', 'status', '--json')).rejects.toMatchObject({
        stderr: expect.stringContaining('DENIED'),
      })
      const device = JSON.parse(await run('computer-use', 'install', '--json'))
      registered = true
      expect(device).toMatchObject({ channel: 'debug', ready: true })
      // Use the same single opt-in as Desktop plugin settings, without a second trust command.
      await run('plugins', 'add', 'file:./bundled-plugins/computer-use', '--yes')
      const pluginStatus = async () => JSON.parse(await run('package', 'status', '--json')).packages
      expect(await pluginStatus()).toContainEqual(
        expect.objectContaining({
          id: '@agnes/computer-use',
          desired: 'enabled',
          actual: 'running',
          trusted: true,
        }),
      )
      const scope = await resolveDaemonScope({ home, workspace, dataDir: join(home, 'data'), env })
      const discovery = await readDaemonDiscovery(scope)
      if (!discovery) throw new Error('missing daemon')
      client = createClient({
        journal: memoryJournal(),
        auth: { kind: 'local' },
        transport: { kind: 'unix', path: discovery.socketPath },
      })

      await client.workspace.add(workspace)
      await client.config.save({
        providerId: 'deepseek',
        baseUrl: upstream.baseUrl,
        apiKey: randomUUID(),
        model: 'deepseek-flash',
        expectedRevision: (await client.config.get()).revision,
      })
      const session = await client.session.new({ cwd: workspace })

      const approvals: unknown[] = []
      session.onPermissionRequest(async (request) => {
        approvals.push(request.toolCall)
        return {
          verdict:
            upstream.actions.join(',') === 'find_apps,get_app,list_windows,capture' &&
            approvals.length === 1 &&
            upstream.matches(request.toolCall.rawInput)
              ? 'allowed-once'
              : 'rejected',
        }
      })
      const result = await session.prompt('在 AGH Computer Use 测试窗口的新文档中写两行关于月亮的诗')
      expect(result.reason).toBe('completed')

      const timeline = JSON.stringify(await session.projectUI(undefined, { surface: 'web' }))
      expect(timeline).toContain('identityStrength')
      expect(upstream.actions).toEqual([
        'find_apps',
        'get_app',
        'list_windows',
        'capture',
        'set_value',
        'capture',
      ])
      expect(approvals).toHaveLength(1)
      expect(JSON.stringify(approvals)).not.toContain('月光照在窗前')
      await run('package', 'disable', '@agnes/computer-use')
      expect(await pluginStatus()).toContainEqual(
        expect.objectContaining({
          id: '@agnes/computer-use',
          desired: 'installed-disabled',
          actual: 'not-running',
        }),
      )
    } finally {
      await upstream.close()
      await client?.close()
      try {
        if (client) await run('daemon', 'stop')
      } finally {
        if (registered) await unregister()
      }
      rmSync(home, { recursive: true, force: true })
    }
  },
  110000,
)
