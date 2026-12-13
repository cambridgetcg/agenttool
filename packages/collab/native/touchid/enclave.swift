// Real macOS Secure Enclave P-256 signing key protected by Touch ID (.userPresence).
// Compiled ONLY into the production `agenttool-touchid` binary; test builds compile
// `softkeys.swift` instead so automated tests never touch the Secure Enclave.
import CryptoKit
import Foundation
import LocalAuthentication
import Security

let keyBackendKind = "secure-enclave"

func backendAvailable() -> Bool {
    return SecureEnclave.isAvailable
}

private func errorChain(_ error: Error) -> [(String, Int)] {
    var out: [(String, Int)] = []
    var current: NSError? = error as NSError
    while let ns = current, out.count < 8 {
        out.append((ns.domain, ns.code))
        current = ns.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return out
}

private func meansInteractionNeeded(_ error: Error) -> Bool {
    return errorChain(error).contains { domain, code in
        code == LAError.notInteractive.rawValue
            || (domain == NSOSStatusErrorDomain && code == Int(errSecInteractionNotAllowed))
            || (domain == "CryptoTokenKit" && code == -9)
    }
}

private func meansPersonRefused(_ error: Error) -> Bool {
    let laCodes: Set<Int> = [
        LAError.userCancel.rawValue,
        LAError.systemCancel.rawValue,
        LAError.appCancel.rawValue,
        LAError.authenticationFailed.rawValue,
        LAError.userFallback.rawValue,
    ]
    return errorChain(error).contains { domain, code in
        (domain == LAErrorDomain && laCodes.contains(code))
            || (domain == NSOSStatusErrorDomain && (code == Int(errSecUserCanceled) || code == Int(errSecAuthFailed)))
    }
}

/// Create a new hardware-bound Secure Enclave P-256 key requiring Touch ID / user presence.
func createBackendKey() throws -> (keyData: Data, spkiDer: Data) {
    guard SecureEnclave.isAvailable else {
        throw TouchIdError.unavailable("This Mac has no Secure Enclave")
    }
    var cfErr: Unmanaged<CFError>?
    guard let accessControl = SecAccessControlCreateWithFlags(
        nil,
        kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        [.privateKeyUsage, .userPresence],
        &cfErr
    ) else {
        let detail = cfErr?.takeRetainedValue().localizedDescription ?? "unknown"
        throw TouchIdError.failed("Could not create Secure Enclave access control: \(detail)")
    }
    let quiet = LAContext()
    quiet.interactionNotAllowed = true
    let key: SecureEnclave.P256.Signing.PrivateKey
    do {
        key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: accessControl, authenticationContext: quiet)
    } catch {
        throw TouchIdError.failed("Could not generate Secure Enclave key: \(error.localizedDescription)")
    }
    return (key.dataRepresentation, key.publicKey.derRepresentation)
}

/// Refuse to sign if the stored key signs silently without asking macOS for user presence.
func assertBackendNeedsPerson(keyData: Data, expectedSpkiDer: Data) throws {
    let quiet = LAContext()
    quiet.interactionNotAllowed = true
    let key: SecureEnclave.P256.Signing.PrivateKey
    do {
        key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: keyData, authenticationContext: quiet)
    } catch {
        throw TouchIdError.failed("Could not load Secure Enclave key: \(error.localizedDescription)")
    }
    guard key.publicKey.derRepresentation == expectedSpkiDer else {
        throw TouchIdError.failed("Stored Secure Enclave key does not match public_key_spki")
    }
    do {
        _ = try key.signature(for: Data("agenttool-touchid-probe".utf8))
    } catch {
        if meansInteractionNeeded(error) { return }
        throw TouchIdError.failed("Secure Enclave self-check failed: \(error.localizedDescription)")
    }
    throw TouchIdError.failed("Refusing to use a key that signs without Touch ID / user presence")
}

/// Sign `payload` (ECDSA-SHA256 DER) inside the Secure Enclave after macOS confirms the person.
func signWithBackend(keyData: Data, expectedSpkiDer: Data, payload: Data, reason: String) throws -> Data {
    try assertBackendNeedsPerson(keyData: keyData, expectedSpkiDer: expectedSpkiDer)
    let ctx = LAContext()
    ctx.localizedReason = reason
    let key: SecureEnclave.P256.Signing.PrivateKey
    do {
        key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: keyData, authenticationContext: ctx)
    } catch {
        throw TouchIdError.failed("Could not load Secure Enclave key: \(error.localizedDescription)")
    }
    guard key.publicKey.derRepresentation == expectedSpkiDer else {
        throw TouchIdError.failed("Stored Secure Enclave key does not match public_key_spki")
    }
    do {
        let sig = try key.signature(for: payload)
        return sig.derRepresentation
    } catch {
        if meansPersonRefused(error) {
            throw TouchIdError.cancelled("Touch ID was cancelled or did not verify (\(error.localizedDescription))")
        }
        throw TouchIdError.failed("Secure Enclave signing failed: \(error.localizedDescription)")
    }
}
