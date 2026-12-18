# Native Computer Use development

The optional `@agnes/computer-use` plugin ships with **desktop control disabled**.
The macOS debug helper supports isolated AppKit tests and explicit local pairing. Installing the bundle does not grant access to applications, install
a device helper, enable system input or authorize screenshots. New local development
profiles start with the legacy driver switched off and an empty allowlist. Existing
profiles keep their configuration. Legacy approvals and artifacts are separate.

## What runs here

- `cua-contract` owns the request, review, receipt, lifecycle and wire types.
  `cua/tool` validates the text and vision variants of the 24 actions. The plugin
  currently registers the text view.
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

## Reproducible checks

From the repository root with the pinned Node and pnpm versions, use the repository
toolchain entry. Prefix commands with `mise exec --` in a mise-managed checkout.

```sh
node tools/toolchain/run.mjs install --frozen-lockfile
node tools/toolchain/run.mjs --filter @agnes/package-manager build:computer-use-payload
node tools/toolchain/run.mjs typecheck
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
tests need existing Accessibility, Input Monitoring and Screen Recording access.
They never request permissions or edit system settings. Leave the desktop idle
during the run. User input, secure input, sleep, a Space change or a locked
screen can invalidate an operation. Close any other debug control session first.

The command sets `AGH_CUA_MACOS_LIVE=1` for its children and runs one Vitest
worker because a login session has one input lock across all homes. Ordinary
test runs skip the two GUI cases. Setting the flag requires staged artifacts.
For a transport-only check without GUI automation, run these steps instead.

```sh
node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration debug
node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua-macos/test/session.e2e.test.ts --maxWorkers=1
```

### Scope of the debug helper

- `--diagnostic-ipc` opens a diagnostic lease with no desktop capabilities.
- `macDevelopmentDial(install)` selects `--sample-session`. The helper starts the
  AppKit fixture itself. The Host verifies the executable digest and code signature
  and uses private inherited pipes for pairing, work and independent cancellation.
  The ad hoc signature and ephemeral Ed25519 key apply only to local builds.
- `macDevelopmentDial(install, { kind: 'local-user', showPairingCode })` selects
  `--pair-session`. Use a disposable test app. Verify the client and code on the
  Mac, then choose a running app. The client can see its window titles and control
  labels. Each write requires a second local decision. Stop from the menu bar or
  press Escape. This path disables pixels and requires a human for acceptance.
- Both paths require a trusted caller to bind the installation, current grant,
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

## Release requirements still open

| Area | Remaining work |
| --- | --- |
| Host and daemon | Bind the verified installer, live identity and subject resolvers, policy and grant authority, management RPC, wake handling and a trusted platform launcher to production storage. |
| macOS | Verify Developer ID signing, notarization, clean-install permission attribution, upgrades, the interactive permission guide and takeover. Expand hardware, OS, display and app coverage. |
| Windows and Linux | Build and test the native candidates on their target systems. Verify UI Automation and desktop integrity, AT-SPI and X11, and Wayland portal and source binding separately. |
| Evidence and user control | Deliver the authorized viewer, independent per-session screenshot consent, masking, expiry, revocation, native stop and takeover. |
| Distribution and migration | Pair release-signed packages and helpers, validate upgrades and removal, retire the legacy entry points and confirm no legacy grant transfers. |
| Acceptance | Use isolated homes with real release artifacts. Record platform, app version, mechanism and evidence for each action, including unregistered apps, multiple desktops and the WeChat scenarios. Keep every unverified action disabled. |
