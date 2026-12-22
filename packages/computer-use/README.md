# Native Computer Use development

The optional `@agnes/computer-use` plugin ships with **desktop control disabled**.
In a Mac development build with the helper, open **Plugins → Installed → Computer Use**,
enable the plugin and grant Accessibility and Screen Recording to AGH Computer Use.app.
Both checks must pass. Desktop authenticates its helper automatically. Review the
app card in chat, choose the app or step policy in settings and revoke persistent
decisions there. Only the separate terminal diagnostics use manual pairing.

The macOS debug helper also supports isolated AppKit tests. Installing the bundle does not grant access to applications, install
a device helper, enable system input or authorize screenshots. New local development
profiles start with no desktop access. The builtin driver, tool factory and management RPCs have been removed. Existing profiles keep their restrictions. Historical records remain readable under their original access and retention rules. Legacy approvals never authorize native actions.

For a local terminal session, see [macOS 安装、权限引导与操作](cua-macos/README.md).
The explicit `build:mac-cua` workspace build routes `agh computer-use` to the
verified Mac app before profile or daemon startup. Each write to the app chosen
by the user requires a local confirmation. Other builds reject these commands without contacting a daemon.
With the optional plugin explicitly installed and trusted, an attended local-dev
session can also use the paired debug app. An explicit desktop policy blocks this
development path. The gated chat test uses a loopback protocol fixture, an isolated
daemon and two real AppKit windows. It checks one human approval request for a
single write to the empty sample field, and confirms that the body stays out of
the approval arguments. The Host derives a short-lived input reference from the
direct turn only and binds it to that observation, window and field. Run it after installing the matching helper
with `AGH_CUA_MACOS_CHAT=1 node tools/toolchain/run.mjs exec vitest run packages/cli/test/mac-native-chat.e2e.test.ts --maxWorkers=1`.

## What runs here

- `cua-contract` owns the request, review, receipt, lifecycle and wire types.
  `cua/tool` validates the text and vision variants of the 24 common actions.
  Only paired Mac Desktop sessions in step mode accept layout discovery and
  five additional window operations, each requiring a fresh approval. The paired
  Mac plugin registers the vision definition. Host supplies a narrower text
  schema for models without image input.
- `computer-use` registers the tool and its profile resource. The installation
  code checks a paired manifest, detached signature, archive, ownership and rollback
  state through Host-provided storage and platform operations.
- `cua` prepares and rechecks a request, consumes a single invocation and verifies
  the result. An outward action requires separate acceptance evidence. A local echo
  or missing receipt cannot confirm business success. Recovery never repeats input.
- The Host passes a private invocation only to the admitted plugin instance.
  `@agnes/distribution/desktop` composes the provider with the Core review port.
  Its grant and handoff adapters require separate Host-private metadata namespaces.
  The authority supplies a persistent, monotonic policy epoch, a current-session
  check, verified decisions, and cancellation on revocation. The handoff callback
  must revalidate the current account, target, epoch and turn before resuming.
- `cua-ui` renders status and conversation records. A trusted viewer must provide
  authorized evidence and handoff controls. `cua-animations` handles geometry and
  overlay events. Neither component has input authority.
- `cua-testkit` supplies synthetic subjects, grants, receipts and a virtual clock.
  Its provider must stay outside the runtime bundle.

## Paired Mac chat schemas

Use the live TypeBox definition for Core validation. For Ajv2020, compile
the JSON that the provider receives, e.g. `JSON.parse(JSON.stringify(tool.modelParameters))`.
The live object also carries a non-enumerable TypeBox tuple descriptor that
Ajv2020 would interpret as an incompatible array-valued `items` keyword.

The default Mac JSON uses draft 2020-12 `prefixItems`. For a draft-07
consumer, request `macModelSchema(view, 'draft-07')`, `macToolSchema(view, 'draft-07')`
or the paired plugin's `createToolDefinition(view, 'draft-07')` before serialization.
A draft-07 validator ignores `prefixItems` and cannot enforce positional bounds
from the 2020-12 representation. Both projections use four integers for AX
`locate` with inclusive ranges 0–65535, 1–65536, 0–65536 and 0–65536.
The model uses a single `request` envelope. Execution also accepts existing flat calls.
Executing `launch_app` requires separate one-time approval for a new instance.

## Reproducible checks

From the repository root with the pinned Node and pnpm versions, use the repository
toolchain entry. Prefix commands with `mise exec --` in a mise-managed checkout.

```sh
node tools/toolchain/run.mjs install --frozen-lockfile
node tools/toolchain/run.mjs --filter @agnes/package-manager build:computer-use-payload
node tools/toolchain/run.mjs typecheck
node tools/toolchain/run.mjs exec vitest run packages/cli/test/bundled-plugin-packaging.test.ts --maxWorkers=1
node tools/toolchain/run.mjs exec vitest run packages/computer-use/ packages/distribution/test/desktop.test.ts packages/core/test/action-review.test.ts packages/host-extensions/test/native-action-grant.test.ts --maxWorkers=1
```

## macOS development and acceptance

On an unlocked Mac with Xcode, run the following from the repository root.
It builds Swift, runs XCTest, packages and verifies the debug app, then exercises
the native client, provider and distribution adapter in a temporary `AGH_HOME`.

```sh
node tools/toolchain/run.mjs --filter @agnes/cua-macos test:native
```

The AppKit scenarios open two temporary windows in a separate process. Only
that child process is eligible for automation and single-window capture. The
tests need existing Accessibility and Screen Recording access. Input Monitoring is unnecessary.
They never request permissions or edit system settings. Leave the desktop idle
during the run. User input, secure input, sleep, a Space change or a locked
screen can invalidate an operation. Close any other debug control session first.

The command sets `AGH_CUA_MACOS_LIVE=1` for its children and runs one Vitest
worker because a login session has one input lock across all homes. Ordinary
test runs skip the GUI cases. Setting the flag requires staged artifacts.
For a transport-only check without GUI automation, run these steps instead.

```sh
node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration debug
node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua-macos/test/session.e2e.test.ts --maxWorkers=1
```

To test the TextEdit picker action separately, run
`AGH_CUA_TEXTEDIT=1 node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug`.
This requires Accessibility permission for XCTest. Add `AGH_CUA_TEXTEDIT_WRITE=1`
to fill that new temporary document with “你好” and verify the value. An edited
document may stay open. This test exercises the AX driver directly and does
not click either consent dialog.

### Scope of the debug helper

- `--diagnostic-ipc` opens a diagnostic lease with no desktop capabilities.
- `macDevelopmentDial(install)` selects `--sample-session`. The helper starts the
  AppKit fixture itself. The Host verifies the executable digest and code signature
  and uses private inherited pipes for pairing, work and independent cancellation.
  Use a [fixed debug signing identity](cua-macos/scripts/RELEASE.md) and increasing
  sequence numbers for upgrade tests. Ad hoc rebuilds may invalidate both grants.
- `macDevelopmentDial(install, { kind: 'local-user', showPairingCode })` selects
  `--pair-session`. Use a disposable test app. Verify the client and code on the
  Mac, then choose a running app. The client can see its window titles and control
  labels. Each write requires a second local decision. Stop from the menu bar or
  press Escape. This path disables pixels and requires a human for acceptance.
- `--model-session` shows a separate picker for attended conversations. Selecting
  the new TextEdit option creates an empty temporary file and checks the document
  URL and new process identity. The user must allow the tool call in AGH and
  confirm the exact change on the Mac. No screenshot mode is enabled.
- All control paths require a trusted caller to bind the installation, current grant,
  allowed actions and single-use permit. The distribution test exercises the
  plugin review flow with synthetic authority and a staged helper. It does not
  establish production trust or authorize other apps.

### AppKit coverage

| Mechanism | Checked behavior |
| --- | --- |
| NSWorkspace and Accessibility | Probe capabilities, list and find the selected process, resolve a running instance and distinguish two windows. |
| AX tree and actions | Capture element references, discover AXPress, check its schema, invoke and verify a checkbox state change. The single left click case uses AXPress on that checkbox. |
| Text | Fill an empty editor, select Unicode text, move to the end, insert at the verified caret and read back the result. Refuse draft replacement, a nonempty selection and control input. |
| ScreenCaptureKit | Capture PNG data for the sample window in vision and combined tree/image modes. The ordinary tool view remains text-only. |
| Cancellation and recovery | Reject stale observations, mismatched schemas and reused plans. Revoke during a tree wait and between review and execution. No automatic retry of a write with unknown outcome. |

The sample does not verify app launch, restoration, foreground activation,
general pointer or keyboard injection, clipboard operations, other Spaces or
message delivery. These routes stay disabled. No personal account is needed.

## Host integration

### Legacy cutover

`assembleDesktop` requires a fresh `cutover()` snapshot tied to the current
instance. Fence legacy intake, inventory old Hosts and executors, drain writes
and reconcile uncertain outcomes before reporting a completed drain. A user
must explicitly opt in locally. The effective scope is the intersection of
legacy restrictions, organization policy and Native policy. An old grant
never counts as authorization. Report unknown if a legacy identifier cannot
be mapped to a verified Native identity. The assembly checks the snapshot
again during admission and before permits can be used. The caller owns the
inventory and must keep the fence in place through dispatch.

### Session screenshot history

History is optional. A trusted Host may create `createDesktopEvidence` from
`@agnes/distribution/desktop` with a dedicated private SQLite handle, a
separately stored 32-byte key, a session visibility check and a synchronous
policy resolver. The key must survive restart. Never pass these handles to
the extension. The resolver must check current application, target, grant
revision, session and history policy. Require independent pixel access and
history consent. A remembered app grant alone cannot enable capture.

- Keep the consent revision monotonic per actor, profile and session. Invalidate
  the old revision on withdrawal, session deletion or uninstall. This retires
  the images across lanes, including pending captures. Regrant using a higher
  revision. Call `purge()` periodically to remove expired ciphertext on idle
  installations. Reads enforce expiry independently.
- The macOS Desktop route uses `openMacHistory(home, visible)` from
  `@agnes/distribution/desktop`. Supply the trusted AGH home and a live
  session visibility check, even for offline reads. Resolve the principal and
  tool use from the authenticated ledger. Call `invalidate(owner, revision)`
  on session deletion and `close()` when disposing the reader. Opening purges
  expired pixels. Revocation and owner uninstall invalidate credentials even
  with another reader open. The viewer transport must enforce the same scope.
- The helper masks the window except for verified control interiors. Detail
  and thumbnail share one unnumbered image capped at 320 pixels on the long
  edge. The session budget is 64 MiB and retention is at most 24 hours.
  Model sharing needs separate approval for a chat attachment. History data
  never enters that channel. Unsupported capture or a failed optional frame
  never authorizes repeating a write.
- `projectDesktopRecord` resolves a trusted ledger record and produces a public
  fill and snapshot. The projection must come from the authenticated session.
  Extension-authored fills containing `desktopRecord` are rejected. Deliver the
  private read through a trusted viewer. The store issues single-use credentials
  valid for at most five seconds and supplies no-store headers. Never serialize
  image bytes into the conversation, model output or a public artifact URL.
- `@agnes/cua-ui/viewer` provides a browser image component factory. Bind each
  instance to one record and revoke the source signal on loss of scope. The
  component cancels requests, erases transferred bytes and releases object URLs
  on selection changes, expiry or unmount. This entry stays out of the ordinary
  plugin bundle.

For the local macOS Desktop launcher, the main frame can select a completed
call by sequence at `POST /api/desktop-evidence`. Electron binds the selection
to the visible session with a one-use proof. The launcher checks the owner
socket, local session ownership and original main-lane call against a private
encrypted index of native results. Existing records without this binding cannot
be projected. The browser cannot supply a principal, path or database handle.
The viewer clears on stream loss and draws verified SOM labels on a temporary
detail copy only. The running launcher sweeps expired and withdrawn images
and removes deleted chats every ten seconds. This does not remove separately
approved conversation attachments.

The acceptance command exercises real window capture and optional before/after
retention with synthetic consent. Separate tests cover reopening a private
database, one-time delivery, revoked reads, stale records and viewer cleanup.
These tests do not grant access to personal applications or install a live
daemon endpoint.

## Release requirements still open

| Area | Remaining work |
| --- | --- |
| Host and daemon | Bind the verified installer, live identity and subject resolvers, policy and grant authority, management RPC, wake handling and a trusted platform launcher to production storage. |
| macOS | Verify Developer ID signing, notarization, clean-install permission attribution, upgrades, the interactive permission guide and takeover. Expand hardware, OS, display and app coverage. |
| Windows and Linux | Build and test the native candidates on their target systems. Verify UI Automation and desktop integrity, AT-SPI and X11, and Wayland portal and source binding separately. |
| Evidence and user control | Verify the local ledger and viewer in a signed installation, masking outside the sample, retention cleanup and manual takeover. |
| Distribution and migration | Pair release-signed packages and helpers, validate upgrades and removal, validate cleanup of existing installations and confirm no legacy grant transfers. |
| Acceptance | Use isolated homes with real release artifacts. Record platform, app version, mechanism and evidence for each action, including unregistered apps, multiple desktops and the WeChat scenarios. Keep every unverified action disabled. |
