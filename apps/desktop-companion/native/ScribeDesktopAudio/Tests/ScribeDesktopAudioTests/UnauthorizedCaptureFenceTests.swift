import Darwin
import Foundation
#if !SCRIBE_CAPTURE_HARNESS
import Testing
#endif
@testable import ScribeDesktopAudio

/// Synthetic samples below are generated in the test process. They stand in for
/// the microphone and meeting buffers `MacMeetingAudio` copies onto this pipe.
/// An invented consent record is not a signed-parent credential.
private let inventedConsent = (id: UUID(), allPartiesAgreed: true)

private struct CaptureSpecFailure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

enum CaptureScenario: String, CaseIterable {
    case microphone
    case chrome
    case zoom
    case renewableZoom
    case availability
}

#if !SCRIBE_CAPTURE_HARNESS
@Suite(.serialized)
struct UnauthorizedCaptureFenceTests {
    @Test func unsignedParentCannotStartMicrophoneCapture() async throws {
        try await runCaptureScenario(.microphone)
    }

    @Test func unsignedParentCannotStartChromeCapture() async throws {
        try await runCaptureScenario(.chrome)
    }

    @Test func unsignedParentCannotStartZoomCapture() async throws {
        try await runCaptureScenario(.zoom)
    }

    @Test func unsignedParentCannotStartRenewableZoomCapture() async throws {
        try await runCaptureScenario(.renewableZoom)
    }

    @Test func unsignedParentCannotReadCaptureAvailability() async throws {
        try await runCaptureScenario(.availability)
    }
}
#endif

/// Each scenario runs in a child process. The capture lease is process-global,
/// and the attack launches a fresh helper, so a second start in this process
/// would not exercise acceptance.
func runCaptureScenario(_ scenario: CaptureScenario) async throws {
    if let child = getenv("SCRIBE_CAPTURE_CHILD").map({ String(cString: $0) }) {
        if child != scenario.rawValue { return }
        do { try await exerciseCaptureScenario(scenario) }
        catch {
            fputs("\(error)\n", stderr)
            _exit(2)
        }
        return
    }
    let (status, output) = try await spawnCaptureChild(scenario)
    if status != 0 {
        throw CaptureSpecFailure(String(decoding: output, as: UTF8.self) + "\nscenario \(scenario.rawValue) status \(status)")
    }
}

private func spawnCaptureChild(_ scenario: CaptureScenario) async throws -> (Int32, Data) {
    let pipe = Pipe()
    let child = Process()
    child.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
    child.arguments = Array(CommandLine.arguments.dropFirst())
    var environment = ProcessInfo.processInfo.environment
    environment["SCRIBE_CAPTURE_CHILD"] = scenario.rawValue
    child.environment = environment
    child.standardOutput = pipe
    child.standardError = pipe
    try child.run()
    let deadline = Date().addingTimeInterval(30)
    while child.isRunning && Date() < deadline {
        try await Task.sleep(for: .milliseconds(20))
    }
    if child.isRunning {
        child.terminate()
        throw CaptureSpecFailure("scenario \(scenario.rawValue) timed out")
    }
    let output = pipe.fileHandleForReading.readDataToEndOfFile()
    return (Int32(child.terminationStatus), output)
}

func exerciseCaptureScenario(_ scenario: CaptureScenario) async throws {
    guard inventedConsent.allPartiesAgreed else { throw CaptureSpecFailure("missing invented consent") }
    let lock = open("/tmp/scribe-unauthorized-capture-test.lock", O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
    guard lock >= 0, flock(lock, LOCK_EX) == 0 else { throw CaptureSpecFailure("fence lock") }
    defer { _ = flock(lock, LOCK_UN); _ = close(lock) }
    if scenario == .availability {
        try await assertAvailabilityRefused()
        return
    }
    let directory = try nativeDesktopFenceDirectory()
    let coordinator = try NativeCaptureProcessCoordinator(privateDirectory: directory,
        expectedAnchor: try existingFenceAnchor(directory))
    try coordinator.allowCaptureAfterConfirmedRecovery()
    let ticket = coordinator.wireValue
    do {
        _ = try NativeCaptureProcessLease(privateDirectory: directory, expectedAnchor: coordinator.anchor,
            expectedEpoch: coordinator.epoch)
    }
    let source = UnsignedCallerSource()
    let input = Pipe(), output = Pipe()
    let running = Task {
        await DesktopAudioProcess.run(source: source, allowsRenewal: scenario == .renewableZoom,
            input: input.fileHandleForReading, output: output.fileHandleForWriting)
    }
    try input.fileHandleForWriting.write(contentsOf: try commandFrame(scenario, ticket: ticket))
    let started = await source.waitUntilStarted(seconds: 2)
    if started { source.releaseEmission() }
    _ = await source.waitUntilEmitted(seconds: 2)
    if started {
        try input.fileHandleForWriting.write(contentsOf: try commandFrame(.activate))
        try await Task.sleep(for: .milliseconds(200))
    }
    let bytes = try readAvailable(output.fileHandleForReading)
    try input.fileHandleForWriting.close()
    _ = await running.value
    let pcm = pcmPayload(bytes)
    if started || source.emitted || !pcm.isEmpty {
        throw CaptureSpecFailure("unsigned parent captured \(source.selection ?? scenario.rawValue) pcmBytes=\(pcm.count) started=\(started)")
    }
}

private func assertAvailabilityRefused() async throws {
    let output = Pipe()
    let wrote = await DesktopAudioProcess.writeAvailabilityResult(true, output: output.fileHandleForWriting)
    try output.fileHandleForWriting.close()
    let bytes = try readAvailable(output.fileHandleForReading)
    if wrote || !bytes.isEmpty {
        throw CaptureSpecFailure("unsigned parent read availability bytes=\(bytes.count)")
    }
}

private func existingFenceAnchor(_ directory: String) throws -> NativeFenceAnchor? {
    func identity(_ name: String) -> NativeFenceFileIdentity? {
        var info = stat()
        guard stat((directory as NSString).appendingPathComponent(name), &info) == 0 else { return nil }
        return NativeFenceFileIdentity(device: Int64(info.st_dev), inode: UInt64(info.st_ino))
    }
    let coordinator = identity("coordinator.lock")
    let capture = identity("capture.lock")
    switch (coordinator, capture) {
    case (nil, nil): return nil
    case let (coordinator?, capture?):
        return NativeFenceAnchor(coordinator: coordinator, capture: capture)
    default: throw CaptureSpecFailure("partial fence in \(directory)")
    }
}

private enum WireCommand { case activate }

private func commandFrame(_ scenario: CaptureScenario, ticket: [String: Any]) throws -> Data {
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    let run = UUID().uuidString.lowercased()
    let authorization: [String: Any] = ["runId": run, "generation": 1, "expiresAtMilliseconds": now + 60_000,
        "maximumOutputFrames": 16_000, "hardMaximumOutputFrames": 172_800_000]
    let body: [String: Any]
    switch scenario {
    case .microphone:
        body = ["type": "start", "application": "microphone", "processID": 0, "windowID": 0,
            "maximumDurationSeconds": 60, "maximumOutputFrames": 16_000, "processFence": ticket]
    case .chrome, .zoom:
        body = ["type": "start", "application": scenario == .chrome ? "com.google.Chrome" : "us.zoom.xos",
            "processID": 1, "windowID": 1, "maximumDurationSeconds": 60, "maximumOutputFrames": 16_000,
            "processFence": ticket]
    case .renewableZoom:
        body = ["type": "startRenewable", "application": "us.zoom.xos", "processID": 1, "windowID": 1,
            "authorization": authorization, "processFence": ticket]
    case .availability:
        throw CaptureSpecFailure("availability has no capture command")
    }
    return try frame(body)
}

private func commandFrame(_ command: WireCommand) throws -> Data {
    switch command {
    case .activate: return try frame(["type": "activate"])
    }
}

private func frame(_ body: [String: Any]) throws -> Data {
    var payload = Data([1])
    payload.append(try JSONSerialization.data(withJSONObject: body))
    var length = UInt32(payload.count).bigEndian
    var bytes = withUnsafeBytes(of: &length) { Data($0) }
    bytes.append(payload)
    return bytes
}

private func pcmPayload(_ data: Data) -> Data {
    var offset = 0
    var pcm = Data()
    while offset + 4 <= data.count {
        let length = data[offset..<offset + 4].reduce(0) { $0 * 256 + Int($1) }
        guard length >= 1, offset + 4 + length <= data.count else { break }
        if data[offset + 4] == 2 { pcm.append(data[(offset + 5)..<(offset + 4 + length)]) }
        offset += 4 + length
    }
    return pcm
}

private func readAvailable(_ handle: FileHandle) throws -> Data {
    let descriptor = handle.fileDescriptor
    let flags = fcntl(descriptor, F_GETFL)
    guard flags >= 0, fcntl(descriptor, F_SETFL, flags | O_NONBLOCK) == 0 else {
        throw CaptureSpecFailure("output pipe")
    }
    var data = Data()
    let deadline = Date().addingTimeInterval(0.3)
    while Date() < deadline {
        var buffer = [UInt8](repeating: 0, count: 8192)
        let count = buffer.withUnsafeMutableBytes { read(descriptor, $0.baseAddress, $0.count) }
        if count > 0 { data.append(buffer, count: count); continue }
        if count < 0 && errno == EAGAIN { usleep(20_000); continue }
        break
    }
    return data
}

private final class UnsignedCallerSource: DesktopProcessSource, @unchecked Sendable {
    private let lock = NSLock()
    private let gate = EmissionGate()
    private var didStart = false
    private var didEmit = false
    private var selected: String?
    var emitted: Bool { lock.withLock { didEmit } }
    var selection: String? { lock.withLock { selected } }

    func start(selection: MeetingAudioSelection, maximumDurationSeconds: Int, sink: any DesktopAudioSink) async throws {
        lock.withLock { didStart = true; selected = selection.application.rawValue }
        await gate.wait()
        try emit(selection, to: sink)
        lock.withLock { didEmit = true }
    }

    func start(selection: MeetingAudioSelection, authorization: DesktopCaptureAuthorization, sink: any DesktopAudioSink) async throws {
        try await start(selection: selection, maximumDurationSeconds: 60, sink: sink)
    }

    func extend(_ authorization: DesktopCaptureAuthorization) async throws {}
    func stop(mode: DesktopAudioStopMode) async throws {}
    func releaseEmission() { gate.release() }

    func waitUntilStarted(seconds: Double) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if lock.withLock({ didStart }) { return true }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return lock.withLock { didStart }
    }

    func waitUntilEmitted(seconds: Double) async -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if lock.withLock({ didEmit }) { return true }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return lock.withLock { didEmit }
    }

    private func emit(_ selection: MeetingAudioSelection, to sink: any DesktopAudioSink) throws {
        let origin: UInt64 = 1_000_000_000
        for tick in 0..<3 {
            let microphone = try DesktopAudioFrame(channel: .microphone, sampleRate: 16_000, channels: 1,
                hostTimeNanoseconds: origin + UInt64(tick) * 10_000_000, sourceSamplePosition: Int64(tick) * 160,
                samples: Array(repeating: 0.5, count: 160))
            if !sink.receive(microphone) { return }
            guard selection.application != .microphone else { continue }
            let meeting = try DesktopAudioFrame(channel: .systemAudio, sampleRate: 16_000, channels: 1,
                hostTimeNanoseconds: origin + 5_000_000 + UInt64(tick) * 10_000_000,
                sourceSamplePosition: Int64(tick) * 160, samples: Array(repeating: 0.25, count: 160))
            if !sink.receive(meeting) { return }
        }
    }
}

private final class EmissionGate: @unchecked Sendable {
    private let lock = NSLock()
    private var released = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    func release() {
        let pending: [CheckedContinuation<Void, Never>] = lock.withLock {
            released = true
            let pending = waiters
            waiters.removeAll()
            return pending
        }
        pending.forEach { $0.resume() }
    }
    func wait() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            let resumeNow = lock.withLock { () -> Bool in
                if released { return true }
                waiters.append(continuation)
                return false
            }
            if resumeNow { continuation.resume() }
        }
    }
}
