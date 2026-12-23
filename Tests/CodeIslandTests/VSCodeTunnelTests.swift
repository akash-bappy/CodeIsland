import CodeIslandCore
import Foundation
import XCTest
@testable import CodeIsland

@MainActor
private final class StubSockets: RemoteHookSocketProviding {
    var opened: [String] = []
    var closed: [String] = []
    func open(for host: RemoteHost) -> Result<String, RemoteHookSocketFailure> {
        opened.append(host.id)
        return .success("/tmp/stub-\(host.id).sock")
    }
    func rename(hostId: String, to name: String) {}
    func close(hostId: String) { closed.append(hostId) }
    func closeAll() {}
    func removeStale() {}
}

@MainActor
final class VSCodeTunnelTests: XCTestCase {
    private func makeManager(_ sockets: StubSockets, installs: @escaping (RemoteHost) -> Void = { _ in }) -> RemoteManager {
        let suite = "VSCodeTunnelTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        return RemoteManager(
            defaults: defaults,
            hookSockets: sockets,
            installRemoteHooks: { host, _ in
                await MainActor.run { installs(host) }
                return RemoteInstallResult(ok: true, message: "installed")
            }
        )
    }

    private func window(_ fd: Int32, folders: [String] = ["/home/u/project"]) -> VSCodeAttachment {
        VSCodeAttachment(window: fd, folders: folders, bundleId: "com.microsoft.VSCode",
                         remoteSocket: "/tmp/codeisland-1000/island.sock")
    }

    private func attach(_ manager: RemoteManager, _ fd: Int32) throws -> String {
        try manager.vscodeAttached(authority: "tunnel+box", name: "box", window(fd)).get().0
    }

    func testHostsSavedBeforeKindsAreSSHHosts() throws {
        let saved = #"{"id":"a","name":"n","host":"h","user":"","identityFile":"","autoConnect":false}"#
        XCTAssertEqual(try JSONDecoder().decode(RemoteHost.self, from: Data(saved.utf8)).kind, .ssh)
    }

    func testASecondWindowSharesTheHostAndItsSocket() throws {
        let sockets = StubSockets()
        let manager = makeManager(sockets)
        let first = try attach(manager, 1)
        let second = try attach(manager, 2)
        XCTAssertEqual(first, second)
        XCTAssertEqual(manager.hosts.map(\.kind), [.vscode])
        XCTAssertEqual(sockets.opened, [first])
        XCTAssertEqual(manager.connectionStatus[first], .connected)
    }

    func testInstallRunsOncePerConnection() async throws {
        var installs = 0
        let manager = makeManager(StubSockets()) { _ in installs += 1 }
        let id = try attach(manager, 1)
        manager.vscodeInstallIfNeeded(hostId: id)
        manager.vscodeInstallIfNeeded(hostId: id)
        try await Task.sleep(for: .milliseconds(100))
        manager.vscodeInstallIfNeeded(hostId: id)
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(installs, 1)
    }

    func testAReloadKeepsTheMachinesSessionsAndClosingTheWindowDropsThem() async throws {
        let sockets = StubSockets()
        let manager = makeManager(sockets)
        var dropped: [String] = []
        manager.onDisconnect = { dropped.append($0) }
        manager.vscodeDetachGrace = 0.2

        let id = try attach(manager, 1)
        manager.vscodeDetached(hostId: id, window: 1)
        _ = try attach(manager, 2)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(dropped, [])

        manager.vscodeDetached(hostId: id, window: 2)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(dropped, [id])
        XCTAssertEqual(sockets.closed, [id])
        XCTAssertEqual(manager.connectionStatus[id], .disconnected)
        XCTAssertEqual(manager.hosts.count, 1, "the host is remembered")
    }

    func testAClickGoesToTheWindowHoldingTheSessionsFolder() throws {
        let manager = makeManager(StubSockets())
        let id = try attach(manager, 1)
        XCTAssertEqual(manager.vscodeJumpTarget(hostId: id, cwd: "/home/u/project/sub")?.folder, "/home/u/project")
        XCTAssertEqual(manager.vscodeJumpTarget(hostId: id, cwd: "/home/u/project-2")?.folder, "/home/u/project-2")
        XCTAssertNil(manager.vscodeJumpTarget(hostId: "other", cwd: "/home/u/project"))
    }

    func testAWindowTalksToTheIslandOverTheControlSocket() async throws {
        let folder = "/tmp/vsc-\(UUID().uuidString.prefix(8))"
        defer { try? FileManager.default.removeItem(atPath: folder) }
        let manager = makeManager(StubSockets())
        let bridge = VSCodeBridge.shared
        XCTAssertTrue(bridge.start(manager: manager, directory: folder))
        defer { bridge.stop() }

        // The window: asks, is attached on the user's yes, and runs one command.
        let script = """
        import json, socket, sys
        s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); f = s.makefile('rw')
        def say(o): f.write(json.dumps(o) + '\\n'); f.flush()
        def hear(): return json.loads(f.readline())
        say({'op': 'query', 'authority': 'tunnel+box'}); assert hear() == {'op': 'known', 'known': False}
        attach = {'op': 'attach', 'authority': 'tunnel+box', 'name': 'box', 'remoteSocket': '/tmp/codeisland-1000/island.sock'}
        say(attach); assert hear()['op'] == 'unknown'
        say(dict(attach, setup=True)); assert hear()['op'] == 'attached'
        run = hear(); assert run['op'] == 'exec' and run['command'] == 'true'
        say({'op': 'result', 'id': run['id'], 'stdout': 'done', 'stderr': '', 'code': 0})
        f.readline()
        """
        let window = Process()
        window.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        window.arguments = ["python3", "-I", "-c", script, folder + "/" + VSCodeBridge.socketName]
        try window.run()
        defer { window.terminate() }

        for _ in 0..<200 where manager.hosts.isEmpty {
            try await Task.sleep(for: .milliseconds(25))
        }
        let id = try XCTUnwrap(manager.hosts.first?.id)
        try await Task.sleep(for: .milliseconds(100))
        let result = await bridge.run(hostId: id, command: "true", timeout: 5)
        XCTAssertEqual(result.stdout, "done")
        XCTAssertTrue(result.ok)
    }
}
