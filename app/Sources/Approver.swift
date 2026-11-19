import Foundation

/// Submits an approving review on a pull request as the user logged in to `gh` on this Mac. One
/// REST call through `gh api`, which reads the token from gh's own store: the token never reaches
/// the extension. `gh pr review --approve` does the same after extra lookups, hence slower.
enum Approver {
    static func isValid(repo: String, number: Int) -> Bool {
        number > 0 && repo.range(of: #"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"#, options: .regularExpression) != nil
    }

    /// Chrome starts the host with a bare PATH, so the usual install locations come first.
    private static var gh: String? {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let path = (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map { "\($0)/gh" }
        return (["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "\(home)/tools/bin/gh", "\(home)/.local/bin/gh"] + path)
            .first { FileManager.default.isExecutableFile(atPath: $0) }
    }

    /// For each of `prs`, in one GraphQL call: whether the gh user wrote it (`own`) and whether
    /// that user approved it, judged on the user's latest opinionated review (a later comment does
    /// not count, a dismissed or superseded approval does not either). A pull request the call
    /// could not read, or every one of them when gh fails, is neither: its button shows and a
    /// click reports the reason. At most 100.
    static func states(of prs: [(repo: String, number: Int)]) -> [(repo: String, number: Int, approved: Bool, own: Bool)] {
        let prs = Array(prs.prefix(100))
        let unknown = prs.map { (repo: $0.repo, number: $0.number, approved: false, own: false) }
        guard let gh, !prs.isEmpty else { return unknown }
        let fields = prs.enumerated().map { index, pr -> String in
            let parts = pr.repo.split(separator: "/")
            return "p\(index): repository(owner: \"\(parts[0])\", name: \"\(parts[1])\") { pullRequest(number: \(pr.number)) { author { login } latestOpinionatedReviews(first: 100) { nodes { state author { login } } } } }"
        }
        let query = "query { viewer { login } \(fields.joined(separator: " ")) }"
        let process = Process()
        process.executableURL = URL(fileURLWithPath: gh)
        process.arguments = ["api", "graphql", "-f", "query=\(query)"]
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        let stdout = Pipe()
        process.standardOutput = stdout
        do { try process.run() } catch { return unknown }
        let output = stdout.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        // gh exits non-zero when one repository is unreadable, and still prints the others.
        guard let root = try? JSONSerialization.jsonObject(with: output) as? [String: Any],
              let data = root["data"] as? [String: Any],
              let viewer = ((data["viewer"] as? [String: Any])?["login"] as? String)?.lowercased() else { return unknown }
        return prs.enumerated().map { index, pr in
            let pull = (data["p\(index)"] as? [String: Any])?["pullRequest"] as? [String: Any]
            let nodes = (pull?["latestOpinionatedReviews"] as? [String: Any])?["nodes"] as? [[String: Any]] ?? []
            let approved = nodes.contains { node in
                node["state"] as? String == "APPROVED"
                    && ((node["author"] as? [String: Any])?["login"] as? String)?.lowercased() == viewer
            }
            let own = ((pull?["author"] as? [String: Any])?["login"] as? String)?.lowercased() == viewer
            return (pr.repo, pr.number, approved, own)
        }
    }

    /// Returns nil when the review was submitted, otherwise the reason.
    static func approve(repo: String, number: Int) -> String? {
        guard let gh else { return "gh was not found. Install it (brew install gh) and run gh auth login." }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: gh)
        process.arguments = ["api", "--silent", "--method", "POST", "repos/\(repo)/pulls/\(number)/reviews", "-f", "event=APPROVE"]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        let stderr = Pipe()
        process.standardError = stderr
        do { try process.run() } catch { return "Could not start gh: \(error.localizedDescription)" }
        let output = String(decoding: stderr.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        if process.terminationStatus == 0 { return nil }
        let reason = output.split(separator: "\n").last.map(String.init) ?? "gh exited with status \(process.terminationStatus)"
        return reason.hasPrefix("gh: ") ? String(reason.dropFirst(4)) : reason
    }
}
