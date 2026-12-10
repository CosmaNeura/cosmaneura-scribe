import Foundation
import XCTest

@testable import CosmasNativeAuth

@MainActor final class NativeWorkspaceAuthRecoveryTests: XCTestCase {
  private final class MemoryBlock: NativeAuthAccessBlock {
    var blocked = false
    var failWrite = false
    func isBlocked() throws -> Bool { blocked }
    func setBlocked(_ blocked: Bool) throws {
      if failWrite { throw NativeAuthError.storageUnavailable }
      self.blocked = blocked
    }
  }

  private struct BrowserPresentationError: Error, CustomStringConvertible {
    var description: String { "ASWebAuthenticationSession failed to start presentation" }
  }

  private final class FakeDriver: NativeAuthDriver {
    var loaded = true
    var identity: NativeAuthIdentity?
    var signInError: (any Error)?
    var signOutError: (any Error)?
    var hangSignIn = false
    var hangSignOut = false
    var signInCalls = 0
    var tokenCalls = 0
    var failFirstSignInWith: (any Error)?
    private var signInContinuations: [CheckedContinuation<Void, any Error>] = []
    private var signOutContinuations: [CheckedContinuation<Void, any Error>] = []

    func completeHungSignIn(with identity: NativeAuthIdentity? = nil) {
      let waiting = signInContinuations
      signInContinuations.removeAll()
      self.identity = identity
      waiting.forEach { $0.resume() }
    }

    func completeHungSignOut() {
      let waiting = signOutContinuations
      signOutContinuations.removeAll()
      identity = nil
      waiting.forEach { $0.resume() }
    }

    func signIn() async throws {
      signInCalls += 1
      if hangSignIn {
        try await withCheckedThrowingContinuation { continuation in
          signInContinuations.append(continuation)
        }
        return
      }
      if let failFirstSignInWith, signInCalls == 1 {
        throw failFirstSignInWith
      }
      if let signInError { throw signInError }
      identity = try NativeAuthIdentity(coreUserID: "user_fixture1", sessionID: "sess_fixture1")
    }

    func freshToken() async throws -> String? {
      tokenCalls += 1
      return nil
    }

    func signOut() async throws {
      if hangSignOut {
        try await withCheckedThrowingContinuation { continuation in
          signOutContinuations.append(continuation)
        }
        return
      }
      if let signOutError { throw signOutError }
      identity = nil
    }
  }

  private struct RetriableHostedAuthError: Error, CustomStringConvertible {
    var description: String { "clerkkit generation foreground refresh guard" }
  }

  private struct UnfinishedHostedAuthError: Error, CustomStringConvertible {
    var description: String { "hosted clerk callback returned unfinished session" }
  }

  private func policy() throws -> NativeTokenPolicy {
    try NativeTokenPolicy(
      issuer: "https://resolved-emu-53.clerk.accounts.dev",
      audience: nil,
      identityProfile: .coreStagingPersonal
    )
  }

  private func makeAuth(driver: FakeDriver, block: MemoryBlock) throws -> NativeWorkspaceAuth {
    try NativeWorkspaceAuth(
      enabled: true,
      organizationID: nil,
      tokenPolicy: policy(),
      driver: { driver },
      accessBlock: { block }
    )
  }

  func testCancelledSignInWithoutPriorBlockEndsSignedOutAndClearsBlock() async throws {
    let driver = FakeDriver()
    driver.signInError = CancellationError()
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    XCTAssertEqual(auth.state().phase, .signedOut)
    do {
      _ = try await auth.signIn()
      XCTFail("expected sign-in failure")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signInFailed)
    }
    XCTAssertFalse(block.blocked)
    XCTAssertEqual(auth.state().phase, .signedOut)
  }

  func testTimedOutSignInWithoutPriorBlockEndsSignedOut() async throws {
    let driver = FakeDriver()
    driver.hangSignIn = true
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    auth.signInTimeout = .milliseconds(20)
    do {
      _ = try await auth.signIn()
      XCTFail("expected timeout")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signInFailed)
    }
    XCTAssertFalse(block.blocked)
    XCTAssertEqual(auth.state().phase, .signedOut)
    driver.completeHungSignIn(
      with: try NativeAuthIdentity(coreUserID: "user_late1", sessionID: "sess_late1")
    )
    await Task.yield()
    XCTAssertEqual(auth.state().phase, .signedOut)
  }

  func testSignInTimeoutIsAtLeastTenMinutesByDefault() throws {
    let auth = try makeAuth(driver: FakeDriver(), block: MemoryBlock())
    XCTAssertGreaterThanOrEqual(auth.signInTimeout, .seconds(600))
  }

  func testOfflineSignOutWithoutIdentityClearsBlockAsStartOver() async throws {
    let driver = FakeDriver()
    driver.identity = nil
    driver.signOutError = URLError(.notConnectedToInternet)
    let block = MemoryBlock()
    block.blocked = true
    let auth = try makeAuth(driver: driver, block: block)
    let state = try await auth.signOut()
    XCTAssertEqual(state.phase, .signedOut)
    XCTAssertFalse(block.blocked)
  }

  func testHungSignOutIsAbandonedSoRetryCanStartOver() async throws {
    let driver = FakeDriver()
    driver.identity = try NativeAuthIdentity(coreUserID: "user_fixture1", sessionID: "sess_fixture1")
    driver.hangSignOut = true
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    auth.networkTimeout = .milliseconds(20)
    do {
      _ = try await auth.signOut()
      XCTFail("expected sign-out pending failure")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signOutPending)
    }
    driver.identity = nil
    let recovered = try await auth.signOut()
    XCTAssertEqual(recovered.phase, .signedOut)
    XCTAssertFalse(block.blocked)
    driver.completeHungSignOut()
  }

  func testRelaunchWhileBlockedWithNoIdentityRecoversOnStatePoll() throws {
    let driver = FakeDriver()
    driver.identity = nil
    let block = MemoryBlock()
    block.blocked = true
    let auth = try makeAuth(driver: driver, block: block)
    XCTAssertEqual(auth.state().phase, .signedOut)
    XCTAssertFalse(block.blocked)
  }

  func testRetriableHostedAuthFailureIsRetriedOnce() async throws {
    let driver = FakeDriver()
    driver.failFirstSignInWith = RetriableHostedAuthError()
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    let state = try await auth.signIn()
    XCTAssertEqual(state.phase, .ready)
    XCTAssertEqual(driver.signInCalls, 2)
    XCTAssertFalse(block.blocked)
  }

  func testKeychainWriteFailureUsesSigninKeychainWriteReason() async throws {
    let driver = FakeDriver()
    let block = MemoryBlock()
    block.failWrite = true
    let auth = try makeAuth(driver: driver, block: block)
    do {
      _ = try await auth.signIn()
      XCTFail("expected keychain failure")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signInFailed)
    }
    let state = auth.state()
    XCTAssertEqual(state.phase, .signedOut)
    XCTAssertEqual(state.reasonCode, NativeAuthReasonCode.signInKeychainWrite.rawValue)
  }

  func testMissingDriverUsesSigninConfigInvalidReason() async throws {
    let auth = NativeWorkspaceAuth(
      enabled: true,
      organizationID: nil,
      tokenPolicy: try policy(),
      driver: { throw NativeAuthError.unavailable },
      accessBlock: { MemoryBlock() }
    )
    do {
      _ = try await auth.signIn()
      XCTFail("expected config failure")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .unavailable)
    }
    XCTAssertEqual(auth.state().reasonCode, NativeAuthReasonCode.signInConfigInvalid.rawValue)
  }

  func testBrowserPresentationFailureUsesSigninBrowserUnopenedReason() async throws {
    let driver = FakeDriver()
    driver.signInError = BrowserPresentationError()
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    do {
      _ = try await auth.signIn()
      XCTFail("expected browser failure")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signInFailed)
    }
    let state = auth.state()
    XCTAssertEqual(state.phase, .signedOut)
    XCTAssertEqual(state.reasonCode, NativeAuthReasonCode.signInBrowserUnopened.rawValue)
    XCTAssertFalse(block.blocked)
  }

  func testTimeoutBeforeCallbackUsesSigninPreCallbackTimeoutReason() async throws {
    let driver = FakeDriver()
    driver.hangSignIn = true
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    auth.signInTimeout = .milliseconds(20)
    do {
      _ = try await auth.signIn()
      XCTFail("expected timeout")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signInFailed)
    }
    let state = auth.state()
    XCTAssertEqual(state.phase, .signedOut)
    XCTAssertEqual(state.reasonCode, NativeAuthReasonCode.signInPreCallbackTimeout.rawValue)
    XCTAssertFalse(block.blocked)
    driver.completeHungSignIn()
  }

  func testNonPreClerkFailureAfterPriorSessionKeepsBlockOffOldWorkspace() async throws {
    let prior = try NativeAuthIdentity(coreUserID: "user_fixture1", sessionID: "sess_fixture1")
    let driver = FakeDriver()
    driver.identity = prior
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    XCTAssertEqual(auth.state().phase, .ready)

    driver.signOutError = URLError(.notConnectedToInternet)
    do {
      _ = try await auth.signOut()
      XCTFail("expected unconfirmed sign-out")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signOutPending)
    }
    XCTAssertTrue(block.blocked)
    XCTAssertEqual(auth.state().phase, .signOutPending)

    driver.signOutError = nil
    driver.signInError = UnfinishedHostedAuthError()
    do {
      _ = try await auth.signIn()
      XCTFail("expected unfinished hosted sign-in failure")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signInFailed)
    }
    XCTAssertTrue(block.blocked)
    let failed = auth.state()
    XCTAssertEqual(failed.phase, .signOutPending)
    XCTAssertEqual(failed.reasonCode, NativeAuthReasonCode.signInUnfinished.rawValue)
    XCTAssertNil(failed.identity)

    driver.identity = prior
    let polled = auth.state()
    XCTAssertTrue(block.blocked)
    XCTAssertEqual(polled.phase, .signOutPending)
    XCTAssertNil(polled.identity)
  }

  func testOfflineSignOutFailureThenRelaunchNeverRestoresOldWorkspace() async throws {
    let prior = try NativeAuthIdentity(coreUserID: "user_fixture1", sessionID: "sess_fixture1")
    let driver = FakeDriver()
    driver.identity = prior
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    XCTAssertEqual(auth.state().phase, .ready)

    driver.signOutError = URLError(.notConnectedToInternet)
    do {
      _ = try await auth.signOut()
      XCTFail("expected unconfirmed sign-out")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .signOutPending)
    }
    XCTAssertTrue(block.blocked)

    // Relaunch offline: durable block still set, driver not yet loaded.
    let relaunch = FakeDriver()
    relaunch.loaded = false
    relaunch.identity = prior
    let restarted = try makeAuth(driver: relaunch, block: block)
    restarted.networkTimeout = .milliseconds(5)
    XCTAssertEqual(restarted.state().phase, .signOutPending)
    XCTAssertTrue(block.blocked)

    try await Task.sleep(nanoseconds: 20_000_000)
    let stillFenced = restarted.state()
    XCTAssertTrue(block.blocked)
    XCTAssertEqual(stillFenced.phase, .signOutPending)
    XCTAssertNil(stillFenced.identity)

    // Connectivity returns with the prior SDK session — still must not reopen it.
    relaunch.loaded = true
    let afterLoad = restarted.state()
    XCTAssertTrue(block.blocked)
    XCTAssertEqual(afterLoad.phase, .signOutPending)
    XCTAssertNil(afterLoad.identity)
  }

  /// Linux CI cannot run this XCTest; it is for local/macOS Xcode coverage of CTO-52b item 2.
  func testCredentialRefreshRetriesQuietlyBeforeUnavailableFence() async throws {
    let driver = FakeDriver()
    driver.identity = try NativeAuthIdentity(coreUserID: "user_fixture1", sessionID: "sess_fixture1")
    let block = MemoryBlock()
    let auth = try makeAuth(driver: driver, block: block)
    auth.networkTimeout = .seconds(5)
    _ = auth.state()
    XCTAssertEqual(auth.state().phase, .ready)
    let revision = auth.state().revision
    do {
      _ = try await auth.token(expectedRevision: revision)
      XCTFail("expected token failure after quiet retries")
    } catch {
      XCTAssertEqual(error as? NativeAuthError, .tokenUnavailable)
    }
    XCTAssertEqual(driver.tokenCalls, 3)
    XCTAssertEqual(auth.state().phase, .unavailable)
  }
}
