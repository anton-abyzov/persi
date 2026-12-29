// Offline enrollment and approval. No network, software signing or password input.
import CryptoKit
import Foundation
import LocalAuthentication
import Security

private typealias Signer = SecureEnclave.P256.Signing.PrivateKey
private enum Failure: Error { case invalid, cancelled }
private struct Enrollment: Codable { let key: String; let proof: String }
private struct Identity: Codable { let sub: String; let key: String }
private struct Grant: Codable { let destination: String; let key: String; let purpose: String }
private struct Approval: Encodable {
    let sub: String
    let primary: String
    let recovery: String
    let iat: Int
    let exp: Int
    let grants: [Grant]
}
private struct Policy: Encodable {
    let userId: String
    let primary: Enrollment
    let recovery: Enrollment
    let authorization: String
}

private extension Data {
    var url64: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    init(url64: String) throws {
        let value = url64.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let bytes = Data(base64Encoded: value + String(repeating: "=", count: (4 - value.count % 4) % 4)),
              bytes.url64 == url64 else { throw Failure.invalid }
        self = bytes
    }
}

private func read(_ path: String) throws -> Data {
    let data = try Data(contentsOf: URL(fileURLWithPath: path))
    guard data.count <= 32_768 else { throw Failure.invalid }
    return data
}

private func save(_ data: Data, _ path: String) throws {
    guard data.count <= 32_768 else { throw Failure.invalid }
    try data.write(to: URL(fileURLWithPath: path), options: .withoutOverwriting)
}

private func header(_ type: String) -> String {
    Data("{\"alg\":\"ES256\",\"typ\":\"\(type)\"}".utf8).url64
}

private func signed(_ value: some Encodable, type: String, key: Signer) throws -> String {
    let body = try JSONEncoder().encode(value).url64
    let input = header(type) + "." + body
    let signature = try key.signature(for: Data(input.utf8))
    guard key.publicKey.isValidSignature(signature, for: Data(input.utf8)) else { throw Failure.invalid }
    return input + "." + signature.rawRepresentation.url64
}

private func checked(_ file: String, _ userId: String) throws -> Enrollment {
    let item = try JSONDecoder().decode(Enrollment.self, from: read(file))
    let parts = item.proof.components(separatedBy: ".")
    guard parts.count == 3, parts[0] == header("persi-enrollment+jws") else { throw Failure.invalid }
    let key = try P256.Signing.PublicKey(x963Representation: Data(url64: item.key))
    let signature = try P256.Signing.ECDSASignature(rawRepresentation: Data(url64: parts[2]))
    let identity = try JSONDecoder().decode(Identity.self, from: Data(url64: parts[1]))
    guard identity.sub == userId, identity.key == item.key,
          key.isValidSignature(signature, for: Data((parts[0] + "." + parts[1]).utf8))
    else { throw Failure.invalid }
    return item
}

private func run(_ args: [String]) throws {
    guard SecureEnclave.isAvailable, isatty(STDIN_FILENO) == 1, isatty(STDOUT_FILENO) == 1,
          args.count >= 4, args[2].wholeMatch(of: /user_[A-Za-z0-9]{1,155}/) != nil
    else { throw Failure.invalid }
    let userId = args[2]
    let context = LAContext()
    defer { context.invalidate() }
    context.touchIDAuthenticationAllowableReuseDuration = 0
    switch args[1] {
    case "enroll" where args.count == 5:
        context.localizedReason = "Enroll a Persi Connect verification key for \(userId)"
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                           [.privateKeyUsage, .userPresence], nil)
        else { throw Failure.invalid }
        let key = try Signer(accessControl: access, authenticationContext: context)
        let publicKey = key.publicKey.x963Representation.url64
        let proof = try signed(Identity(sub: userId, key: publicKey), type: "persi-enrollment+jws", key: key)
        try save(key.dataRepresentation, args[3])
        try save(JSONEncoder().encode(Enrollment(key: publicKey, proof: proof)), args[4])
        print("Enrollment verified. Keep the local key file on this Mac.")
    case "approve" where args.count == 9:
        let primary = try checked(args[4], userId)
        let recovery = try checked(args[5], userId)
        let grants = try JSONDecoder().decode([Grant].self, from: read(args[6]))
        guard primary.key != recovery.key, let hours = Int(args[7]), (1...24).contains(hours),
              grants.count <= 128 else { throw Failure.invalid }
        print("Persi Connect • \(userId) • \(hours) hours")
        for grant in grants {
            guard ["device","management","worker","link","admin"].contains(grant.purpose),
                  grant.destination.wholeMatch(of: /[A-Za-z0-9_.:-]{1,160}/) != nil,
                  grant.key.wholeMatch(of: /[A-Za-z0-9_-]{43}/) != nil
            else { throw Failure.invalid }
            print("\(grant.purpose)  \(grant.destination)  \(grant.key)")
        }
        print("Review each key and destination. Type APPROVE to continue.")
        guard readLine() == "APPROVE" else { throw Failure.cancelled }
        context.localizedReason = "Approve \(grants.count) Persi Connect grants for \(userId) for \(hours) hours"
        let key = try Signer(dataRepresentation: read(args[3]), authenticationContext: context)
        guard [primary.key, recovery.key].contains(key.publicKey.x963Representation.url64)
        else { throw Failure.invalid }
        let now = Int(Date().timeIntervalSince1970)
        let approval = Approval(sub: userId, primary: primary.key, recovery: recovery.key,
                                iat: now, exp: now + hours * 3600, grants: grants)
        let token = try signed(approval, type: "persi-connect-approval+jws", key: key)
        try save(JSONEncoder().encode(Policy(userId: userId, primary: primary, recovery: recovery,
                                              authorization: token)), args[8])
        print("Signed approval saved. No live access changed.")
    default: throw Failure.invalid
    }
}

umask(0o077)
do {
    try run(CommandLine.arguments)
} catch {
    FileHandle.standardError.write(Data("Persi verification failed or was cancelled. Check the inputs and use a new output path.\n".utf8))
    exit(1)
}
