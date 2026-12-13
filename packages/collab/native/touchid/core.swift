// agenttool-touchid — Native macOS Secure Enclave Touch ID signer for the
// Collab person desk. Produces standard WebAuthn-shaped ES256 (P-256)
// assertions verifiable by `verifyPasskeyAssertion` without browser passkey UI.
import CryptoKit
import Foundation

enum TouchIdError: Error {
    case usage(String)
    case unavailable(String)
    case cancelled(String)
    case keyExists(String)
    case keyMissing(String)
    case failed(String)

    var code: String {
        switch self {
        case .usage: return "usage_error"
        case .unavailable: return "touchid_unavailable"
        case .cancelled: return "touchid_cancelled"
        case .keyExists: return "touchid_key_exists"
        case .keyMissing: return "touchid_key_missing"
        case .failed: return "touchid_failed"
        }
    }

    var exitCode: Int32 {
        switch self {
        case .cancelled: return 3
        case .usage: return 2
        default: return 1
        }
    }

    var message: String {
        switch self {
        case .usage(let m), .unavailable(let m), .cancelled(let m),
             .keyExists(let m), .keyMissing(let m), .failed(let m):
            return m
        }
    }
}

struct StoredKey: Codable {
    let version: Int
    let kind: String
    let credential_id: String
    let public_key_spki: String
    let key_data: String
    let rp_id: String
    let origin: String
    let created_at: String
}

struct SignRequest: Codable {
    let challenge: String
    let rp_id: String
    let origin: String
    let reason: String
    let credential_id: String?
}

func base64urlEncode(_ data: Data) -> String {
    return data.base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}

func base64urlDecode(_ value: String) -> Data? {
    var s = value
        .replacingOccurrences(of: "-", with: "+")
        .replacingOccurrences(of: "_", with: "/")
    let rem = s.count % 4
    if rem != 0 {
        s.append(String(repeating: "=", count: 4 - rem))
    }
    return Data(base64Encoded: s)
}

func randomBytes(_ count: Int) throws -> Data {
    var bytes = [UInt8](repeating: 0, count: count)
    let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
    guard status == errSecSuccess else {
        throw TouchIdError.failed("SecRandomCopyBytes failed (\(status))")
    }
    return Data(bytes)
}

func defaultKeyFilePath() -> String {
    if let override = ProcessInfo.processInfo.environment["AGENTOOL_TOUCHID_KEY_FILE"], !override.isEmpty {
        return override
    }
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    return (home as NSString).appendingPathComponent(".local/share/agenttool/touchid-key.json")
}

func loadStoredKey(at path: String) throws -> StoredKey {
    let url = URL(fileURLWithPath: path)
    guard FileManager.default.fileExists(atPath: path) else {
        throw TouchIdError.keyMissing("No native Touch ID key found at \(path)")
    }
    let data = try Data(contentsOf: url)
    do {
        return try JSONDecoder().decode(StoredKey.self, from: data)
    } catch {
        throw TouchIdError.failed("Could not parse Touch ID key file: \(error.localizedDescription)")
    }
}

func saveStoredKey(_ record: StoredKey, to path: String) throws {
    let url = URL(fileURLWithPath: path)
    let dir = url.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let encoded = try encoder.encode(record)
    let tmpPath = "\(path).\(ProcessInfo.processInfo.processIdentifier).tmp"
    let tmpUrl = URL(fileURLWithPath: tmpPath)
    FileManager.default.createFile(atPath: tmpPath, contents: encoded, attributes: [.posixPermissions: 0o600])
    do {
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmpPath)
    } catch {}
    if FileManager.default.fileExists(atPath: path) {
        _ = try FileManager.default.replaceItemAt(url, withItemAt: tmpUrl)
    } else {
        try FileManager.default.moveItem(at: tmpUrl, to: url)
    }
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
}

func writeJson(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
       let str = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((str + "\n").utf8))
    }
}

func parseFlags(_ args: [String]) throws -> (cmd: String, flags: [String: String], bools: Set<String>) {
    guard let cmd = args.first else {
        throw TouchIdError.usage("usage: agenttool-touchid <status|init|sign> [--key-file <path>] [--rp-id <host>] [--origin <url>] [--force]")
    }
    var flags: [String: String] = [:]
    var bools: Set<String> = []
    var i = 1
    while i < args.count {
        let a = args[i]
        if a == "--force" {
            bools.insert("force")
            i += 1
        } else if a.hasPrefix("--"), let eq = a.firstIndex(of: "=") {
            let k = String(a[a.index(a.startIndex, offsetBy: 2)..<eq])
            let v = String(a[a.index(after: eq)...])
            flags[k] = v
            i += 1
        } else if a.hasPrefix("--") {
            let k = String(a.dropFirst(2))
            guard i + 1 < args.count else {
                throw TouchIdError.usage("Missing value for \(a)")
            }
            flags[k] = args[i + 1]
            i += 2
        } else {
            throw TouchIdError.usage("Unexpected argument: \(a)")
        }
    }
    return (cmd, flags, bools)
}

/// Build WebAuthn-shaped clientDataJSON bytes (UTF-8, exact keys verifyPasskeyAssertion checks).
func buildClientDataJson(challenge: String, origin: String) throws -> Data {
    // Use JSONSerialization on an ordered payload string with properly escaped strings.
    let escChallenge = try jsonString(challenge)
    let escOrigin = try jsonString(origin)
    let raw = "{\"type\":\"webauthn.get\",\"challenge\":\(escChallenge),\"origin\":\(escOrigin),\"crossOrigin\":false}"
    return Data(raw.utf8)
}

func jsonString(_ s: String) throws -> String {
    let data = try JSONSerialization.data(withJSONObject: [s], options: [])
    guard let arr = String(data: data, encoding: .utf8), arr.count >= 2 else {
        throw TouchIdError.failed("JSON encoding failed")
    }
    return String(arr.dropFirst().dropLast())
}

/// Build WebAuthn-shaped 37-byte authenticatorData: SHA256(rpId) || flags(UP|UV=0x05) || signCount(0).
func buildAuthenticatorData(rpId: String) -> Data {
    let rpHash = Data(SHA256.hash(data: Data(rpId.utf8)))
    var out = Data(capacity: 37)
    out.append(rpHash)
    out.append(0x05) // FLAG_USER_PRESENT (0x01) | FLAG_USER_VERIFIED (0x04)
    out.append(contentsOf: [0, 0, 0, 0]) // sign_count = 0 (platform key)
    return out
}

func run() throws {
    let (cmd, flags, bools) = try parseFlags(Array(CommandLine.arguments.dropFirst()))
    let keyFile = flags["key-file"] ?? defaultKeyFilePath()

    switch cmd {
    case "status":
        var payload: [String: Any] = [
            "ok": true,
            "available": backendAvailable(),
            "kind": keyBackendKind,
            "key_file": keyFile,
            "has_key": false,
        ]
        if FileManager.default.fileExists(atPath: keyFile) {
            if let rec = try? loadStoredKey(at: keyFile) {
                payload["has_key"] = true
                payload["credential_id"] = rec.credential_id
                payload["public_key_spki"] = rec.public_key_spki
                payload["rp_id"] = rec.rp_id
                payload["origin"] = rec.origin
                payload["key_kind"] = rec.kind
                payload["created_at"] = rec.created_at
            }
        }
        writeJson(payload)

    case "init":
        if FileManager.default.fileExists(atPath: keyFile) && !bools.contains("force") {
            throw TouchIdError.keyExists("A native Touch ID key already exists at \(keyFile); pass --force to replace it")
        }
        let rpId = flags["rp-id"] ?? "localhost"
        let origin = flags["origin"] ?? "http://localhost:17778"
        let (keyData, spkiDer) = try createBackendKey()
        try assertBackendNeedsPerson(keyData: keyData, expectedSpkiDer: spkiDer)
        let credentialId = base64urlEncode(try randomBytes(16))
        let spkiB64 = base64urlEncode(spkiDer)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let record = StoredKey(
            version: 1,
            kind: keyBackendKind,
            credential_id: credentialId,
            public_key_spki: spkiB64,
            key_data: base64urlEncode(keyData),
            rp_id: rpId,
            origin: origin,
            created_at: formatter.string(from: Date())
        )
        try saveStoredKey(record, to: keyFile)
        writeJson([
            "ok": true,
            "kind": keyBackendKind,
            "key_file": keyFile,
            "credential_id": credentialId,
            "public_key_spki": spkiB64,
            "algorithm": -7,
            "rp_id": rpId,
            "origin": origin,
        ])

    case "sign":
        let stdinData = FileHandle.standardInput.readDataToEndOfFile()
        guard !stdinData.isEmpty else {
            throw TouchIdError.usage("sign reads a JSON request from stdin")
        }
        let req: SignRequest
        do {
            req = try JSONDecoder().decode(SignRequest.self, from: stdinData)
        } catch {
            throw TouchIdError.usage("Invalid sign JSON request: \(error.localizedDescription)")
        }
        guard !req.challenge.isEmpty, !req.rp_id.isEmpty, !req.origin.isEmpty else {
            throw TouchIdError.usage("challenge, rp_id, and origin are required")
        }
        let record = try loadStoredKey(at: keyFile)
        if let expectedCred = req.credential_id, !expectedCred.isEmpty, expectedCred != record.credential_id {
            throw TouchIdError.failed("Requested credential_id does not match local Touch ID key")
        }
        guard let keyData = base64urlDecode(record.key_data),
              let expectedSpki = base64urlDecode(record.public_key_spki) else {
            throw TouchIdError.failed("Corrupt Touch ID key file encoding")
        }
        let clientData = try buildClientDataJson(challenge: req.challenge, origin: req.origin)
        let authData = buildAuthenticatorData(rpId: req.rp_id)
        let clientDataHash = Data(SHA256.hash(data: clientData))
        var toSign = Data(capacity: authData.count + clientDataHash.count)
        toSign.append(authData)
        toSign.append(clientDataHash)

        let promptReason = req.reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "Sign Collab proposal act"
            : String(req.reason.prefix(200))
        let signatureDer = try signWithBackend(
            keyData: keyData,
            expectedSpkiDer: expectedSpki,
            payload: toSign,
            reason: promptReason
        )
        writeJson([
            "ok": true,
            "assertion": [
                "credential_id": record.credential_id,
                "authenticator_data": base64urlEncode(authData),
                "client_data_json": base64urlEncode(clientData),
                "signature": base64urlEncode(signatureDer),
                "user_handle": NSNull(),
            ],
        ])

    default:
        throw TouchIdError.usage("Unknown command: \(cmd). Use status | init | sign.")
    }
}
