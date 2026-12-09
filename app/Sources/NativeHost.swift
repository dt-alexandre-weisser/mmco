import Foundation

/// Chrome native-messaging host. Chrome launches mmco.app's binary with `chrome-extension://<id>/`
/// as its first argument and talks over stdin/stdout: a native-endian UInt32 length, then a JSON
/// object. Requests carry `id`, `type` and usually `repo`; the host answers with `run` messages that
/// hold the run's state.json, its log tail and a derived `status`, and keeps sending them while the
/// run is alive. Chrome closes stdin when the extension's port goes away, and the host exits.
final class NativeHost {
    private let queue = DispatchQueue(label: "mmco.native-host")
    private var watches: [String: DispatchSourceTimer] = [:]
    private var lastSent: [String: (fingerprint: String, at: Date)] = [:]
    private var launched: [String: (pid: pid_t, branch: String, at: Date)] = [:]
    private var stopping: Set<String> = []
    private var stackWatches: [String: DispatchSourceTimer] = [:]
    private var lastSentStacks: [String: (fingerprint: String, at: Date)] = [:]
    private var launchedStacks: [String: (pid: pid_t, branch: String, at: Date)] = [:]
    private var stoppingStacks: [String: Date] = [:]

    func run() -> Never {
        while true {
            guard let message = readMessage() else { exit(0) }
            queue.async { self.handle(message) }
        }
    }

    // MARK: requests

    private func handle(_ message: [String: Any]) {
        let id = message["id"]
        let type = message["type"] as? String ?? ""
        let repo = (message["repo"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        switch type {
        case "ping":
            send(["type": "pong", "replyTo": id ?? NSNull(), "version": Bundle.main.infoDictionary?["CFBundleShortVersionString"] ?? ""])
        case "checkout":
            guard !repo.isEmpty else { return sendError(id, repo, "checkout needs a repo") }
            let branch = (message["branch"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            stopCurrentRun(of: repo)
            do {
                let pid = try RunLauncher.launch(repo: repo, branch: branch)
                launched[key(repo)] = (pid, branch, Date())
                stopping.remove(key(repo))
                sendRun(repo, replyTo: id)
                watch(repo)
            } catch {
                sendError(id, repo, error.localizedDescription)
            }
        case "status":
            guard !repo.isEmpty else { return sendError(id, repo, "status needs a repo") }
            sendRun(repo, replyTo: id)
            if snapshot(repo)["status"] as? String == "running" { watch(repo) }
        case "stop":
            guard !repo.isEmpty else { return sendError(id, repo, "stop needs a repo") }
            stopCurrentRun(of: repo)
            sendRun(repo, replyTo: id)
        case "approve":
            let number = (message["number"] as? NSNumber)?.intValue ?? 0
            guard Approver.isValid(repo: repo, number: number) else {
                return sendApproved(id, repo, number, error: "approve needs an owner/repo and a pull request number")
            }
            // Off the serial queue: several approvals clicked in a row run side by side.
            DispatchQueue.global(qos: .userInitiated).async {
                let error = Approver.approve(repo: repo, number: number)
                self.queue.async { self.sendApproved(id, repo, number, error: error) }
            }
        case "approval-states":
            let prs = (message["prs"] as? [[String: Any]] ?? []).compactMap { pr -> (repo: String, number: Int)? in
                let repo = pr["repo"] as? String ?? ""
                let number = (pr["number"] as? NSNumber)?.intValue ?? 0
                return Approver.isValid(repo: repo, number: number) ? (repo, number) : nil
            }
            guard !prs.isEmpty else { return }
            DispatchQueue.global(qos: .userInitiated).async {
                let states = Approver.states(of: prs).map { ["repo": $0.repo, "number": $0.number, "approved": $0.approved, "own": $0.own] as [String: Any] }
                self.queue.async {
                    var payload: [String: Any] = ["type": "approval-states", "states": states]
                    if let id { payload["replyTo"] = id }
                    self.send(payload)
                }
            }
        case "claude-it":
            let pr = (message["pr"] as? NSNumber)?.intValue ?? 0
            guard Approver.isValid(repo: repo, number: pr) else { return sendError(id, repo, "claude-it needs an owner/repo and a pull request number") }
            let branch = (message["branch"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            do {
                let pid = try RunLauncher.launch(arguments: ["--claude-launch", repo, String(pr)] + (branch.isEmpty ? [] : [branch]))
                launchedStacks[stackKey(repo, pr)] = (pid, branch, Date())
                stoppingStacks[stackKey(repo, pr)] = nil
                sendStack(repo, pr, replyTo: id)
                watchStack(repo, pr)
            } catch {
                send(["type": "stack", "repo": repo, "pr": pr, "replyTo": id ?? NSNull(),
                      "state": ["repo": repo, "pr": pr, "status": "failed", "message": error.localizedDescription]])
            }
        case "stack-status":
            let pr = (message["pr"] as? NSNumber)?.intValue ?? 0
            guard Approver.isValid(repo: repo, number: pr) else { return sendError(id, repo, "stack-status needs an owner/repo and a pull request number") }
            sendStack(repo, pr, replyTo: id)
            if isTransient(stackSnapshot(repo, pr)) { watchStack(repo, pr) }
        case "stacks":
            sendStacks(replyTo: id)
            for stack in Stacks.all() where isTransient(stackSnapshot(stack.repo, stack.pr)) { watchStack(stack.repo, stack.pr) }
        case "stack-stop":
            let pr = (message["pr"] as? NSNumber)?.intValue ?? 0
            guard Approver.isValid(repo: repo, number: pr) else { return sendError(id, repo, "stack-stop needs an owner/repo and a pull request number") }
            let force = message["force"] as? Bool ?? false
            do {
                _ = try RunLauncher.launch(arguments: ["--stack-down", repo, String(pr)] + (force ? ["--force"] : []))
                launchedStacks[stackKey(repo, pr)] = nil
                stoppingStacks[stackKey(repo, pr)] = Date()
                sendStack(repo, pr, replyTo: id)
                watchStack(repo, pr)
            } catch {
                sendError(id, repo, error.localizedDescription)
            }
        case "stack-stop-all":
            do {
                let all = Stacks.all()
                _ = try RunLauncher.launch(arguments: ["--stack-down-all"])
                for stack in all {
                    launchedStacks[stackKey(stack.repo, stack.pr)] = nil
                    stoppingStacks[stackKey(stack.repo, stack.pr)] = Date()
                    watchStack(stack.repo, stack.pr)
                }
                sendStacks(replyTo: id)
            } catch {
                sendError(id, repo, error.localizedDescription)
            }
        case "stack-discuss":
            let pr = (message["pr"] as? NSNumber)?.intValue ?? 0
            guard Approver.isValid(repo: repo, number: pr) else { return sendError(id, repo, "stack-discuss needs an owner/repo and a pull request number") }
            do {
                _ = try RunLauncher.launch(arguments: ["--discuss", repo, String(pr)])
                send(["type": "ok", "replyTo": id ?? NSNull()])
            } catch {
                sendError(id, repo, error.localizedDescription)
            }
        case "stack-guide":
            let pr = (message["pr"] as? NSNumber)?.intValue ?? 0
            guard Approver.isValid(repo: repo, number: pr) else { return sendError(id, repo, "stack-guide needs an owner/repo and a pull request number") }
            send(["type": "stack-guide", "repo": repo, "pr": pr, "replyTo": id ?? NSNull(), "guide": Stacks.guide(repo: repo, pr: pr)])
        case "stack-log":
            let pr = (message["pr"] as? NSNumber)?.intValue ?? 0
            let runLog = Stacks.dir(repo: repo, pr: pr).appendingPathComponent("run.log")
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            process.arguments = [FileManager.default.fileExists(atPath: runLog.path) ? runLog.path : RunPaths.globalLog.path]
            try? process.run()
            send(["type": "ok", "replyTo": id ?? NSNull()])
        case "open-log":
            let runLog = RunPaths.logFile(for: repo)
            let target = !repo.isEmpty && FileManager.default.fileExists(atPath: runLog.path) ? runLog : RunPaths.globalLog
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            process.arguments = [target.path]
            try? process.run()
            send(["type": "ok", "replyTo": id ?? NSNull()])
        default:
            sendError(id, repo, "unknown message type \(type)")
        }
    }

    private func stopCurrentRun(of repo: String) {
        guard let state = RunLauncher.readState(repo: repo), state["status"] as? String == "running",
              let pid = (state["pid"] as? NSNumber)?.int32Value, RunLauncher.isAlive(pid) else { return }
        stopping.insert(key(repo))
        _ = RunLauncher.stop(pid: pid)
    }

    // MARK: state

    private func key(_ repo: String) -> String { repo.lowercased() }

    /// state.json plus what the file cannot know: whether the recorded pid is still alive. A run
    /// whose process died while the file still says `running` is reported as failed, or stopped when
    /// this host stopped it. Right after a launch the file may still belong to the previous run, so
    /// the launched pid wins until the CLI has written its own.
    private func snapshot(_ repo: String) -> [String: Any] {
        let k = key(repo)
        var state = RunLauncher.readState(repo: repo) ?? ["repo": repo, "status": "none"]
        let filePid = (state["pid"] as? NSNumber)?.int32Value ?? 0

        if let launch = launched[k] {
            if filePid == launch.pid {
                launched[k] = nil
            } else if RunLauncher.isAlive(launch.pid) {
                state = ["repo": repo, "branch": launch.branch, "status": "running", "phase": "start",
                         "pid": Int(launch.pid), "checkedOut": false, "warnings": [String](),
                         "startedAt": iso(launch.at)]
            } else {
                launched[k] = nil
                state = ["repo": repo, "branch": launch.branch, "status": "failed", "phase": "start",
                         "pid": Int(launch.pid), "checkedOut": false, "warnings": [String](),
                         "message": "the mmco CLI exited before recording a run (see the log)",
                         "startedAt": iso(launch.at)]
            }
        }

        let pid = (state["pid"] as? NSNumber)?.int32Value ?? 0
        let alive = RunLauncher.isAlive(pid)
        if state["status"] as? String == "running" && !alive {
            let stopped = stopping.contains(k)
            state["status"] = stopped ? "stopped" : "failed"
            state["message"] = stopped ? "stopped" : "the run ended without recording a result (see the log)"
        }
        if state["status"] as? String != "running" { stopping.remove(k) }
        state["alive"] = alive
        // Until the CLI has written its own state, run.log still belongs to the previous run.
        state["tail"] = launched[k] == nil ? RunLauncher.tail(repo: repo, lines: 12) : [String]()
        return state
    }

    private func sendRun(_ repo: String, replyTo id: Any?) {
        let state = snapshot(repo)
        var message: [String: Any] = ["type": "run", "repo": repo, "state": state]
        if let id { message["replyTo"] = id }
        send(message)
        lastSent[key(repo)] = (fingerprint(state), Date())
    }

    /// Polls the run folder twice a second and forwards every change. A message at least every
    /// eight seconds keeps the extension's service worker awake while a long block runs.
    private func watch(_ repo: String) {
        let k = key(repo)
        guard watches[k] == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 0.5, repeating: 0.5)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let state = self.snapshot(repo)
            let print = self.fingerprint(state)
            let last = self.lastSent[k]
            let due = last == nil || last!.fingerprint != print || Date().timeIntervalSince(last!.at) >= 8
            if due {
                self.send(["type": "run", "repo": repo, "state": state])
                self.lastSent[k] = (print, Date())
            }
            if state["status"] as? String != "running" {
                self.watches[k]?.cancel()
                self.watches[k] = nil
            }
        }
        watches[k] = timer
        timer.resume()
    }

    // MARK: stacks

    private func stackKey(_ repo: String, _ pr: Int) -> String { "\(repo.lowercased())#\(pr)" }

    private func isTransient(_ state: [String: Any]) -> Bool {
        let status = state["status"] as? String
        return status == "starting" || status == "stopping"
    }

    /// The stack's state.json plus what the file cannot know: whether its process is alive, and
    /// what this host just asked for. Between a launch and the CLI's first write, the launched pid
    /// stands for the stack. A stack this host is stopping reads "stopping" until its folder is
    /// gone or the CLI settled on "stopped" (worktree kept).
    private func stackSnapshot(_ repo: String, _ pr: Int) -> [String: Any] {
        let k = stackKey(repo, pr)
        let folder = Stacks.dir(repo: repo, pr: pr)
        let recorded = Stacks.readState(in: folder)
        var state = recorded ?? ["repo": repo, "pr": pr, "status": "none"]
        let filePid = (state["pid"] as? NSNumber)?.int32Value ?? 0

        if let launch = launchedStacks[k] {
            if filePid == launch.pid {
                launchedStacks[k] = nil
            } else if RunLauncher.isAlive(launch.pid) {
                state = ["repo": repo, "pr": pr, "branch": launch.branch, "status": "starting", "phase": "start",
                         "pid": Int(launch.pid), "startedAt": iso(launch.at)]
            } else {
                launchedStacks[k] = nil
                if recorded == nil {
                    state = ["repo": repo, "pr": pr, "branch": launch.branch, "status": "failed", "phase": "start",
                             "message": "the mmco CLI exited before recording the stack (see the log)"]
                }
            }
        }

        let status = state["status"] as? String ?? "none"
        let pid = (state["pid"] as? NSNumber)?.int32Value ?? 0
        if (status == "starting" || status == "ready") && !RunLauncher.isAlive(pid) {
            state["status"] = "failed"
            state["message"] = "the stack's process is gone. Stop & clean removes what is left."
        }
        if let since = stoppingStacks[k] {
            if recorded == nil || status == "stopped" || Date().timeIntervalSince(since) > 300 {
                stoppingStacks[k] = nil
            } else {
                state["status"] = "stopping"
            }
        }
        state["hasGuide"] = Stacks.hasGuide(repo: repo, pr: pr)
        state["tail"] = RunLauncher.tail(file: folder.appendingPathComponent("run.log"), lines: 8)
        return state
    }

    private func sendStack(_ repo: String, _ pr: Int, replyTo id: Any?) {
        let state = stackSnapshot(repo, pr)
        var message: [String: Any] = ["type": "stack", "repo": repo, "pr": pr, "state": state]
        if let id { message["replyTo"] = id }
        send(message)
        lastSentStacks[stackKey(repo, pr)] = (fingerprint(state), Date())
    }

    private func sendStacks(replyTo id: Any?) {
        var message: [String: Any] = ["type": "stacks", "stacks": Stacks.all().map { stackSnapshot($0.repo, $0.pr) }]
        if let id { message["replyTo"] = id }
        send(message)
    }

    /// Same polling as `watch`, while the stack starts or stops.
    private func watchStack(_ repo: String, _ pr: Int) {
        let k = stackKey(repo, pr)
        guard stackWatches[k] == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 0.5, repeating: 0.5)
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            let state = self.stackSnapshot(repo, pr)
            let print = self.fingerprint(state)
            let last = self.lastSentStacks[k]
            if last == nil || last!.fingerprint != print || Date().timeIntervalSince(last!.at) >= 8 {
                self.send(["type": "stack", "repo": repo, "pr": pr, "state": state])
                self.lastSentStacks[k] = (print, Date())
            }
            if !self.isTransient(state) {
                self.stackWatches[k]?.cancel()
                self.stackWatches[k] = nil
            }
        }
        stackWatches[k] = timer
        timer.resume()
    }

    private func fingerprint(_ state: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: [.sortedKeys]) else { return UUID().uuidString }
        return String(decoding: data, as: UTF8.self)
    }

    private func iso(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.timeZone = TimeZone(identifier: "UTC")
        return f.string(from: date)
    }

    // MARK: wire

    private func sendError(_ id: Any?, _ repo: String, _ message: String) {
        var payload: [String: Any] = ["type": "error", "repo": repo, "message": message]
        if let id { payload["replyTo"] = id }
        send(payload)
    }

    private func sendApproved(_ id: Any?, _ repo: String, _ number: Int, error: String?) {
        var payload: [String: Any] = ["type": "approved", "repo": repo, "number": number, "ok": error == nil]
        if let error { payload["message"] = error }
        if let id { payload["replyTo"] = id }
        send(payload)
    }

    private func send(_ object: [String: Any]) {
        guard let body = try? JSONSerialization.data(withJSONObject: object) else { return }
        var length = UInt32(body.count)
        var out = Data(bytes: &length, count: 4)
        out.append(body)
        out.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
            guard let base = buffer.baseAddress else { return }
            var offset = 0
            while offset < buffer.count {
                let written = Darwin.write(1, base.advanced(by: offset), buffer.count - offset)
                if written <= 0 { exit(0) }
                offset += written
            }
        }
    }

    private func readMessage() -> [String: Any]? {
        guard let header = readExactly(4) else { return nil }
        let length = Int(header.withUnsafeBytes { $0.load(as: UInt32.self) })
        guard length > 0, length <= 64 * 1024 * 1024, let body = readExactly(length) else { return nil }
        return (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] ?? [:]
    }

    private func readExactly(_ count: Int) -> Data? {
        var data = Data(count: count)
        var got = 0
        while got < count {
            let read = data.withUnsafeMutableBytes { (buffer: UnsafeMutableRawBufferPointer) -> Int in
                guard let base = buffer.baseAddress else { return -1 }
                return Darwin.read(0, base.advanced(by: got), count - got)
            }
            if read <= 0 { return nil }
            got += read
        }
        return data
    }
}
