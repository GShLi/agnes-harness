import DesktopRuntime
import Foundation

// No unauthenticated command transport. Only local diagnostic modes.
switch Array(CommandLine.arguments.dropFirst()) {
case ["--probe"]:
  FileHandle.standardOutput.write(try JSONEncoder().encode(Permissions.probe()))
case ["--self-test"]:
  guard Permissions.denied.allowed.isEmpty else { exit(1) }
  print("agh-cu-v1")
#if DEBUG
  case ["--pair-session"]:
    do { try LocalPairing.start() } catch { exit(77) }
  case ["--sample-session"]:
    do { try sampleSession() } catch { exit(77) }
  case ["--sample-windows"]:
    runSample()
  case ["--diagnostic-ipc"]:
    do { try DiagnosticSession.run() } catch { exit(77) }
#endif
default:
  exit(77)
}
