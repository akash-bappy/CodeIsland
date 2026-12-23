import AppKit
import Darwin
import Foundation
import os.log

private let log = Logger(subsystem: "com.codeisland", category: "VSCodeBridge")

/// What a VS Code window tells the island, one JSON object per line.
struct VSCodeWindowMessage: Decodable, Sendable {
    var op: String
    // query, attach
    var authority: String?
    var name: String?
    var scheme: String?
    var folders: [String]?
    var setup: Bool?
    var remoteSocket: String?
    // result
    var id: String?
    var stdout: String?
    var stderr: String?
    var code: Int32?
}

/// VS Code windows opened on a machine through a tunnel, seen from the Mac.
///
/// The CodeIsland extension in such a window (its local half) connects to
/// `control.sock` in the folder of the remote hosts' sockets, which only this
/// user can enter. The connection lives as long as the window does, so its
/// closing is the window closing. Over it the island learns which machine the
/// window is on, and runs the same install commands there that it runs over
/// ssh on an SSH host.
@MainActor
final class VSCodeBridge {
    static let shared = VSCodeBridge()
    static let socketName = "control.sock"
    /// A line longer than this is not the extension's.
    private static let maxLineBytes = 4 * 1024 * 1024

    private final class Window {
        let fd: Int32
        let reader: DispatchSourceRead
        /// Writes can block on a slow window: never on the main thread.
        let writes = DispatchQueue(label: "com.codeisland.vscode.write")
        var buffer = Data()
        var hostId: String?
        var pending: [String: CheckedContinuation<RemoteCommandResult, Never>] = [:]

        init(fd: Int32, reader: DispatchSourceRead) {
            self.fd = fd
            self.reader = reader
        }
    }

    private var listener: DispatchSourceRead?
    private var windows: [Int32: Window] = [:]
    private var path: String?
    private weak var manager: RemoteManager?

    var isRunning: Bool { listener != nil }

    /// Listens at `directory`/control.sock. False, logged, when it cannot.
    @discardableResult
    func start(manager: RemoteManager, directory: String = RemoteHookSockets.defaultFolders().directory) -> Bool {
        stop()
        guard RemoteHookSockets.preparePrivateFolder(directory) else { return false }
        let path = directory + "/" + Self.socketName
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let capacity = MemoryLayout.size(ofValue: address.sun_path)
        guard path.utf8.count < capacity else {
            log.error("\(path, privacy: .public) is too long for a socket")
            return false
        }
        withUnsafeMutableBytes(of: &address.sun_path) { bytes in
            bytes.copyBytes(from: path.utf8)
        }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        unlink(path)
        let bound = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0, chmod(path, 0o600) == 0, listen(fd, 16) == 0 else {
            log.error("Cannot listen at \(path, privacy: .public): \(String(cString: strerror(errno)), privacy: .public)")
            Darwin.close(fd)
            return false
        }
        self.manager = manager
        self.path = path
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        source.setEventHandler { [weak self] in
            MainActor.assumeIsolated { self?.accept(on: fd) }
        }
        source.setCancelHandler { Darwin.close(fd) }
        source.resume()
        listener = source
        return true
    }

    func stop() {
        for window in Array(windows.values) {
            close(window)
        }
        listener?.cancel()
        listener = nil
        if let path { unlink(path) }
        path = nil
    }

    private func accept(on listening: Int32) {
        let fd = Darwin.accept(listening, nil, nil)
        guard fd >= 0 else { return }
        var uid = uid_t.max, gid = gid_t.max
        var on: Int32 = 1
        guard getpeereid(fd, &uid, &gid) == 0, uid == getuid(),
              setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size)) == 0 else {
            Darwin.close(fd)
            return
        }
        let reader = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
        let window = Window(fd: fd, reader: reader)
        windows[fd] = window
        reader.setEventHandler { [weak self, weak window] in
            MainActor.assumeIsolated {
                guard let self, let window else { return }
                self.read(window)
            }
        }
        // After the writes already queued, so none lands on a reused descriptor.
        let writes = window.writes
        reader.setCancelHandler { writes.async { Darwin.close(fd) } }
        reader.resume()
    }

    private func read(_ window: Window) {
        guard windows[window.fd] === window else { return }
        var chunk = [UInt8](repeating: 0, count: 65_536)
        // The source says there is something: one read does not block.
        let count = Darwin.read(window.fd, &chunk, chunk.count)
        guard count > 0 else {
            close(window)
            return
        }
        window.buffer.append(contentsOf: chunk[0..<count])
        while let newline = window.buffer.firstIndex(of: 0x0A) {
            let line = Data(window.buffer[window.buffer.startIndex..<newline])
            window.buffer = Data(window.buffer[window.buffer.index(after: newline)...])
            guard let message = try? JSONDecoder().decode(VSCodeWindowMessage.self, from: line) else {
                close(window)
                return
            }
            handle(message, from: window)
            guard windows[window.fd] === window else { return }
        }
        if window.buffer.count > Self.maxLineBytes { close(window) }
    }

    private func handle(_ message: VSCodeWindowMessage, from window: Window) {
        guard let manager else { return }
        switch message.op {
        case "query":
            let known = message.authority.map { manager.vscodeHost(authority: $0) != nil } ?? false
            send(["op": "known", "known": known], to: window)
        case "attach":
            attach(message, window: window, manager: manager)
        case "result":
            guard let id = message.id, let continuation = window.pending.removeValue(forKey: id) else { return }
            continuation.resume(returning: RemoteCommandResult(
                stdout: message.stdout ?? "",
                stderr: message.stderr ?? "",
                exitCode: message.code ?? -1
            ))
        default:
            break
        }
    }

    private func attach(_ message: VSCodeWindowMessage, window: Window, manager: RemoteManager) {
        guard window.hostId == nil, let authority = message.authority, !authority.isEmpty,
              let remoteSocket = message.remoteSocket,
              RemoteInstaller.loginUID(inRemoteSocketPath: remoteSocket) != nil else {
            send(["op": "error", "message": "bad attach"], to: window)
            return
        }
        let attachment = VSCodeAttachment(
            window: window.fd,
            folders: message.folders ?? [],
            bundleId: Self.bundleId(forScheme: message.scheme),
            remoteSocket: remoteSocket
        )
        window.hostId = manager.vscodeHost(authority: authority)?.id
        if window.hostId == nil, message.setup != true {
            send(["op": "unknown"], to: window)
            return
        }
        switch manager.vscodeAttached(authority: authority, name: message.name ?? authority, attachment) {
        case .success(let (hostId, socket)):
            window.hostId = hostId
            send(["op": "attached", "socket": socket], to: window)
            manager.vscodeInstallIfNeeded(hostId: hostId)
        case .failure(let failure):
            send(["op": "error", "message": failure.message(L10n.shared)], to: window)
        }
    }

    private func close(_ window: Window) {
        guard windows.removeValue(forKey: window.fd) === window else { return }
        window.reader.cancel()
        let pending = window.pending.values
        window.pending = [:]
        for continuation in pending {
            continuation.resume(returning: RemoteCommandResult(stdout: "", stderr: "the VS Code window closed", exitCode: -1))
        }
        if let hostId = window.hostId {
            manager?.vscodeDetached(hostId: hostId, window: window.fd)
        }
    }

    private func send(_ object: [String: Any], to window: Window) {
        guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
        data.append(0x0A)
        let fd = window.fd
        window.writes.async {
            data.withUnsafeBytes { bytes in
                var offset = 0
                while offset < bytes.count {
                    let written = Darwin.write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
                    if written <= 0 { return }
                    offset += written
                }
            }
        }
    }

    /// Tells the host's windows it was removed here: they stop relaying.
    func forget(hostId: String) {
        for window in windows.values where window.hostId == hostId {
            window.hostId = nil
            send(["op": "removed"], to: window)
        }
    }

    /// Runs `command` in a shell on the machine `hostId`'s window is on.
    func run(hostId: String, command: String, timeout: TimeInterval) async -> RemoteCommandResult {
        guard let window = windows.values.first(where: { $0.hostId == hostId }) else {
            return RemoteCommandResult(stdout: "", stderr: "no VS Code window is open on this machine", exitCode: -1)
        }
        let id = UUID().uuidString
        return await withCheckedContinuation { continuation in
            window.pending[id] = continuation
            send(["op": "exec", "id": id, "command": command, "timeout": timeout], to: window)
            Task { [weak window] in
                // The window stops the command at `timeout`; this is for one that says nothing.
                try? await Task.sleep(for: .seconds(timeout + 5))
                window?.pending.removeValue(forKey: id)?.resume(returning: RemoteCommandResult(
                    stdout: "", stderr: "", exitCode: -1, interruption: .timedOut(timeout)))
            }
        }
    }

    nonisolated static func bundleId(forScheme scheme: String?) -> String {
        switch scheme {
        case "vscode-insiders": return "com.microsoft.VSCodeInsiders"
        case "cursor": return "com.todesktop.230313mzl4w4u92"
        default: return "com.microsoft.VSCode"
        }
    }
}

// MARK: - The extension

/// Puts the extension the app carries into the editors on this Mac. Its local
/// half carries the remote half, which VS Code installs on a tunnel machine
/// when the user says yes there.
enum VSCodeExtensionInstaller {
    static let extensionId = "codeisland.codeisland-tunnel"

    /// The command-line tool of each editor found.
    static func editorTools() -> [URL] {
        ["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.todesktop.230313mzl4w4u92"]
            .compactMap { bundleId in
                guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else { return nil }
                let bin = app.appendingPathComponent("Contents/Resources/app/bin")
                return ["code", "code-insiders", "cursor"]
                    .map { bin.appendingPathComponent($0) }
                    .first { FileManager.default.isExecutableFile(atPath: $0.path) }
            }
    }

    static var bundledPackage: URL? {
        Bundle.main.url(forResource: "codeisland-tunnel", withExtension: "vsix")
    }

    /// Installs (or, `installed` false, removes) the extension in every
    /// editor found; nil when all went well, else what did not.
    static func set(installed: Bool) async -> String? {
        let tools = editorTools()
        guard !tools.isEmpty else { return installed ? L10n.shared["vscode_no_editor"] : nil }
        var arguments = ["--uninstall-extension", extensionId]
        if installed {
            guard let package = bundledPackage else { return L10n.shared["vscode_no_package"] }
            arguments = ["--install-extension", package.path, "--force"]
        }
        let version = Bundle.main.url(forResource: "codeisland-tunnel", withExtension: "version")
            .flatMap { try? String(contentsOf: $0, encoding: .utf8) }
        var failure: String?
        for tool in tools {
            // Reinstalling what is there would ask open windows to reload.
            if installed, let version {
                let list = await RemoteCommandRunner().run(
                    tool, arguments: ["--list-extensions", "--show-versions"],
                    environment: ProcessInfo.processInfo.environment, timeout: 60)
                if list.stdout.split(separator: "\n").contains("\(extensionId)@\(version)") { continue }
            }
            // The prototype's local half, where it was tried.
            if installed {
                _ = await RemoteCommandRunner().run(
                    tool, arguments: ["--uninstall-extension", "codeisland-spike.codeisland-spike-local"],
                    environment: ProcessInfo.processInfo.environment, timeout: 60)
            }
            let result = await RemoteCommandRunner().run(
                tool, arguments: arguments, environment: ProcessInfo.processInfo.environment, timeout: 90)
            if installed, !result.ok {
                failure = String(format: L10n.shared["vscode_install_failed"], result.stderr.isEmpty ? result.stdout : result.stderr)
            }
        }
        return failure
    }
}
