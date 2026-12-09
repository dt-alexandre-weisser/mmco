import Foundation

/// Per pull request stack folder written by `mmco --claude`:
/// `~/Library/Application Support/mmco/stacks/<slug>__pr-<n>/`. The CLI owns every file in it; the
/// host only reads them.
enum Stacks {
    static let dir: URL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Application Support/mmco/stacks")

    /// Same rule as `stack_dir_of` in bin/mmco.
    static func dir(repo: String, pr: Int) -> URL {
        dir.appendingPathComponent("\(RunPaths.slug(repo))__pr-\(pr)")
    }

    static func readState(in folder: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("state.json")),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return object
    }

    /// Every recorded stack as (repo, pull request number).
    static func all() -> [(repo: String, pr: Int)] {
        let folders = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        return folders.compactMap { folder in
            guard let state = readState(in: folder), let repo = state["repo"] as? String,
                  let pr = (state["pr"] as? NSNumber)?.intValue else { return nil }
            return (repo, pr)
        }
    }

    static func hasGuide(repo: String, pr: Int) -> Bool {
        let file = dir(repo: repo, pr: pr).appendingPathComponent("guide.md")
        let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue ?? 0
        return size > 1
    }

    /// The agent's "how to test", capped so that one message stays far below Chrome's 1 MB limit.
    static func guide(repo: String, pr: Int) -> String {
        let file = dir(repo: repo, pr: pr).appendingPathComponent("guide.md")
        guard let data = try? Data(contentsOf: file) else { return "" }
        return String(decoding: data.prefix(200 * 1024), as: UTF8.self)
    }
}
