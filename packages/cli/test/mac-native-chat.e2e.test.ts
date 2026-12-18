import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { readDaemonDiscovery, resolveDaemonScope } from '@agnes/daemon'
import { initializeHome } from '@agnes/host'
import { demoProvider } from '@agnes/package-manager'
import { createClient, memoryJournal } from '@agnes/sdk'
import { expect, it } from 'vitest'

type ProviderMessage = {
  role: string
  content?: unknown
  tool_call_id?: string
  tool_calls?: Array<{ id: string; function: { name: string } }>
}

async function chatProvider() {
  const actions: string[] = []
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
      tools?: Array<{ function: { name: string } }>
    }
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
            : undefined
    const finished =
      !args || results.length > 6 || !body.tools?.some((t) => t.function.name === 'computer_use')
    const delta = finished
      ? { content: 'finished' }
      : {
          tool_calls: [
            {
              index: 0,
              id: 'call-' + results.length,
              type: 'function',
              function: { name: 'computer_use', arguments: JSON.stringify(args) },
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
    const home = mkdtempSync(join(tmpdir(), 'aghchat-'))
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
    const upstream = await chatProvider()
    let client: ReturnType<typeof createClient> | undefined
    try {
      const installed = await run('plugins', 'add', 'file:./bundled-plugins/computer-use', '--yes')
      expect(installed).toContain('trusted false')
      expect(await run('plugins', 'trust', '@agnes/computer-use', '--yes')).toContain(
        'actual running; trusted true',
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
        apiKey: 'fixture-local-only',
        model: 'deepseek-flash',
        expectedRevision: (await client.config.get()).revision,
      })
      const session = await client.session.new({ cwd: workspace })

      const result = await session.prompt('检查 AGH Computer Use 测试窗口的控件')
      expect(result.reason).toBe('completed')

      const timeline = JSON.stringify(await session.projectUI(undefined, { surface: 'web' }))
      expect(timeline).toContain('identityStrength')
      expect(upstream.actions).toEqual(['find_apps', 'get_app', 'list_windows', 'capture'])
    } finally {
      await upstream.close()
      await client?.close()
      await run('daemon', 'stop')
      rmSync(home, { recursive: true, force: true })
    }
  },
  110000,
)
