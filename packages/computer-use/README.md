# Native Computer Use development

This worktree builds an optional `@agnes/computer-use` plugin. It has **no live desktop
actions enabled**. Installing the bundle does not grant access to applications, install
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

On macOS with Xcode, build the debug artifact before running the process test.
Without the build artifacts the process test skips.

```sh
node tools/toolchain/run.mjs --filter @agnes/cua-macos build:native --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos stage --configuration debug
node tools/toolchain/run.mjs --filter @agnes/cua-macos verify --configuration debug
node tools/toolchain/run.mjs exec vitest run packages/computer-use/cua-macos/test/session.e2e.test.ts --maxWorkers=1
```

The test launches the debug executable with private pipes. It negotiates work and
control channels, opens a lease, receives an empty capability list, revokes the
lease and closes it. No desktop content or OS permission change is involved.
The ad hoc signature and ephemeral debug key are valid for local checks only.

## Release requirements still open

| Area | Remaining work |
| --- | --- |
| Host and daemon | Bind the verified installer, live identity and subject resolvers, policy and grant authority, management RPC, wake handling and a trusted platform launcher to production storage. |
| macOS | Connect target-bound accessibility and window capture to an authenticated execution service. Verify the signed app, system permissions, desktop arbitration, cancellation and cleanup on hardware. |
| Windows and Linux | Build and test the native candidates on their target systems. Verify UI Automation and desktop integrity, AT-SPI and X11, and Wayland portal and source binding separately. |
| Evidence and user control | Deliver the authorized viewer, independent per-session screenshot consent, masking, expiry, revocation, native stop and takeover. |
| Distribution and migration | Pair release-signed packages and helpers, validate upgrades and removal, retire the legacy entry points and confirm no legacy grant transfers. |
| Acceptance | Use isolated homes with real release artifacts. Record platform, app version, mechanism and evidence for each action, including unregistered apps, multiple desktops and the WeChat scenarios. Keep every unverified action disabled. |
