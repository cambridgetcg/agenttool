import Foundation

do {
    try run()
} catch let err as TouchIdError {
    writeJson(["ok": false, "error": err.code, "message": err.message])
    exit(err.exitCode)
} catch {
    writeJson(["ok": false, "error": "touchid_failed", "message": error.localizedDescription])
    exit(1)
}
