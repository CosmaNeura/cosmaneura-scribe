import CryptoKit
import Foundation

public enum NativeAuthError: String, Error, Sendable {
    case unavailable = "native_auth_unavailable"
    case busy = "native_auth_busy"
    case sessionChanged = "native_auth_session_changed"
    case signInFailed = "native_auth_sign_in_failed"
    case signOutPending = "native_auth_sign_out_pending"
    case tokenUnavailable = "native_auth_token_unavailable"
    case storageUnavailable = "native_auth_storage_unavailable"
}

public struct NativeAuthIdentity: Equatable, Sendable, Codable {
    public let userID: String
    public let sessionID: String
    public let organizationID: String?

    public init(userID: String, sessionID: String, organizationID: String) throws {
        guard Self.valid(userID, prefix: "user_"), Self.valid(sessionID, prefix: "sess_"),
              Self.valid(organizationID, prefix: "org_") else { throw NativeAuthError.unavailable }
        self.userID = userID
        self.sessionID = sessionID
        self.organizationID = organizationID
    }

    public init(coreUserID: String, sessionID: String) throws {
        guard Self.valid(coreUserID, prefix: "user_"), Self.valid(sessionID, prefix: "sess_")
        else { throw NativeAuthError.unavailable }
        self.userID = coreUserID
        self.sessionID = sessionID
        self.organizationID = nil
    }

    public var bridgePayload: [String: Any] {
        if let organizationID {
            return ["userId": userID, "sessionId": sessionID, "organizationId": organizationID]
        }
        return ["userId": userID, "sessionId": sessionID,
                "identityProfile": NativeIdentityProfile.coreStagingPersonal.rawValue]
    }

    private static func valid(_ value: String, prefix: String) -> Bool {
        value.count <= 255 && value.hasPrefix(prefix) && value.count > prefix.count &&
            value.unicodeScalars.allSatisfy { $0.isASCII && (CharacterSet.alphanumerics.contains($0) || $0 == "_") }
    }
}

public struct NativeAuthState: Equatable, Sendable, Codable {
    public enum Phase: String, Sendable, Codable {
        case disabled, loading, signedOut, signingIn, ready, signOutPending, unavailable
    }
    public let phase: Phase
    public let revision: String
    public let identity: NativeAuthIdentity?
    /// Non-secret recovery code for fault screens. Never a token, key, or PHI.
    public let reasonCode: String?

    public init(phase: Phase, revision: String, identity: NativeAuthIdentity?,
                reasonCode: String? = nil) {
        self.phase = phase
        self.revision = revision
        self.identity = identity
        self.reasonCode = reasonCode
    }
}

public enum NativeAuthReasonCode: String, Sendable {
    case signInKeychainWrite = "signin_keychain_write"
    case signInConfigInvalid = "signin_config_invalid"
    case signInBrowserUnopened = "signin_browser_unopened"
    case signInPreCallbackTimeout = "signin_pre_callback_timeout"
    case signInUnfinished = "signin_unfinished"
}

@MainActor public protocol NativeAuthDriver: AnyObject {
    var loaded: Bool { get }
    var identity: NativeAuthIdentity? { get }
    var providerDisplayName: String? { get }
    var providerEmail: String? { get }
    func signIn() async throws
    func freshToken() async throws -> String?
    func signOut() async throws
}

public extension NativeAuthDriver {
    var providerDisplayName: String? { nil }
    var providerEmail: String? { nil }
}

/// Display suggestions only. Never included in identity, token or custody data.
public enum NativeProviderDisplayName {
    public static func valid(_ value: String?) -> String? {
        guard let value, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              value.utf16.count <= 120,
              value.unicodeScalars.allSatisfy({ $0.value >= 32 && $0.value != 127 }) else { return nil }
        return value
    }

    public static func joined(firstName: String?, lastName: String?) -> String? {
        let parts = [firstName, lastName].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return valid(parts.joined(separator: " "))
    }
}

/// A persisted local access block, not a token store. Write before remote logout.
@MainActor public protocol NativeAuthAccessBlock: AnyObject {
    func isBlocked() throws -> Bool
    func setBlocked(_ blocked: Bool) throws
}

/// SDK credentials remain in the native driver. Tokens are never cached here.
@MainActor public final class NativeWorkspaceAuth {
    private let driver: (any NativeAuthDriver)?
    private let accessBlock: (any NativeAuthAccessBlock)?
    private let organizationID: String?
    private let tokenPolicy: NativeTokenPolicy?
    private var phase: NativeAuthState.Phase = .disabled
    private var revision = UUID().uuidString.lowercased()
    private var identity: NativeAuthIdentity?
    // A loaded SDK session alone cannot undo a failed fresh token request.
    // Retain its fence across metadata polls until logout completes or the SDK
    // genuinely presents another session identity; no token is retained here.
    private var failedTokenIdentity: NativeAuthIdentity?
    private var transition: UUID?
    private var pendingSignIns: Set<UUID> = []
    private var pendingSignOuts: Set<UUID> = []
    private var pendingTokens: Set<UUID> = []
    private let initializedAt = ContinuousClock.now
    // Internal overrides support deterministic fault tests; callers cannot grant
    // longer waits through native configuration or renderer options.
    // Ten minutes covers emailed one-time codes without background-time tricks.
    var signInTimeout: Duration = .seconds(600)
    var networkTimeout: Duration = .seconds(30)
    private var storageFailed = false
    private var reasonCode: String?
    public var onChange: (@MainActor (NativeAuthState) -> Void)?

    public init(
        enabled: Bool, organizationID: String?, tokenPolicy: NativeTokenPolicy? = nil,
        driver: @MainActor () throws -> any NativeAuthDriver,
        accessBlock: @MainActor () throws -> any NativeAuthAccessBlock
    ) {
        self.organizationID = organizationID
        self.tokenPolicy = tokenPolicy
        guard enabled else { self.driver = nil; self.accessBlock = nil; return }
        guard tokenPolicy != nil else {
            self.driver = nil; self.accessBlock = nil; self.phase = .unavailable; return
        }
        guard (organizationID == nil) == (tokenPolicy?.identityProfile.isPersonalSession == true) else {
            self.driver = nil; self.accessBlock = nil; self.phase = .unavailable; return
        }
        do {
            let block = try accessBlock()
            // Read durable state before constructing an SDK which may restore a session.
            let blocked = try block.isBlocked()
            let nativeDriver = try driver()
            self.accessBlock = block
            self.driver = nativeDriver
            self.phase = blocked ? .signOutPending : .loading
        } catch {
            self.driver = nil
            self.accessBlock = nil
            self.phase = .unavailable
        }
    }

    public func state() -> NativeAuthState {
        guard !storageFailed else { return snapshot() }
        guard transition == nil else { return snapshot() }
        guard let driver else { return snapshot() }
        do {
            if try blocked() {
                try recoverOrphanAccessBlock(driver: driver)
            } else if !driver.loaded {
                change(initializedAt.duration(to: .now) >= networkTimeout ? .unavailable : .loading)
            } else if let current = driver.identity, current.organizationID == organizationID {
                if current == failedTokenIdentity {
                    change(.unavailable)
                } else {
                    failedTokenIdentity = nil
                    change(.ready, identity: current)
                }
            } else {
                change(.signedOut)
            }
        } catch { change(.unavailable) }
        return snapshot()
    }

    /// Synchronous metadata from the loaded SDK, scoped to this ready revision.
    /// Missing/invalid names do not change authorization or request a token.
    public func providerDisplayName(expectedRevision: String) -> String? {
        let before = state()
        guard before.phase == .ready, before.revision == expectedRevision,
              let expected = before.identity, let driver, driver.loaded else { return nil }
        let name = NativeProviderDisplayName.valid(driver.providerDisplayName)
        let after = state()
        guard after.phase == .ready, after.revision == expectedRevision,
              after.identity == expected, driver.identity == expected else { return nil }
        return name
    }

    /// Synchronous account email for hand-off screens only. Never an auth grant.
    public func providerEmail(expectedRevision: String) -> String? {
        let before = state()
        guard before.phase == .ready, before.revision == expectedRevision,
              let expected = before.identity, let driver, driver.loaded else { return nil }
        guard let email = driver.providerEmail?.trimmingCharacters(in: .whitespacesAndNewlines),
              email.count >= 3, email.count <= 320, email.contains("@") else { return nil }
        let after = state()
        guard after.phase == .ready, after.revision == expectedRevision,
              after.identity == expected, driver.identity == expected else { return nil }
        return email
    }

    /// Stable device-custody namespace, never a credential or capture grant.
    /// A new SDK session for the same account must reopen its existing keys.
    /// Environment, identity profile and account changes must isolate them.
    public func recordingAccountDigest(expectedRevision: String) throws -> String {
        let current = state()
        guard current.phase == .ready, current.revision == expectedRevision,
              let identity = current.identity, let policy = tokenPolicy else {
            throw NativeAuthError.sessionChanged
        }
        let data = try JSONSerialization.data(withJSONObject: [
            "purpose": "scribe-native-recording-account-v1",
            "issuer": policy.issuer,
            "audience": policy.audience as Any? ?? NSNull(),
            "profile": policy.identityProfile.rawValue,
            "authorizedParty": policy.authorizedParty,
            "user": identity.userID,
            "organization": identity.organizationID as Any? ?? NSNull(),
        ], options: [.sortedKeys, .withoutEscapingSlashes])
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    public func signIn() async throws -> NativeAuthState {
        guard transition == nil, pendingSignIns.isEmpty, pendingSignOuts.isEmpty else { throw NativeAuthError.busy }
        guard !storageFailed, let driver else {
            finishSignInFailure(.signInConfigInvalid, phase: .unavailable)
            throw NativeAuthError.unavailable
        }
        let operation = UUID()
        transition = operation
        pendingSignIns.insert(operation)
        reasonCode = nil
        change(.signingIn)
        defer { if transition == operation { transition = nil } }
        var heldBlock = false
        var previouslyBlocked = false
        let progress = SignInProgress()
        var classified: NativeAuthReasonCode?
        do {
            previouslyBlocked = try blocked()
            // Hold the durable block only while the hosted SDK call is in flight.
            // Crash mid-flight stays blocked; launch recovery clears orphan blocks.
            do {
                try block(true)
            } catch {
                classified = .signInKeychainWrite
                throw NativeAuthError.storageUnavailable
            }
            heldBlock = true
            try await runSignIn(
                operation: operation, driver: driver, previouslyBlocked: previouslyBlocked,
                progress: progress)
            try Task.checkCancellation()
            guard transition == operation, let current = driver.identity,
                  current.organizationID == organizationID,
                  current != failedTokenIdentity else { throw NativeAuthError.sessionChanged }
            try block(false)
            heldBlock = false
            failedTokenIdentity = nil
            reasonCode = nil
            change(.ready, identity: current)
            return snapshot()
        } catch {
            pendingSignIns.remove(operation)
            abandonMutation(operation)
            let hasIdentity = scopedIdentity(driver) != nil
            let code = classified ?? Self.classifySignInFailure(
                error, enteredHostedAuth: progress.enteredHostedAuth,
                abandonment: progress.abandonment)
            if heldBlock {
                // Clear only for genuine pre-Clerk faults with no prior session.
                // Mid-Clerk / unfinished failures and any prior block keep the
                // fence so an unconfirmed logout cannot be reopened by state().
                if !previouslyBlocked && !hasIdentity && Self.isPreClerkReason(code) {
                    try? block(false)
                    failedTokenIdentity = nil
                    finishSignInFailure(code, phase: .signedOut)
                } else if !storageFailed {
                    finishSignInFailure(code, phase: .signOutPending)
                }
            } else {
                finishSignInFailure(code, phase: .signedOut)
            }
            throw NativeAuthError.signInFailed
        }
    }

    public func token(expectedRevision: String, nativeSessionWithoutOrigin: Bool = false) async throws -> String {
        try await requestToken(expectedRevision: expectedRevision,
            nativeSessionWithoutOrigin: nativeSessionWithoutOrigin, speculative: false)
    }

    /// Optional visit-opening preparation. Failure cannot turn a ready idle
    /// workspace into an error; ordinary Start still performs its fresh request.
    /// The caller owns a bounded, native-only one-use ticket, not an access grant.
    public func prepareToken(expectedRevision: String) async throws -> String {
        try await requestToken(expectedRevision: expectedRevision,
            nativeSessionWithoutOrigin: true, speculative: true)
    }

    private func requestToken(expectedRevision: String, nativeSessionWithoutOrigin: Bool,
                              speculative: Bool) async throws -> String {
        let before = state()
        guard before.phase == .ready, before.revision == expectedRevision,
              let expected = before.identity, let driver, let tokenPolicy else {
            throw NativeAuthError.sessionChanged
        }
        // Bound abandoned token tasks if an SDK transport never settles.
        guard pendingTokens.count < 8 else { throw NativeAuthError.tokenUnavailable }
        let operation = UUID()
        pendingTokens.insert(operation)
        do {
            let token = try await NativeAuthAwait<String?>().run(
                timeout: speculative ? min(networkTimeout, .seconds(5)) : networkTimeout,
                onAbandon: { reason in
                    if !speculative, reason == .timedOut {
                        self.failToken(identity: expected, expectedRevision: expectedRevision)
                    }
                }) {
                defer { self.pendingTokens.remove(operation) }
                var lastError: (any Error)?
                for attempt in 0..<3 {
                    try Task.checkCancellation()
                    do {
                        if let token = try await driver.freshToken() { return token }
                        lastError = NativeAuthError.tokenUnavailable
                    } catch {
                        lastError = error
                    }
                    if attempt == 2 { break }
                    // Quiet credential-refresh retries before fencing the session.
                    try await Task.sleep(for: .milliseconds(250 * (1 << attempt)))
                }
                throw lastError ?? NativeAuthError.tokenUnavailable
            }
            try Task.checkCancellation()
            guard transition == nil, revision == expectedRevision,
                  driver.identity == expected, !(try blocked()) else {
                throw NativeAuthError.sessionChanged
            }
            guard let token else { throw NativeAuthError.tokenUnavailable }
            try tokenPolicy.validate(token, identity: expected, nativeSessionWithoutOrigin: nativeSessionWithoutOrigin)
            return token
        } catch {
            // An intentional request cancellation abandons only that request.
            // Timeout already fences through onAbandon, including a race with
            // later caller cancellation; actual mint/validation errors fence here.
            if !speculative, !Task.isCancelled {
                failToken(identity: expected, expectedRevision: expectedRevision)
            }
            throw NativeAuthError.tokenUnavailable
        }
    }

    private func failToken(identity: NativeAuthIdentity, expectedRevision: String) {
        // A late request must not fence a newer account, session or logout.
        guard revision == expectedRevision else { return }
        failedTokenIdentity = identity
        change(.unavailable)
    }

    public func signOut() async throws -> NativeAuthState {
        guard !storageFailed, let driver else { throw NativeAuthError.unavailable }
        guard pendingSignOuts.isEmpty, transition == nil || phase == .signingIn else { throw NativeAuthError.busy }
        // Immediately fence a concurrent hosted flow or token, before any await.
        let operation = UUID()
        transition = operation
        pendingSignOuts.insert(operation)
        change(.signOutPending)
        defer { if transition == operation { transition = nil } }
        var launched = false
        do {
            try block(true)
            launched = true
            try await NativeAuthAwait<Void>().run(timeout: networkTimeout,
                onAbandon: { _ in self.abandonMutation(operation) }) {
                defer { self.pendingSignOuts.remove(operation) }
                try Task.checkCancellation()
                try await driver.signOut()
            }
            try Task.checkCancellation()
            guard transition == operation, driver.identity == nil, pendingSignIns.isEmpty else {
                throw NativeAuthError.signOutPending
            }
            try block(false)
            failedTokenIdentity = nil
            change(.signedOut)
            return snapshot()
        } catch {
            // Keep the durable block and a safe UI even if logout's response is lost.
            if !launched { pendingSignOuts.remove(operation) }
            abandonMutation(operation)
            // Start over / stranded recovery: no usable identity means local clear
            // is enough even when the networked Clerk sign-out failed.
            if scopedIdentity(driver) == nil {
                do {
                    try block(false)
                    failedTokenIdentity = nil
                    change(.signedOut)
                    return snapshot()
                } catch {
                    if !storageFailed { change(.signOutPending) }
                }
            } else if !storageFailed {
                change(.signOutPending)
            }
            throw NativeAuthError.signOutPending
        }
    }

    /// Validate one native-only initial-window ticket without minting. This is
    /// never used for source/audio, content reads, upload or recovery.
    public func validateInitialWindowToken(_ token: String, expectedRevision: String) throws -> Date {
        let before = state()
        guard before.phase == .ready, before.revision == expectedRevision,
              transition == nil, let expected = before.identity, let driver, let tokenPolicy,
              driver.identity == expected, !(try blocked()) else { throw NativeAuthError.sessionChanged }
        return try tokenPolicy.initialWindowExpiration(token, identity: expected)
    }

    private final class SignInProgress {
        var enteredHostedAuth = false
        var abandonment: NativeAuthAbandonment?
    }

    private func runSignIn(
        operation: UUID, driver: any NativeAuthDriver, previouslyBlocked: Bool,
        progress: SignInProgress
    ) async throws {
        var attempt = 0
        while true {
            attempt += 1
            do {
                try await NativeAuthAwait<Void>().run(timeout: signInTimeout,
                    onAbandon: { reason in
                        progress.abandonment = reason
                        self.abandonMutation(operation)
                    }) {
                    // Keep the guard until the actual SDK call ends, even if its
                    // caller has already timed out. Late sign-in cannot undo logout.
                    defer { self.pendingSignIns.remove(operation) }
                    try Task.checkCancellation()
                    if previouslyBlocked { try await driver.signOut() }
                    try Task.checkCancellation()
                    guard self.transition == operation else { throw NativeAuthError.sessionChanged }
                    progress.enteredHostedAuth = true
                    try await driver.signIn()
                }
                return
            } catch {
                // One retry only when ClerkKit surfaces a detectable hosted-auth
                // generation / foreground-refresh guard failure.
                if attempt == 1, transition == operation, Self.retriableHostedAuthFailure(error) {
                    pendingSignIns.insert(operation)
                    progress.abandonment = nil
                    continue
                }
                throw error
            }
        }
    }

    private static func retriableHostedAuthFailure(_ error: Error) -> Bool {
        if error is CancellationError { return false }
        if error as? NativeAuthError != nil { return false }
        let text = String(describing: error).lowercased()
        return text.contains("generation")
            || text.contains("foreground")
            || text.contains("not_in_foreground")
            || text.contains("appnotactive")
    }

    private static func classifySignInFailure(
        _ error: Error, enteredHostedAuth: Bool, abandonment: NativeAuthAbandonment?
    ) -> NativeAuthReasonCode {
        if let auth = error as? NativeAuthError {
            if auth == .storageUnavailable { return .signInKeychainWrite }
            if auth == .unavailable { return .signInConfigInvalid }
        }
        if abandonment != nil || error is CancellationError {
            return .signInPreCallbackTimeout
        }
        let text = String(describing: error).lowercased()
        if text.contains("keychain") || text.contains("errsec") || text.contains("storage") {
            return .signInKeychainWrite
        }
        if text.contains("publishable") || text.contains("frontendorigin")
            || text.contains("configuration") || text.contains("invalid url")
            || text.contains("redirect") && text.contains("invalid") {
            return .signInConfigInvalid
        }
        if !enteredHostedAuth {
            return .signInConfigInvalid
        }
        if text.contains("aswebauthentication") || text.contains("presentation")
            || text.contains("browser") || text.contains("not currently frontmost")
            || text.contains("failed to start") || text.contains("cannot be shown")
            || text.contains("auth session") {
            return .signInBrowserUnopened
        }
        return .signInUnfinished
    }

    private static func isPreClerkReason(_ code: NativeAuthReasonCode) -> Bool {
        switch code {
        case .signInKeychainWrite, .signInConfigInvalid, .signInBrowserUnopened,
             .signInPreCallbackTimeout:
            return true
        case .signInUnfinished:
            return false
        }
    }

    private func finishSignInFailure(_ code: NativeAuthReasonCode, phase next: NativeAuthState.Phase) {
        reasonCode = code.rawValue
        phase = next
        identity = nil
        revision = UUID().uuidString.lowercased()
        onChange?(snapshot())
    }

    private func recoverOrphanAccessBlock(driver: any NativeAuthDriver) throws {
        if let current = scopedIdentity(driver) {
            _ = current
            change(.signOutPending)
            return
        }
        if !driver.loaded {
            // Keep the durable fence while offline. Clearing on load timeout
            // would let a later driver restore silently reopen the old session.
            change(.signOutPending)
            return
        }
        // Install already stuck with a block and no identity recovers here.
        try block(false)
        failedTokenIdentity = nil
        change(.signedOut)
    }

    private func scopedIdentity(_ driver: any NativeAuthDriver) -> NativeAuthIdentity? {
        guard let current = driver.identity, current.organizationID == organizationID else { return nil }
        return current
    }

    private func abandonMutation(_ operation: UUID) {
        guard transition == operation else { return }
        transition = nil
        // Bound in-memory guards: a hung SDK call must not block retries for the
        // rest of the process. Late completion still fails the transition check.
        pendingSignIns.remove(operation)
        pendingSignOuts.remove(operation)
    }

    private func snapshot() -> NativeAuthState {
        NativeAuthState(phase: phase, revision: revision, identity: identity, reasonCode: reasonCode)
    }

    private func blocked() throws -> Bool {
        guard let accessBlock, !storageFailed else { throw NativeAuthError.storageUnavailable }
        do { return try accessBlock.isBlocked() }
        catch {
            storageFailed = true
            change(.unavailable)
            throw NativeAuthError.storageUnavailable
        }
    }

    private func block(_ blocked: Bool) throws {
        guard let accessBlock, !storageFailed else { throw NativeAuthError.storageUnavailable }
        do { try accessBlock.setBlocked(blocked) }
        catch {
            storageFailed = true
            change(.unavailable)
            throw NativeAuthError.storageUnavailable
        }
    }

    private func change(_ next: NativeAuthState.Phase, identity nextIdentity: NativeAuthIdentity? = nil) {
        if next == .ready { reasonCode = nil }
        guard phase != next || identity != nextIdentity else { return }
        phase = next
        identity = nextIdentity
        revision = UUID().uuidString.lowercased()
        onChange?(snapshot())
    }
}
