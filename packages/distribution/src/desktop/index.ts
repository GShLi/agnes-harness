import { createComputerUseService, createRegistry } from '@agnes/computer-use/host'
import { createRuntime } from '@agnes/cua'
import type { HostPorts, LaunchSpec, LifecycleView, Overlay, Provider } from '@agnes/cua-contract'
import type { ProfileManagedInit } from '@agnes/extension-api'
import type { RowOrigin } from '@agnes/plugin-runtime/host'
import { createDesktopAdmission, type DesktopAdmissionOptions } from './admission.js'

export interface DesktopAssembly extends Omit<DesktopAdmissionOptions, 'service'> {
  origin: RowOrigin
  target: LaunchSpec
  provider: Provider
  ports: HostPorts
  overlay?: Overlay
  status(): LifecycleView
}

/** Bound by release composition after checking both package and Helper integrity.
 * No default transport or provider is available in an ordinary source checkout. */
export function assembleDesktop(options: DesktopAssembly) {
  const origin = Object.freeze({ ...options.origin })
  if (
    origin.trustTier !== 'third-party' ||
    origin.packageId !== '@agnes/computer-use' ||
    origin.rowId !== 'ext:agnes.computer-use/main' ||
    origin.exportName !== 'main' ||
    !origin.rowRevision ||
    !origin.mountIdentity ||
    !origin.snapshotId
  )
    throw new Error('INVALID_NATIVE_ORIGIN')
  const registry = createRegistry()
  registry.register(options.provider)
  registry.seal()
  const service = createComputerUseService(
    registry,
    createRuntime,
    options.ports,
    options.target,
    options.overlay,
  )
  let opened = false
  let closing: Promise<{ state: 'settled' | 'unknown' }> | undefined
  const review = createDesktopAdmission({
    ...options,
    service,
    publication: () => {
      const publication = options.publication()
      return { ...publication, ready: opened && !closing && publication.ready }
    },
  })
  const lifecycle: NonNullable<ProfileManagedInit['nativeActionLifecycle']> = {
    async open(signal) {
      const state = options.status()
      const p = options.publication()
      if (
        closing ||
        !state.enabled ||
        state.installation.state !== 'verified' ||
        state.installation.cleanup !== 'clear' ||
        state.installation.installedBuild !== options.target.helperBuild ||
        !p.pairedDigest ||
        !p.canonicalSource ||
        !p.releaseGrant ||
        !p.currentOwner ||
        !p.published ||
        !p.enabled ||
        p.ambiguousShutdown ||
        p.abi !== 1 ||
        p.incarnation !== options.instanceId
      )
        throw new Error('NATIVE_UNAVAILABLE')
      await service.open(signal)
      if (closing || signal.aborted) throw new Error('CANCELLED')
      opened = true
    },
    snapshot() {
      const { enabled, runtime, installation, permissions, controlEpoch } = options.status()
      const { state, revision, installedBuild, activeLeases, otherOwners, inFlightWrites, cleanup } =
        installation
      return JSON.parse(
        JSON.stringify({
          enabled,
          runtime,
          controlEpoch,
          installation: {
            state,
            revision,
            installedBuild,
            activeLeases,
            otherOwners,
            inFlightWrites,
            cleanup,
          },
          permissions: permissions.map((p) => ({
            platform: p.platform,
            kind: p.kind,
            state: p.state,
            revision: p.revision,
            ...(p.platform === 'darwin'
              ? { checkedAt: p.checkedAt, helperBuild: p.helperBuild, processEpoch: p.processEpoch }
              : {}),
          })),
        }),
      )
    },
    close() {
      opened = false
      closing ??= service.close().then(
        () => ({ state: 'settled' as const }),
        () => ({ state: 'unknown' as const }),
      )
      return closing
    },
  }
  return {
    control: service.control,
    nativeAction(candidate: RowOrigin) {
      if (
        closing ||
        candidate.packageId !== origin.packageId ||
        candidate.trustTier !== origin.trustTier ||
        candidate.rowId !== origin.rowId ||
        candidate.snapshotId !== origin.snapshotId ||
        candidate.exportName !== origin.exportName ||
        candidate.rowRevision !== origin.rowRevision ||
        candidate.mountIdentity !== origin.mountIdentity
      )
        return undefined
      return { review, lifecycle }
    },
  }
}
export { createDesktopBindings } from './bindings.js'
export { createDesktopGrants, type DesktopGrantAuthority } from './grants.js'
export { createDesktopHandoffs } from './handoffs.js'
export { createDesktopEvidence, type EvidenceAuthority } from './evidence.js'
