// Software P-256 CryptoKit backend compiled ONLY into `agenttool-touchid-test`
// so automated unit & integration tests exercise real ES256 WebAuthn assertions
// without touching macOS's Secure Enclave or popping interactive Touch ID dialogs.
import CryptoKit
import Foundation

let keyBackendKind = "software-test"

func backendAvailable() -> Bool {
    return true
}

func createBackendKey() throws -> (keyData: Data, spkiDer: Data) {
    let key = P256.Signing.PrivateKey()
    return (key.rawRepresentation, key.publicKey.derRepresentation)
}

func assertBackendNeedsPerson(keyData: Data, expectedSpkiDer: Data) throws {
    let key: P256.Signing.PrivateKey
    do {
        key = try P256.Signing.PrivateKey(rawRepresentation: keyData)
    } catch {
        throw TouchIdError.failed("Could not load test P-256 key: \(error.localizedDescription)")
    }
    guard key.publicKey.derRepresentation == expectedSpkiDer else {
        throw TouchIdError.failed("Stored test key does not match public_key_spki")
    }
}

func signWithBackend(keyData: Data, expectedSpkiDer: Data, payload: Data, reason: String) throws -> Data {
    try assertBackendNeedsPerson(keyData: keyData, expectedSpkiDer: expectedSpkiDer)
    if ProcessInfo.processInfo.environment["AGENTOOL_TOUCHID_TEST_CANCEL"] == "1" {
        throw TouchIdError.cancelled("Simulated Touch ID cancel in test")
    }
    if let reasonFile = ProcessInfo.processInfo.environment["AGENTOOL_TOUCHID_TEST_REASON_FILE"], !reasonFile.isEmpty {
        try? reason.write(toFile: reasonFile, atomically: true, encoding: .utf8)
    }
    let key = try P256.Signing.PrivateKey(rawRepresentation: keyData)
    let sig = try key.signature(for: payload)
    return sig.derRepresentation
}
