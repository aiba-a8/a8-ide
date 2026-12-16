import AppKit
import AuthenticationServices
import WebKit
import Darwin
#if A8_SPARKLE
import Sparkle
#endif

final class DragHandleView: NSView {
    var trailingInset: (() -> CGFloat)?
    var onMouseDown: (() -> Void)?

    override func hitTest(_ point: NSPoint) -> NSView? {
        if let trailingInset, convert(point, from: superview).x >= bounds.maxX - trailingInset() {
            return nil
        }
        return super.hitTest(point)
    }

    override func mouseDown(with event: NSEvent) {
        onMouseDown?()
        window?.performDrag(with: event)
    }
}

final class A8IDE: NSObject, NSWindowDelegate, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, ASWebAuthenticationPresentationContextProviding {
    fileprivate private(set) var window: NSWindow!
    fileprivate private(set) var web: WKWebView!
    private unowned let application: A8Application
    private var modelSettings: ModelSettings { application.modelSettings }
    private var modelPreferences: ModelSettings.WindowPreferences
    fileprivate final class CLISession {
        let process: Process
        let master: FileHandle
        let client: String
        let project: URL
        var route: String
        var providerID: String?
        var modelRouter: CodexModelRouter?
        var modelRouterContext = 0
        var nativeModelRouting = false
        let inputQueue = DispatchQueue(label: "com.a8.ide.cli-input", qos: .userInitiated)
        private let inputLock = NSLock()
        private var inputGeneration = 0
        private var queuedSubmissions = 0
        private var lastSubmission: DispatchTime?

        var canSwitchModel: Bool {
            inputLock.withLock {
                queuedSubmissions == 0 && (lastSubmission.map { $0 + .milliseconds(200) <= .now() } ?? true)
            }
        }

        func beginSubmission() { inputLock.withLock { queuedSubmissions += 1 } }

        func endSubmission() {
            inputLock.withLock {
                queuedSubmissions -= 1
                lastSubmission = .now()
            }
        }
        var outputTail = Data()
        var hasSubmittedInput = false
        var hasDraftInput = false
        var requestedModelRoute: String?
        var switchRoute: String?
        var selectionTrace: CodexConversation.SelectionTrace?
        var codexSelectionOffset: UInt64?
        var selectedCodexThread: UUID?
        var savedCodexThread: UUID?
        var switchTimeout: DispatchWorkItem?
        var switchSize = winsize(ws_row: 18, ws_col: 48, ws_xpixel: 0, ws_ypixel: 0)

        init(process: Process, master: FileHandle, client: String, project: URL, route: String, providerID: String?) {
            self.process = process
            self.master = master
            self.client = client
            self.project = project
            self.route = route
            self.providerID = providerID
        }

        var currentInputGeneration: Int { inputLock.withLock { inputGeneration } }

        func discardPendingInput() {
            inputLock.withLock { inputGeneration += 1 }
        }

        func recordTerminalInput(_ data: String) {
            // Keep text and Enter from user input, excluding terminal reports and paste delimiters.
            let input = data.replacingOccurrences(
                of: #"\x1b\[M[\s\S]{3}|\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bO."#,
                with: "", options: .regularExpression
            )
            if !input.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.allSatisfy(
                CharacterSet.controlCharacters.contains
            ) {
                hasDraftInput = true
            }
            // Newlines inside bracketed paste are part of the draft.
            if hasDraftInput && ((input == data && (input.hasSuffix("\r") || input.hasSuffix("\n"))) ||
                                 data == "\u{1b}[13u") {
                hasSubmittedInput = true
                hasDraftInput = false
            } else if data == "\u{03}" || data == "\u{15}" {
                hasDraftInput = false
            }
        }
    }

    private var sessions: [String: CLISession] = [:]
    private var pendingCodexRestores: [String: UUID] = [:]
    private var conversationProcesses: [String: ConversationProcess] = [:]
    private let conversationOwner = UUID().uuidString
    private var awaitingConversationClose = false
    private var conversationCloseApproved = false
    private var phoneCompanion: PhoneCompanion?
    private var phoneConnection: Task<Void, Never>?
    private var terminalSessions: [String: (process: Process, master: FileHandle)] = [:]
    private let projectSetupQueue = DispatchQueue(label: "com.a8.ide.project-setup", qos: .userInitiated)
    private var buildVersion: String { application.buildVersion }
    private lazy var accountAuth = A8AccountAuth()
    private var a8SignInSession: (id: UUID, session: ASWebAuthenticationSession)?
    private var a8ProfileRequest = 0
    private var sendingFeedback = false
    private var shortcutChordStarted: TimeInterval?
    init(application: A8Application) {
        self.application = application
        modelPreferences = application.modelSettings.windowPreferences()
    }

    fileprivate func openWindow() {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.userContentController.add(self, name: "bridge")
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1512, height: 944)
        let initialSize = NSSize(width: max(900, visible.width.rounded()),
                                 height: max(600, visible.height.rounded()))
        window = NSWindow(contentRect: NSRect(origin: .zero, size: initialSize),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "A8 IDE"
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.collectionBehavior.insert(.participatesInCycle)
        window.tabbingMode = .disallowed
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.styleMask.insert(.fullSizeContentView)
        window.backgroundColor = .windowBackgroundColor
        window.minSize = NSSize(width: 900, height: 600)
        // Always opens filling the screen's visible area (no saved frame).
        window.setFrame(visible, display: false)
        let content = NSView(frame: window.contentView?.bounds ?? NSRect(origin: .zero, size: initialSize))
        web.frame = content.bounds
        web.autoresizingMask = [.width, .height]
        content.addSubview(web)
        let titleDrag = DragHandleView(frame: NSRect(x: 690, y: content.bounds.height - 58,
                                                     width: content.bounds.width - 870, height: 58))
        titleDrag.trailingInset = { [weak web] in max(0, 180 * ((web?.pageZoom ?? 1) - 1)) }
        titleDrag.onMouseDown = { [weak self] in self?.dismissAccountMenu() }
        titleDrag.autoresizingMask = [.width, .minYMargin]
        content.addSubview(titleDrag)
        let logoDrag = DragHandleView(frame: NSRect(x: 90, y: content.bounds.height - 58,
                                                    width: 60, height: 58))
        logoDrag.onMouseDown = { [weak self] in self?.dismissAccountMenu() }
        logoDrag.autoresizingMask = [.minYMargin]
        content.addSubview(logoDrag)
        window.contentView = content
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if let url = Bundle.main.url(forResource: "index", withExtension: "html") {
            web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window
    }

    func windowDidResignKey(_ notification: Notification) {
        shortcutChordStarted = nil
        dismissAccountMenu()
    }

    #if !A8_SPARKLE
    func windowDidBecomeKey(_ notification: Notification) {
        application.showPendingUpdate()
    }
    #endif

    private func dismissAccountMenu() {
        web.evaluateJavaScript("window.closeAccountMenu?.()", completionHandler: nil)
    }

    func windowWillClose(_ notification: Notification) {
        stopProcesses()
        web.configuration.userContentController.removeScriptMessageHandler(forName: "bridge")
        application.removeWindow(self)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if conversationCloseApproved { return true }
        if !awaitingConversationClose {
            awaitingConversationClose = true
            flushConversation { [weak self, weak sender] in
                self?.conversationCloseApproved = true
                sender?.performClose(nil)
            }
        }
        return false
    }

    fileprivate func flushConversation(completion: @escaping () -> Void) {
        var completed = false
        let finish = {
            guard !completed else { return }
            completed = true
            completion()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(1800), execute: finish)
        web.callAsyncJavaScript("await window.flushConversation?.()", in: nil, in: .page) { _ in finish() }
    }

    fileprivate func stopProcesses() {
        pendingCodexRestores.removeAll()
        conversationProcesses.values.forEach { $0.stop() }
        conversationProcesses.removeAll()
        let owner = conversationOwner
        application.conversationQueue.async { [weak application] in application?.conversationStore?.release(owner: owner) }
        stopPhoneCompanion()
        let signIn = a8SignInSession?.session
        a8SignInSession = nil
        signIn?.cancel()
        terminalSessions.values.forEach { if $0.process.isRunning { $0.process.terminate() } }
        sessions.values.forEach {
            $0.switchRoute = nil
            $0.modelRouter?.stop()
            if $0.process.isRunning { $0.process.terminate() }
        }
    }

    fileprivate func handleShortcutChord(_ event: NSEvent) -> NSEvent? {
        guard let window, event.window === window, window.attachedSheet == nil else { return event }
        let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
        let key = event.charactersIgnoringModifiers?.lowercased()
        if (modifiers == .command || modifiers == [.command, .shift]),
           key == "`" || key == "~", application.cycleWindows(forward: !modifiers.contains(.shift)) {
            return nil
        }
        if modifiers == .command && key == "k" {
            if !event.isARepeat { shortcutChordStarted = event.timestamp }
            return nil
        }
        if let started = shortcutChordStarted {
            shortcutChordStarted = nil
            if event.timestamp - started <= 1.5, modifiers == .command {
                if key == "s" || key == "w" {
                    runMenuAction(key == "s" ? "shortcuts" : "closeAllEditors")
                    return nil
                }
            }
        }
        if modifiers == .command && key == "n" {
            if !event.isARepeat { runMenuAction("newFileShortcut") }
            return nil
        }
        if modifiers == .command && event.keyCode == 82 {
            runMenuAction("zoomReset")
            return nil
        }
        // WKWebView's own performKeyEquivalent: intercepts Cmd+C/X/V before our Edit-menu
        // key equivalents ever fire, then silently no-ops for canvas-rendered content (e.g.
        // the xterm.js terminal, which has no native DOM selection). Handling it here, in the
        // local monitor, runs before that interception and reuses the existing workbenchEdit
        // fallback chain so normal text selections still copy/cut/paste as before.
        if modifiers == .command, let key, ["c", "x", "v"].contains(key) {
            if !event.isARepeat {
                runMenuAction(key == "c" ? "copy" : key == "x" ? "cut" : "paste")
            }
            return nil
        }
        if event.keyCode == 27 && (modifiers == .control || modifiers == [.control, .shift]) {
            runMenuAction(modifiers.contains(.shift) ? "goForward" : "goBack")
            return nil
        }
        return event
    }

    fileprivate func runMenuAction(_ action: String, sender: Any? = nil) {
        switch action {
        case "newWindow": application.newWindow()
        case "nextWindow": _ = application.cycleWindows(forward: true)
        case "previousWindow": _ = application.cycleWindows(forward: false)
        case "about":
            let alert = NSAlert()
            alert.messageText = "A8 IDE"
            alert.informativeText = "Build \(buildVersion)\n轻量级项目、代码、终端和 AI CLI 工作台。"
            alert.runModal()
        case "checkForUpdates": application.checkForUpdates()
        case "connectPhone": connectPhone()
        case "disconnectPhone":
            application.workbenches.forEach { $0.stopPhoneCompanion() }
            emit("notice", ["message": "已断开手机连接"])
        case "minimize": window.miniaturize(nil)
        case "fullscreen": window.toggleFullScreen(nil)
        case "zoomIn": web.pageZoom = min(1.8, web.pageZoom + 0.1)
        case "zoomOut": web.pageZoom = max(0.7, web.pageZoom - 0.1)
        case "zoomReset": web.pageZoom = 1.0
        case "cut", "copy", "paste":
            web.evaluateJavaScript("window.workbenchEdit?.('\(action)')") { result, _ in
                if result as? Bool != true { NSApp.sendAction(Selector(action + ":"), to: nil, from: sender) }
            }
        case "undo", "redo", "selectAll":
            NSApp.sendAction(Selector(action + ":"), to: nil, from: sender)
        default:
            web.evaluateJavaScript("window.menuAction('\(action)')", completionHandler: nil)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        emit("commandCatalog", ["commands": application.commandCatalog])
        emit("appTheme", ["theme": application.theme.rawValue])
        emit("appBuild", ["version": buildVersion])
        emit("a8Account", ["signedIn": modelSettings.a8Account != nil])
        emit("a8CatalogSync", ["pending": application.a8CatalogSyncRevision != nil])
        reportModelSettings()
        syncA8Catalog()
        emit("projects", ["items": application.projects])
        emit("cliPlugins", ["items": CLIPluginManager.statuses()])
        if CLIPluginManager.plugin("codex").flatMap(CLIPluginManager.executable(for:)) == nil,
           !UserDefaults.standard.bool(forKey: "codexAutoInstallAttempted") {
            UserDefaults.standard.set(true, forKey: "codexAutoInstallAttempted")
            installCLIPlugin("codex")
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        decisionHandler(url?.isFileURL == true || url?.scheme == "about" ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        guard frame.isMainFrame, let window = webView.window else { completionHandler(nil); return }
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        alert.window.initialFirstResponder = input
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard frame.isMainFrame, let window = webView.window else { completionHandler(false); return }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn)
        }
    }

    fileprivate func emit(_ type: String, _ payload: [String: Any], from session: CLISession? = nil) {
        var event = payload
        event["type"] = type
        guard let data = try? JSONSerialization.data(withJSONObject: event),
              let json = String(data: data, encoding: .utf8) else { return }
        DispatchQueue.main.async {
            if let session, let id = payload["id"] as? String, self.sessions[id] !== session { return }
            if type == "output", let companion = self.phoneCompanion, payload["id"] as? String == companion.sessionID,
               let output = payload["text"] as? String {
                companion.append(output)
            }
            self.web.evaluateJavaScript("window.nativeEvent(\(json))", completionHandler: nil)
        }
    }

    private func stopPhoneCompanion() {
        phoneConnection?.cancel()
        phoneConnection = nil
        phoneCompanion?.stop()
        phoneCompanion = nil
    }

    private func connectPhone() {
        guard window.attachedSheet == nil, phoneConnection == nil else { return }
        let candidates = sessions.sorted { $0.key < $1.key }.filter {
            ["codex", "claude"].contains($0.value.client) && $0.value.process.isRunning && $0.value.switchRoute == nil
        }
        guard !candidates.isEmpty else {
            emit("notice", ["message": "请先在电脑上打开 Codex 或 Claude Code 对话"])
            return
        }
        let choices = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 320, height: 28))
        for (index, item) in candidates.enumerated() {
            choices.addItem(withTitle: "\(index + 1). \(item.value.client) · \(item.value.project.lastPathComponent)")
        }
        let alert = NSAlert()
        alert.messageText = "选择要共享的对话"
        alert.informativeText = "配对后，手机可以查看此对话的后续输出和项目 Git 改动。"
        alert.accessoryView = choices
        alert.addButton(withTitle: "生成配对码")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self, response == .alertFirstButtonReturn,
                  candidates.indices.contains(choices.indexOfSelectedItem) else { return }
            let (id, session) = candidates[choices.indexOfSelectedItem]
            guard self.sessions[id] === session, session.process.isRunning else { return }
            self.application.workbenches.forEach { $0.stopPhoneCompanion() }
            self.phoneConnection = Task { [weak self] in
                guard let self else { return }
                do {
                    let companion = try await PhoneCompanion.start(sessionID: id, window: self.window, onStatus: { [weak self] text in
                        self?.emit("notice", ["message": text])
                    }, onCommand: { [weak self, weak session] companion, command in
                        guard let self, let session else { return ["ok": false, "message": "会话已结束"] }
                        return await self.handlePhoneCommand(command, companion: companion, session: session)
                    })
                    guard !Task.isCancelled, self.sessions[id] === session, session.process.isRunning else {
                        companion.stop()
                        if !Task.isCancelled { self.phoneConnection = nil }
                        return
                    }
                    self.phoneCompanion = companion
                } catch {
                    if !Task.isCancelled { self.emit("notice", ["message": error.localizedDescription]) }
                }
                if !Task.isCancelled { self.phoneConnection = nil }
            }
        }
    }

    private func handlePhoneCommand(_ command: PhoneCompanion.Command, companion: PhoneCompanion,
                                    session: CLISession) async -> [String: Any] {
        let id = companion.sessionID
        guard phoneCompanion === companion, companion.approved, sessions[id] === session,
              session.process.isRunning, session.switchRoute == nil else {
            return ["ok": false, "message": "桌面会话已结束或模型正在切换"]
        }
        switch command.kind {
        case "diff":
            let project = session.project
            return await withCheckedContinuation { continuation in
                application.gitQueue.async {
                    do {
                        let patch = try GitRepository.companionPatch(project: project)
                        continuation.resume(returning: ["ok": true, "patch": patch])
                    } catch {
                        continuation.resume(returning: ["ok": false, "message": error.localizedDescription])
                    }
                }
            }
        case "prompt":
            let text = command.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty, text.utf16.count <= 2000, !text.hasPrefix("/"), !text.hasPrefix("!"),
                  text.rangeOfCharacter(from: CharacterSet.controlCharacters.union(.newlines)) == nil else {
                return ["ok": false, "message": "只接受单行任务描述"]
            }
            guard await companion.confirmPrompt(text), !Task.isCancelled,
                  phoneCompanion === companion, sessions[id] === session,
                  session.process.isRunning, session.switchRoute == nil,
                  !requiresModelChange(session),
                  modelSettings.canUse(route: session.route, for: session.client) else {
                return ["ok": false, "message": "桌面端取消了任务或会话已变更"]
            }
            submitCLIInput(text, to: session, id: id)
            return ["ok": true, "message": "电脑已确认，任务已交给当前会话"]
        default:
            return ["ok": false, "message": "未知手机操作"]
        }
    }

    private func modelRoute(for client: String, wire: ModelProtocol? = nil) -> String? {
        modelSettings.route(for: client, preferences: modelPreferences, wire: wire)
    }

    private func modelLaunch(for client: String, resume: UUID? = nil) throws -> ModelCLILaunch {
        try modelSettings.launch(for: client, preferences: modelPreferences, resume: resume)
    }

    private func requiresModelChange(_ session: CLISession) -> Bool {
        (session.client == "codex" && !modelPreferences.enabled && session.route != "native") ||
            (session.requestedModelRoute.map { $0 != session.route } ?? false)
    }

    private func submitCLIInput(_ text: String, to session: CLISession, id: String) {
        session.hasSubmittedInput = true
        writeCLIInput(Data(text.utf8), to: session, id: id, submit: true)
    }

    private func writeCLIInput(_ data: Data, to session: CLISession, id: String, submit: Bool = false,
                               dismissCodexPicker: Bool = false) {
        let generation = session.currentInputGeneration
        let submitsInput = (session.client == "codex" || session.modelRouter != nil) &&
            (submit || data.last == 13 || data.last == 10 || data == Data("\u{1b}[13u".utf8))
        if submitsInput { session.beginSubmission() }
        session.inputQueue.async { [weak self] in
            defer { if submitsInput { session.endSubmission() } }
            let isCurrent = { session.currentInputGeneration == generation && session.process.isRunning }
            guard isCurrent() else { return }
            let fd = session.master.fileDescriptor
            if dismissCodexPicker {
                // Leave the error dialog and command center before requesting a normal exit.
                for _ in 0..<2 {
                    guard Self.writePTY(Data([27]), to: fd, while: isCurrent) else { return }
                    Thread.sleep(forTimeInterval: 0.15)
                }
            }
            let submitted = Self.writePTY(data, to: fd, while: isCurrent)
            // Let interactive CLIs process pasted text before receiving Enter.
            if submitted && submit { Thread.sleep(forTimeInterval: 0.08) }
            if submitted && (!submit || Self.writePTY(Data([13]), to: fd, while: isCurrent)) { return }
            guard isCurrent() else { return }
            self?.emit("processInputFailed", ["id": id, "message": "CLI 暂时无法接收输入，可尝试中断当前操作后重试。"])
        }
    }

    private static func writePTY(_ data: Data, to fd: Int32, while isCurrent: () -> Bool) -> Bool {
        let deadline = DispatchTime.now() + .seconds(2)
        return data.withUnsafeBytes { bytes in
            guard let base = bytes.baseAddress else { return true }
            var offset = 0
            while offset < bytes.count {
                guard isCurrent() else { return false }
                let count = Darwin.write(fd, base.advanced(by: offset), bytes.count - offset)
                if count > 0 {
                    offset += count
                    continue
                }
                guard count < 0, DispatchTime.now() < deadline else { return false }
                if errno == EINTR { continue }
                guard errno == EAGAIN || errno == EWOULDBLOCK else { return false }
                var descriptor = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                let result = poll(&descriptor, 1, 100)
                if result < 0 && errno != EINTR { return false }
                if descriptor.revents & Int16(POLLERR | POLLHUP | POLLNVAL) != 0 { return false }
            }
            return true
        }
    }

    @discardableResult
    private func startCLIProcess(id: String, root: URL, command: String, client: String, route: String,
                                 launch: ModelCLILaunch?, hasHistory: Bool = false,
                                 routingConfiguration: CodexConversation.RoutingConfiguration? = nil,
                                 resetTerminal: Bool = false,
                                 size: winsize = winsize(ws_row: 18, ws_col: 48, ws_xpixel: 0, ws_ypixel: 0),
                                 replacing previousSession: CLISession? = nil) -> Bool {
        let canRetry = previousSession?.savedCodexThread != nil
        let failureEvent = previousSession == nil || canRetry ? "startFailed" : "modelSwitchFailed"
        // IDE Codex already runs embedded because of its provider overrides. Keep the decision
        // trace separate for each process so concurrent windows cannot supply one another's IDs.
        let selectionTrace = client == "codex" && route != "native" ? try? CodexConversation.SelectionTrace() : nil
        var launch = launch
        let nativeModelRouting = routingConfiguration?.account != nil
        let router: CodexModelRouter?
        let routerContext: Int
        if client == "codex", !hasHistory, (route != "native" || nativeModelRouting), let configured = launch {
            do {
                routerContext = nativeModelRouting ? min(modelSettings.codexRouterContext, IDEModel.defaultContext) :
                    modelSettings.codexRouterContext
                let connection = try CodexModelRouter(target: route == "native" ? nil : modelSettings.codexRouterTarget(for: route),
                                                      nativeAccount: routingConfiguration?.account,
                                                      nativeModel: routingConfiguration?.model)
                router = connection
                launch = try nativeModelRouting ?
                    configured.usingNativeCodexRouter(connection, context: routerContext, statusLine: routingConfiguration?.statusLine) :
                    configured.usingCodexRouter(connection, context: routerContext, statusLine: routingConfiguration?.statusLine)
            } catch {
                selectionTrace?.remove()
                emit(failureEvent, ["id": id, "message": error.localizedDescription, "canRetry": canRetry])
                return false
            }
        } else if ModelCLILaunch.terminalModelRoutingClients.contains(client), route != "native" {
            do {
                guard let plugin = CLIPluginManager.plugin(client), let executable = CLIPluginManager.executable(for: plugin) else {
                    throw ModelSettings.Failure(message: "请先安装此 CLI。")
                }
                let target = try modelSettings.modelRouterTarget(for: route, client: client)
                let connection = try CodexModelRouter(target: target)
                do {
                    launch = try ModelCLILaunch.routed(client: client, executable: executable,
                                                       router: connection, target: target)
                } catch {
                    connection.stop()
                    throw error
                }
                router = connection
                routerContext = 0
            } catch {
                emit(failureEvent, ["id": id, "message": error.localizedDescription, "canRetry": canRetry])
                return false
            }
        } else {
            router = nil
            routerContext = 0
        }
        let cleanup = { [launch] in
            router?.stop()
            selectionTrace?.remove()
            if let folder = launch?.temporaryDirectory { try? FileManager.default.removeItem(at: folder) }
        }
        var master: Int32 = -1, slave: Int32 = -1
        guard openpty(&master, &slave, nil, nil, nil) == 0 else {
            cleanup()
            emit(failureEvent, ["id": id, "message": "无法创建 CLI 终端", "canRetry": canRetry])
            return false
        }
        let masterHandle = FileHandle(fileDescriptor: master, closeOnDealloc: true)
        let slaveHandle = FileHandle(fileDescriptor: slave, closeOnDealloc: true)
        guard fcntl(master, F_SETFL, O_NONBLOCK) == 0 else {
            cleanup()
            emit(failureEvent, ["id": id, "message": "无法配置 CLI 终端", "canRetry": canRetry])
            return false
        }
        var size = size
        _ = ioctl(master, TIOCSWINSZ, &size)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: launch?.executable ?? "/bin/zsh")
        process.arguments = (launch?.arguments ?? ["-lc", "exec " + command]) + (selectionTrace?.arguments ?? [])
        process.currentDirectoryURL = root
        var environment = ProcessInfo.processInfo.environment
        environment["TERM"] = "xterm-256color"
        environment["COLORTERM"] = "truecolor"
        environment["PATH"] = CLIPluginManager.searchPath()
        if let launch {
            for key in launch.unset { environment.removeValue(forKey: key) }
            environment.merge(launch.environment) { _, configured in configured }
        }
        if router != nil {
            // Always reach the local listener directly, including on machines configured with an HTTP proxy.
            let existing = environment["no_proxy"] ?? environment["NO_PROXY"] ?? ""
            let exclusions = existing.isEmpty ? "127.0.0.1" : existing + ",127.0.0.1"
            environment["no_proxy"] = exclusions
            environment["NO_PROXY"] = exclusions
        }
        if let selectionTrace { environment["RUST_LOG"] = selectionTrace.logFilter }
        process.environment = environment
        process.standardInput = slaveHandle
        process.standardOutput = slaveHandle
        process.standardError = slaveHandle
        let session = CLISession(process: process, master: masterHandle, client: client, project: root,
                                 route: route, providerID: launch?.providerID)
        session.modelRouter = router
        session.modelRouterContext = routerContext
        session.nativeModelRouting = nativeModelRouting
        session.selectionTrace = selectionTrace
        session.hasSubmittedInput = hasHistory
        router?.observeNativeModel { [weak self, weak session] model in
            guard let self, let session else { return }
            self.emit("nativeProcessModelObserved", ["id": id, "modelID": model], from: session)
        }
        let outputQueue = DispatchQueue(label: "com.a8.ide.cli-output", qos: .userInitiated)
        let reader = DispatchSource.makeReadSource(fileDescriptor: master, queue: outputQueue)
        let drainOutput = { [weak self] in
            var buffer = [UInt8](repeating: 0, count: 8192)
            for _ in 0..<32 {
                let count = Darwin.read(masterHandle.fileDescriptor, &buffer, buffer.count)
                if count < 0 && errno == EINTR { continue }
                if count <= 0 { return count == 0 || (errno != EAGAIN && errno != EWOULDBLOCK) }
                let data = Data(buffer.prefix(count))
                if session.client == "codex" {
                    session.outputTail.append(data)
                    if session.outputTail.count > 8192 {
                        session.outputTail.removeFirst(session.outputTail.count - 8192)
                    }
                }
                self?.emit("output", ["id": id, "text": String(decoding: data, as: UTF8.self),
                                      "data": data.base64EncodedString()], from: session)
            }
            return false
        }
        reader.setEventHandler { if drainOutput() { reader.cancel() } }
        process.terminationHandler = { [weak self] task in
            outputQueue.async {
                reader.cancel()
                _ = drainOutput()
                let tail = session.outputTail
                cleanup()
                DispatchQueue.main.async { [weak self] in
                    self?.finishCLIProcess(id: id, session: session, tail: tail, code: task.terminationStatus)
                }
            }
        }
        do {
            try process.run()
            try? slaveHandle.close()
            sessions[id] = session
            var started: [String: Any] = ["id": id, "route": route, "resetTerminal": resetTerminal,
                                          "nativeModelRouting": nativeModelRouting]
            if client != "codex", let router {
                started["modelRouting"] = true
                started["modelWire"] = router.wire.rawValue
            }
            if let model = router?.modelID ?? (route == "native" ? routingConfiguration?.model : nil) {
                started["modelID"] = model
            }
            emit("started", started)
            reader.resume()
            return true
        } catch {
            process.terminationHandler = nil
            cleanup()
            reader.cancel()
            reader.resume()
            try? slaveHandle.close()
            emit(failureEvent, ["id": id, "message": error.localizedDescription, "canRetry": canRetry])
            if previousSession == nil { emit("error", ["message": error.localizedDescription]) }
            return false
        }
    }

    private func finishCLIProcess(id: String, session: CLISession, tail: Data, code: Int32) {
        guard sessions[id] === session else { return }
        if phoneCompanion?.sessionID == id { stopPhoneCompanion() }
        session.switchTimeout?.cancel()
        session.process.terminationHandler = nil
        guard let route = session.switchRoute else {
            sessions.removeValue(forKey: id)
            emit("exit", ["id": id, "code": code])
            return
        }
        do {
            let resume = session.selectedCodexThread ?? CodexConversation.savedThreadID(from: tail)
            session.savedCodexThread = resume
            guard route == modelRoute(for: session.client) else {
                throw ModelSettings.Failure(message: "CLI 已结束，模型切换未完成。")
            }
            guard let resume else {
                throw ModelSettings.Failure(message: "Codex 没有返回选中的会话 ID。")
            }
            try continueCodex(id: id, session: session, route: route, source: resume)
        } catch {
            failCodexSwitch(id: id, session: session, message: error.localizedDescription)
        }
    }

    private func exitCodexForSwitch(id: String, session: CLISession, dismissPicker: Bool) {
        // A regular exit releases Codex's thread writer and may report the selected ID.
        writeCLIInput(Data([4]), to: session, id: id, dismissCodexPicker: dismissPicker)
        let timeout = DispatchWorkItem { [weak self, weak session] in
            guard let self, let session, self.sessions[id] === session, session.process.isRunning else { return }
            session.switchRoute = nil
            session.selectedCodexThread = nil
            session.switchTimeout = nil
            self.emit("modelSwitchFailed", ["id": id, "message": "Codex 退出超时。请结束当前操作后重试。"])
        }
        session.switchTimeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(15), execute: timeout)
    }

    private func continueCodex(id: String, session: CLISession, route: String, source: UUID) throws {
        let target = try modelLaunch(for: "codex")
        guard let plugin = CLIPluginManager.plugin("codex"), let executable = CLIPluginManager.executable(for: plugin) else {
            throw ModelSettings.Failure(message: "找不到 Codex CLI。")
        }
        let project = session.project
        let config = target.codexServerConfig
        let sourceUsesLoginShell = session.nativeModelRouting || session.route == "native"
        var environment = target.environment
        environment["PATH"] = CLIPluginManager.searchPath()
        let targetEnvironment = environment
        DispatchQueue.global(qos: .userInitiated).async { [weak self, weak session] in
            let result = Result {
                try CodexConversation.prepare(executable: executable, project: project, source: source,
                                              config: config, environment: targetEnvironment,
                                              sourceUsesLoginShell: sourceUsesLoginShell,
                                              targetUsesLoginShell: route == "native",
                                              expectedProvider: route == "native" ? nil : "a8ide")
            }
            DispatchQueue.main.async { [weak self, weak session] in
                guard let self, let session, self.sessions[id] === session, session.switchRoute == route else { return }
                do {
                    guard self.modelRoute(for: "codex") == route else {
                        throw ModelSettings.Failure(message: "目标模型已变更，请重新切换。")
                    }
                    let prepared = try result.get()
                    let launch = try self.modelLaunch(for: "codex", resume: prepared.thread)
                    session.switchRoute = nil
                    if self.startCLIProcess(id: id, root: project, command: "", client: "codex", route: route,
                                             launch: launch, hasHistory: true, resetTerminal: true, size: session.switchSize,
                                             replacing: session), prepared.shortened {
                        self.emit("notice", ["message": "已继续对话。部分较早内容、长工具输出或附件未带入目标模型。"])
                    }
                } catch {
                    self.failCodexSwitch(id: id, session: session, message: error.localizedDescription)
                }
            }
        }
    }

    private func failCodexSwitch(id: String, session: CLISession, message: String) {
        session.switchRoute = nil
        if session.savedCodexThread == nil { sessions.removeValue(forKey: id) }
        emit("startFailed", ["id": id, "message": message, "canRetry": session.savedCodexThread != nil])
    }

    private func showCodexHistory(project: URL, request: Int) {
        guard let plugin = CLIPluginManager.plugin("codex"),
              let executable = CLIPluginManager.executable(for: plugin) else {
            emit("codexHistory", ["request": request, "error": "请先安装 Codex CLI。"])
            return
        }
        let environment = ["PATH": CLIPluginManager.searchPath()]
        let preferLoginShell = modelRoute(for: "codex") == "native"
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = Result {
                try CodexConversation.list(executable: executable, project: project, environment: environment,
                                           preferLoginShell: preferLoginShell)
            }
            DispatchQueue.main.async { [weak self] in
                switch result {
                case .success(let history):
                    let rows = history.threads.map { thread -> [String: Any] in
                        ["id": thread.id.uuidString.lowercased(), "title": thread.title, "provider": thread.provider,
                         "loginShell": thread.loginShell]
                    }
                    self?.emit("codexHistory", ["request": request, "rows": rows, "partial": history.partial])
                case .failure(let error):
                    self?.emit("codexHistory", ["request": request, "error": error.localizedDescription])
                }
            }
        }
    }

    private func restoreCodex(id: String, project: URL, route: String, launch: ModelCLILaunch,
                              source: UUID, sourceUsesLoginShell: Bool) throws {
        guard let plugin = CLIPluginManager.plugin("codex"),
              let executable = CLIPluginManager.executable(for: plugin) else {
            throw ModelSettings.Failure(message: "找不到 Codex CLI。")
        }
        let request = UUID()
        pendingCodexRestores[id] = request
        let environment = launch.environment.merging(["PATH": CLIPluginManager.searchPath()]) { _, path in path }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let result = Result {
                try CodexConversation.restore(executable: executable, project: project, source: source,
                                              config: launch.codexServerConfig, environment: environment,
                                              sourceUsesLoginShell: sourceUsesLoginShell,
                                              targetUsesLoginShell: route == "native")
            }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.pendingCodexRestores.removeValue(forKey: id) == request else { return }
                do {
                    guard self.modelRoute(for: "codex") == route else {
                        throw ModelSettings.Failure(message: "目标模型已变更，请重新恢复会话。")
                    }
                    let prepared = try result.get()
                    let resumed = try self.modelLaunch(for: "codex", resume: prepared.thread)
                    if self.startCLIProcess(id: id, root: project, command: "", client: "codex", route: route,
                                            launch: resumed, hasHistory: true), prepared.shortened {
                        self.emit("notice", ["message": "已恢复对话。部分较早内容、长工具输出或附件未带入目标模型。"])
                    }
                } catch {
                    self.emit("startFailed", ["id": id, "message": error.localizedDescription])
                }
            }
        }
    }

    private func signInA8() {
        guard a8SignInSession == nil else { return }
        let providerURL: URL
        do {
            providerURL = try A8AccountAuth.providerBaseURL()
        } catch {
            emit("error", ["message": "A8 IDE 供应商地址无效"])
            return
        }
        do {
            _ = try accountAuth.signIn(openBrowser: { url in
                let id = UUID()
                let session = ASWebAuthenticationSession(url: url, callbackURLScheme: "chat.aiba.a8ide") { [weak self] callback, error in
                    Task { @MainActor in
                        guard let self, self.a8SignInSession?.id == id else { return }
                        self.a8SignInSession = nil
                        if let callback, self.accountAuth.handleCallback(callback) { return }

                        self.accountAuth.cancelSignIn()
                        if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin { return }
                        let message = callback == nil ? "无法完成 A8 登录，请重新登录" : "A8 登录回调无效，请重新登录"
                        self.emit("error", ["message": message])
                    }
                }
                session.presentationContextProvider = self
                a8SignInSession = (id, session)
                if session.start() { return true }
                a8SignInSession = nil
                return false
            }) { [weak self] result in
                guard let self else { return }
                do {
                    let authorization = try result.get()
                    let account = ModelSettings.Account(origin: authorization.origin, expiresAt: authorization.expiresAt)
                    let defaultModelID = A8AccountAuth.defaultModelID
                    _ = try self.modelSettings.authorizeA8(account: account, baseURL: providerURL,
                                                          key: authorization.key, defaultModelID: defaultModelID)
                    NSApp.activate(ignoringOtherApps: true)
                    self.window.makeKeyAndOrderFront(nil)
                    self.application.broadcast("a8Account", ["signedIn": true])
                    self.reportModelSettings(action: "authorizeA8", changed: true)
                    self.syncA8Catalog()
                } catch {
                    self.emit("a8Account", ["signedIn": self.modelSettings.a8Account != nil])
                    let message = error is URLError ? "无法连接 A8 登录服务，请重新点击头像" : error.localizedDescription
                    self.emit("error", ["message": message])
                }
            }
        } catch {
            emit("error", ["message": error.localizedDescription])
        }
    }

    private func syncA8Catalog(manual: Bool = false) {
        do {
            guard modelSettings.a8Account != nil, let revision = modelSettings.a8AccountRevision else {
                if manual { emit("notice", ["message": "请先登录 A8 账号"]) }
                return
            }
            guard application.a8CatalogSyncRevision != revision else { return }
            let now = ProcessInfo.processInfo.systemUptime
            if !manual, let attempt = application.a8CatalogAttempt, attempt.revision == revision,
               now - attempt.time < 30 { return }
            application.a8CatalogAttempt = (revision, now)
            guard let (provider, key) = try modelSettings.a8CatalogAccess() else {
                return
            }
            application.a8CatalogSyncRevision = provider.revision
            application.broadcast("a8CatalogSync", ["pending": true])
            Task { [weak self] in
                guard let self else { return }
                defer {
                    if self.application.a8CatalogSyncRevision == provider.revision {
                        self.application.a8CatalogSyncRevision = nil
                        self.application.broadcast("a8CatalogSync", ["pending": false])
                    }
                }
                do {
                    let catalog = try await ProviderModelCatalog.list(provider: provider, key: key, requireComplete: true)
                    guard self.modelSettings.a8AccountRevision == provider.revision else { return }
                    if let result = try self.modelSettings.installA8Catalog(catalog, for: provider) {
                        if result.changed { self.reportModelSettings(changed: true) }
                        if manual {
                            let message = "A8 IDE 模型已同步，新增 \(result.added) 个，移除 \(result.removed) 个。"
                            self.emit("notice", ["message": message])
                        }
                    }
                } catch {
                    guard self.modelSettings.a8AccountRevision == provider.revision else { return }
                    if manual { self.emit("notice", ["message": "暂时无法同步 A8 IDE 模型，可在供应商页面重试。"]) }
                }
            }
        } catch {
            if manual { emit("notice", ["message": "无法读取 A8 IDE 账号凭据，请重新登录后同步模型。"]) }
        }
    }

    private func performAccountAction(_ action: String) {
        if let option = A8Application.Theme(rawValue: action) {
            application.setTheme(option)
            return
        }
        switch action {
        case "profile": openAccountPage()
        case "balance": loadA8Account(open: true)
        case "recharge": openAccountPage(recharge: true)
        case "update": application.checkForUpdates()
        case "help":
            openExternal(Self.link("A8HelpURL", fallback: "https://www.aiba.chat/docs"))
        case "feedback": emit("a8FeedbackOpen", [:])
        case "contact":
            openExternal(Self.link("A8ContactURL", fallback: "https://www.aiba.chat/docs#contact"))
        case "signOut": signOutA8()
        default: break
        }
    }

    private func submitFeedback(_ body: [String: Any]) {
        guard let rawID = body["id"] as? String, let id = UUID(uuidString: rawID),
              let message = (body["message"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) else { return }
        guard !sendingFeedback else {
            emit("a8FeedbackResult", ["error": "上一条反馈仍在提交，请稍后重试"])
            return
        }
        guard !message.isEmpty, message.unicodeScalars.count <= 4000, !message.contains("\0") else {
            emit("a8FeedbackResult", ["error": "请输入 1–4000 个字符的问题描述"])
            return
        }
        do {
            let (account, key, revision) = try modelSettings.a8AccountAccess()
            sendingFeedback = true
            Task { [weak self] in
                guard let self else { return }
                defer { self.sendingFeedback = false }
                do {
                    try await A8AccountAuth.submitFeedback(at: account.origin, key: key, id: id,
                                                           message: message, build: self.buildVersion)
                    guard self.modelSettings.a8AccountRevision == revision else { return }
                    self.emit("a8FeedbackResult", ["id": id.uuidString.lowercased()])
                } catch {
                    guard self.modelSettings.a8AccountRevision == revision else { return }
                    let message = error is URLError ? "无法连接 new-api，请稍后重试" : error.localizedDescription
                    self.emit("a8FeedbackResult", ["error": message])
                }
            }
        } catch {
            emit("a8FeedbackResult", ["error": error.localizedDescription])
        }
    }

    fileprivate static func link(_ key: String, fallback: String) -> URL? {
        let value = Bundle.main.object(forInfoDictionaryKey: key) as? String ?? fallback
        guard let url = URLComponents(string: value), url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { return nil }
        return url.url
    }

    fileprivate func openExternal(_ url: URL?) {
        guard let url, NSWorkspace.shared.open(url) else {
            emit("error", ["message": "无法在浏览器中打开该页面"])
            return
        }
    }

    private func openAccountPage(recharge: Bool = false) {
        guard let account = modelSettings.a8Account,
              var page = URLComponents(url: account.origin.appendingPathComponent("a8/account"),
                                       resolvingAgainstBaseURL: false) else {
            emit("error", ["message": "请先登录 A8 账号"])
            return
        }
        if recharge { page.fragment = "a8-recharge" }
        openExternal(page.url)
    }

    private func signOutA8() {
        NSLog("A8IDE signOutA8 begin")
        do {
            let providerID = try modelSettings.signOutA8()
            NSLog("A8IDE signOutA8 cleared provider=%@", providerID ?? "nil")
            for workbench in application.workbenches {
                workbench.resetAccount(providerID)
            }
            application.broadcast("a8Account", ["signedIn": false])
            reportModelSettings(changed: true)
            emit("notice", ["message": "已退出 A8 账号"])
        } catch {
            emit("error", ["message": "退出失败：\(error.localizedDescription)"])
        }
    }

    private func resetAccount(_ providerID: String?) {
        stopPhoneCompanion()
        accountAuth.cancelSignIn()
        let signIn = a8SignInSession?.session
        a8SignInSession = nil
        signIn?.cancel()
        a8ProfileRequest += 1
        for session in sessions.values where providerID != nil && session.providerID == providerID {
            session.switchRoute = nil
            session.discardPendingInput()
            session.modelRouter?.stop()
            if session.process.isRunning { session.process.terminate() }
        }
    }

    private func loadA8Account(open: Bool = false) {
        a8ProfileRequest += 1
        let requestID = a8ProfileRequest
        emit("a8AccountProfile", ["loading": true, "open": open])
        do {
            let (account, key, revision) = try modelSettings.a8AccountAccess()
            Task { [weak self] in
                do {
                    let profile = try await A8AccountAuth.profile(at: account.origin, key: key)
                    guard let self, self.a8ProfileRequest == requestID,
                          self.modelSettings.a8AccountRevision == revision else { return }
                    let unit = profile.currencySymbol.trimmingCharacters(in: .whitespacesAndNewlines)
                    let value = profile.displayAmount.formatted(.number.precision(.fractionLength(2...6)))
                    let points = unit == "积分" || unit == "積分"
                    let amount = unit.isEmpty
                        ? profile.balance.formatted() + " Token"
                        : points ? value + " " + unit : unit + value
                    self.emit("a8AccountProfile", ["name": profile.name, "amount": amount,
                                                   "toolbarLabel": points ? unit : "余额",
                                                   "toolbarAmount": points ? value : amount])
                } catch {
                    guard let self, self.a8ProfileRequest == requestID,
                          self.modelSettings.a8AccountRevision == revision else { return }
                    let message = error is URLError ? "无法连接 A8 登录服务，请稍后重试" : error.localizedDescription
                    self.emit("a8AccountProfile", ["error": message])
                }
            }
        } catch {
            emit("a8AccountProfile", ["error": "请重新登录 A8 后查看额度"])
        }
    }

    private func reportModelSettings(action: String? = nil, imported: Int? = nil, selectionSession: String? = nil,
                                     changed: Bool = false) {
        do {
            var payload = try modelSettings.snapshot(for: modelPreferences)
            payload["action"] = action
            payload["imported"] = imported
            payload["selectionSession"] = selectionSession
            emit("modelSettings", payload)
            if changed {
                for workbench in application.workbenches where workbench !== self {
                    workbench.reportModelSettings()
                }
            }
        } catch {
            emit("modelSettingsError", ["message": error.localizedDescription])
        }
    }

    private func projectURL(_ path: String) -> URL? {
        let url = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), isDirectory.boolValue else { return nil }
        return url
    }

    private func selectProject(_ path: String) {
        application.rememberProject(path, in: self)
        window.title = URL(fileURLWithPath: path).lastPathComponent + " — A8 IDE"
        emit("projects", ["items": application.projects, "selected": path])
    }

    private func projectSetup(_ body: [String: Any], project: URL?) {
        guard let action = body["action"] as? String, let id = body["id"] as? Int else { return }
        let event: [String: Any] = ["id": id, "action": action]
        switch action {
        case "initial":
            let fileManager = FileManager.default
            var folder = fileManager.homeDirectoryForCurrentUser
            if let parent = project?.deletingLastPathComponent(), fileManager.isWritableFile(atPath: parent.path) {
                folder = parent
            }
            emit("projectSetup", event.merging(["path": folder.path]) { _, value in value })
        case "pick":
            guard window.attachedSheet == nil else {
                emit("projectSetup", event)
                return
            }
            let panel = NSOpenPanel()
            panel.title = "选择项目存放目录"
            panel.message = "可在此新建文件夹，再将其选为项目存放位置。"
            panel.prompt = "选择目录"
            panel.canChooseFiles = false
            panel.canChooseDirectories = true
            panel.canCreateDirectories = true
            if let path = body["path"] as? String, path.hasPrefix("/") {
                panel.directoryURL = projectURL(path)
            }
            panel.beginSheetModal(for: window) { [weak self] response in
                var result = event
                if response == .OK, let folder = panel.url {
                    result["path"] = folder.standardizedFileURL.resolvingSymlinksInPath().path
                }
                self?.emit("projectSetup", result)
            }
        case "create":
            let path = body["path"] as? String ?? ""
            let name = body["name"] as? String ?? ""
            projectSetupQueue.async { [weak self] in
                guard let self else { return }
                var result = event
                do {
                    guard path.hasPrefix("/"), let folder = self.projectURL(path) else {
                        throw CocoaError(.fileNoSuchFile, userInfo: [NSLocalizedDescriptionKey: "此文件夹已不存在，请重新选择位置。"])
                    }
                    let destination = try Self.createProjectDirectory(named: name, in: folder)
                    result["path"] = destination.path
                    self.emit("projectSetup", result)
                    DispatchQueue.main.async { self.selectProject(destination.path) }
                } catch {
                    result["error"] = error.localizedDescription
                    self.emit("projectSetup", result)
                }
            }
        default: return
        }
    }

    private static func createProjectDirectory(named input: String, in folder: URL) throws -> URL {
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains(":"),
              !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else {
            throw CocoaError(.fileWriteInvalidFileName, userInfo: [NSLocalizedDescriptionKey: "请输入有效的名称，名称中不能包含 / 或 :。"])
        }
        let url = folder.appendingPathComponent(name, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
        } catch let error as CocoaError where error.code == .fileWriteFileExists {
            throw CocoaError(.fileWriteFileExists, userInfo: [NSLocalizedDescriptionKey: "此位置已有同名文件或文件夹，请更换名称或位置。"])
        }
        return url
    }

    private func fileURL(_ relative: String, under root: URL) -> URL? {
        let url = root.appendingPathComponent(relative).standardizedFileURL.resolvingSymlinksInPath()
        guard url.path.hasPrefix(root.path + "/") else { return nil }
        return url
    }

    private func installCLIPlugin(_ id: String) {
        guard let plugin = CLIPluginManager.plugin(id), application.pluginInstalls[id] == nil else { return }
        guard let npm = CLIPluginManager.executable(named: "npm") else {
            emit("error", ["message": "安装 CLI 插件需要先安装 Node.js 和 npm"])
            emit("cliPluginInstallFinished", ["id": id, "success": false])
            return
        }
        do {
            let directory = CLIPluginManager.directory(for: id)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let process = Process()
            process.executableURL = URL(fileURLWithPath: npm)
            process.arguments = ["install", "--prefix", directory.path, "--no-audit", "--no-fund", plugin.package]
            if id == "claude" { process.arguments?.append("@agentclientprotocol/claude-agent-acp") }
            process.environment = ProcessInfo.processInfo.environment.merging(["PATH": CLIPluginManager.searchPath()]) { _, new in new }
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            process.terminationHandler = { [weak application] task in
                DispatchQueue.main.async {
                    application?.pluginInstalls.removeValue(forKey: id)
                    application?.broadcast("cliPluginInstallFinished", ["id": id, "success": task.terminationStatus == 0])
                    application?.broadcast("cliPlugins", ["items": CLIPluginManager.statuses()])
                }
            }
            try process.run()
            application.pluginInstalls[id] = process
            application.broadcast("cliPluginInstalling", ["id": id])
        } catch {
            emit("error", ["message": "安装失败：\(error.localizedDescription)"])
            emit("cliPluginInstallFinished", ["id": id, "success": false])
        }
    }

    private func makeConversationProcess(client: String, route: String) throws -> (ModelCLILaunch, [String]) {
        guard let plugin = CLIPluginManager.plugin(client), let executable = CLIPluginManager.executable(for: plugin) else {
            throw ModelSettings.Failure(message: "请先安装所选 CLI。")
        }
        let configured = try modelSettings.conversationLaunch(for: client, route: route, executable: executable)
        var program = executable
        var environment = configured?.environment ?? [:]
        let arguments: [String]
        switch client {
        case "codex":
            arguments = ["app-server"] + (configured?.codexServerConfig ?? [])
        case "claude":
            guard let adapter = CLIPluginManager.claudeConversationAdapter() else {
                throw ModelSettings.Failure(message: "请在 CLI 插件面板安装或更新 Claude Code 对话适配器。")
            }
            program = adapter
            environment["CLAUDE_CODE_EXECUTABLE"] = executable
            arguments = []
        case "kimi", "opencode", "kilo": arguments = ["acp"]
        case "qwen": arguments = ["--acp"] + (configured?.arguments ?? [])
        case "qoder": arguments = ["--acp"]
        default: throw ModelSettings.Failure(message: "此 CLI 尚未提供可恢复的对话接口。")
        }
        let shell = route == "native"
        let launch = ModelCLILaunch(providerID: configured?.providerID, executable: shell ? "/bin/zsh" : program,
                                   arguments: [], environment: environment, unset: configured?.unset ?? [],
                                   temporaryDirectory: configured?.temporaryDirectory)
        return (launch, shell ? ["-lc", "exec \"$@\"", "a8-conversation", program] + arguments : arguments)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let op = body["op"] as? String else { return }
        if op.hasPrefix("debug") || op == "jsError" {
            NSLog("A8IDE bridge %@ %@", op, String(describing: body))
        } else {
            NSLog("A8IDE bridge op=%@", op)
        }
        let root = (body["project"] as? String).flatMap(projectURL)
        switch op {
        case "conversationStore":
            guard message.frameInfo.isMainFrame, let root, let request = body["request"] as? Int else { return }
            let owner = conversationOwner
            application.conversationQueue.async { [weak self, weak application] in
                guard let application else { return }
                do {
                    if application.conversationStore == nil {
                        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                            .appendingPathComponent("A8 IDE", isDirectory: true)
                        application.conversationStore = try ConversationStore(url: base.appendingPathComponent("conversations.sqlite"))
                    }
                    let result = try application.conversationStore?.request(project: root.path, owner: owner, body: body) ?? [:]
                    self?.emit("conversationStore", ["request": request, "result": result])
                } catch {
                    self?.emit("conversationStore", ["request": request, "error": error.localizedDescription])
                }
            }
        case "conversationProcess":
            guard message.frameInfo.isMainFrame, let id = body["id"] as? String, UUID(uuidString: id) != nil else { return }
            switch body["action"] as? String {
            case "start":
                guard let root, let client = body["client"] as? String, let route = body["route"] as? String,
                      conversationProcesses[id] == nil, conversationProcesses.count < 8 else { return }
                do {
                    let configuration = try makeConversationProcess(client: client, route: route)
                    conversationProcesses[id] = try ConversationProcess(launch: configuration.0,
                        arguments: configuration.1, project: root) { [weak self] phase, details in
                        DispatchQueue.main.async { [weak self] in
                            guard let self, self.conversationProcesses[id] != nil else { return }
                            if phase == "exit" { self.conversationProcesses.removeValue(forKey: id) }
                            self.emit("conversationProcess", details.merging(["id": id, "phase": phase]) { _, value in value })
                        }
                    }
                    emit("conversationProcess", ["id": id, "phase": "started"])
                } catch {
                    emit("conversationProcess", ["id": id, "phase": "error", "message": error.localizedDescription])
                }
            case "write":
                if let content = body["data"] as? String, content.utf8.count <= 4 * 1024 * 1024 {
                    conversationProcesses[id]?.write(content)
                }
            case "stop":
                conversationProcesses.removeValue(forKey: id)?.stop()
            default: break
            }
        case "runMenuCommand":
            guard message.frameInfo.isMainFrame, let action = body["action"] as? String,
                  application.commandCatalog.contains(where: { $0["action"] == action }) else { return }
            runMenuAction(action)
        case "openLogin":
            guard message.frameInfo.isMainFrame, modelSettings.a8Account == nil else { return }
            signInA8()
        case "a8AccountAction":
            guard message.frameInfo.isMainFrame, let action = body["action"] as? String else { return }
            guard modelSettings.a8Account != nil else {
                emit("a8Account", ["signedIn": false])
                emit("notice", ["message": "请重新登录 A8 账号"])
                return
            }
            performAccountAction(action)
        case "submitA8Feedback":
            guard message.frameInfo.isMainFrame else { return }
            submitFeedback(body)
        case "refreshA8Account":
            guard message.frameInfo.isMainFrame else { return }
            loadA8Account()
        case "reloginA8":
            guard message.frameInfo.isMainFrame else { return }
            signInA8()
        case "rechargeA8":
            guard message.frameInfo.isMainFrame else { return }
            openAccountPage(recharge: true)
        case "modelSettings":
            guard message.frameInfo.isMainFrame else { return }
            reportModelSettings()
        case "syncA8Catalog":
            guard message.frameInfo.isMainFrame else { return }
            syncA8Catalog(manual: body["manual"] as? Bool == true)
        case "syncAutomaticCatalog":
            guard message.frameInfo.isMainFrame, let providerID = body["providerID"] as? String,
                  let revision = body["revision"] as? String else { return }
            do {
                let (provider, key) = try modelSettings.catalogAccess(for: providerID)
                guard provider.automaticProtocols == true, provider.revision == revision else {
                    throw ModelSettings.Failure(message: "供应商已变更，请重新同步模型")
                }
                Task { [weak self] in
                    guard let self else { return }
                    do {
                        let catalog = try await ProviderModelCatalog.list(provider: provider, key: key)
                        guard !catalog.isEmpty else {
                            throw ModelSettings.Failure(message: "上游没有返回模型，可手动添加")
                        }
                        let added = try self.modelSettings.installAutomaticCatalog(catalog, for: provider)
                        self.reportModelSettings(changed: true)
                        self.emit("providerCatalogSync", ["providerID": providerID, "revision": revision, "added": added])
                    } catch {
                        self.emit("providerCatalogSync", ["providerID": providerID, "revision": revision, "error": error.localizedDescription])
                    }
                }
            } catch {
                emit("providerCatalogSync", ["providerID": providerID, "revision": revision, "error": error.localizedDescription])
            }
        case "updateModelSettings":
            guard message.frameInfo.isMainFrame, let action = body["action"] as? String else { return }
            do {
                let windowChange = action == "enable" || action == "select"
                let imported: Int?
                if windowChange {
                    try modelSettings.updateWindow(&modelPreferences, action: action, body: body)
                    imported = nil
                } else {
                    imported = try modelSettings.update(action, body: body)
                }
                let selectionSession = windowChange ? body["sessionID"] as? String : nil
                if let id = selectionSession, let session = sessions[id],
                   action == "enable" || session.client == body["client"] as? String,
                   session.client == "codex" || session.modelRouter != nil {
                    session.requestedModelRoute = session.client == "codex" || modelPreferences.enabled
                        ? modelRoute(for: session.client, wire: session.modelRouter?.wire) : nil
                }
                reportModelSettings(action: action, imported: imported,
                                    selectionSession: selectionSession, changed: !windowChange)
            } catch {
                emit("modelSettingsError", ["message": error.localizedDescription])
            }
        case "testModelConnection":
            guard message.frameInfo.isMainFrame, let providerID = body["providerID"] as? String,
                  let requestID = body["requestID"] as? Int else { return }
            do {
                let (provider, key) = try modelSettings.catalogAccess(for: providerID)
                guard provider.revision == body["providerRevision"] as? String else {
                    throw ModelSettings.Failure(message: "供应商配置已变更，请重新测试。")
                }
                let model = provider.models.first { $0.id == body["modelID"] as? String }
                if body["modelID"] != nil, model == nil || model?.revision != body["modelRevision"] as? String {
                    throw ModelSettings.Failure(message: "模型配置已变更，请重新测试。")
                }
                let wire = try model.map {
                    try modelSettings.testProtocol(for: $0, provider: provider, client: body["client"] as? String)
                } ?? .chat
                Task { [weak self] in
                    do {
                        let result = try await ProviderModelCatalog.test(provider: provider.using(wire), key: key, model: model)
                        self?.emit("modelConnectionTest", ["requestID": requestID, "status": result.status,
                                                           "milliseconds": result.milliseconds, "wire": wire.rawValue])
                    } catch {
                        self?.emit("modelConnectionTest", ["requestID": requestID, "error": error.localizedDescription])
                    }
                }
            } catch {
                emit("modelConnectionTest", ["requestID": requestID, "error": error.localizedDescription])
            }
        case "syncProviderModels":
            guard message.frameInfo.isMainFrame, let providerID = body["providerID"] as? String,
                  let requestID = body["requestID"] as? Int else { return }
            do {
                let (provider, key) = try modelSettings.catalogAccess(for: providerID)
                Task { [weak self] in
                    do {
                        let models = try await ProviderModelCatalog.list(provider: provider, key: key)
                        self?.emit("providerModels", ["requestID": requestID, "revision": provider.revision,
                                                      "models": models.map(\.payload)])
                    } catch {
                        self?.emit("providerModels", ["requestID": requestID, "error": error.localizedDescription])
                    }
                }
            } catch {
                emit("providerModels", ["requestID": requestID, "error": error.localizedDescription])
            }
        case "chooseGitCloneFolder":
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            if panel.runModal() == .OK, let url = panel.url {
                emit("gitCloneFolder", ["path": url.path])
            }
        case "gitClone":
            guard let folder = body["folder"] as? String, let parent = projectURL(folder),
                  let address = body["address"] as? String, let name = body["name"] as? String else {
                emit("gitCloneResult", ["error": "目标文件夹已不存在"])
                return
            }
            application.gitQueue.async { [weak self] in
                do {
                    let destination = try GitRepository.clone(address: address, into: parent, name: name)
                    DispatchQueue.main.async {
                        guard let self else { return }
                        self.emit("gitCloneResult", ["path": destination.path])
                        self.selectProject(destination.path)
                    }
                } catch {
                    self?.emit("gitCloneResult", ["error": error.localizedDescription])
                }
            }
        case "git":
            guard let projectPath = body["project"] as? String,
                  let action = body["action"] as? String, let id = body["id"] as? Int else { return }
            application.gitQueue.async { [weak self] in
                var event: [String: Any] = ["project": projectPath, "action": action, "id": id]
                do {
                    guard let root else { throw GitRepository.Failure(message: "项目文件夹已不存在") }
                    event.merge(try GitRepository.perform(action, project: root, body: body)) { _, value in value }
                } catch {
                    event["error"] = error.localizedDescription
                }
                self?.emit("git", event)
            }
        case "listCLIPlugins":
            emit("cliPlugins", ["items": CLIPluginManager.statuses()])
        case "checkCLIExecutable":
            guard let name = body["name"] as? String else { return }
            emit("customCLIStatus", ["name": name, "path": CLIPluginManager.executable(named: name) ?? ""])
        case "installCLIPlugin":
            if let id = body["id"] as? String { installCLIPlugin(id) }
        case "projectSetup":
            guard message.frameInfo.isMainFrame else { return }
            projectSetup(body, project: root)
        case "openSavedProject":
            guard message.frameInfo.isMainFrame, let path = body["path"] as? String,
                  application.projects.contains(path) else { return }
            guard let folder = projectURL(path) else {
                emit("notice", ["message": "项目文件夹已不存在或无法访问"])
                return
            }
            selectProject(folder.path)
        case "chooseProject", "openResource":
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = op == "openResource"
            panel.allowsMultipleSelection = false
            panel.directoryURL = root
            if panel.runModal() == .OK, let url = panel.url {
                let selected = url.standardizedFileURL.resolvingSymlinksInPath()
                if !selected.hasDirectoryPath, let root, selected.path.hasPrefix(root.path + "/") {
                    emit("openResource", ["project": root.path, "path": String(selected.path.dropFirst(root.path.count + 1))])
                    return
                }
                let path = selected.hasDirectoryPath ? selected.path : selected.deletingLastPathComponent().path
                selectProject(path)
                if !selected.hasDirectoryPath {
                    emit("openResource", ["project": path, "path": selected.lastPathComponent])
                }
            }
        case "listFiles":
            guard let root else { return }
            emit("files", ["project": root.path, "items": ProjectSearch.list(root: root)])
        case "readFile":
            guard let root, let relative = body["path"] as? String else { return }
            let imageTypes = ["png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
                              "gif": "image/gif", "webp": "image/webp", "bmp": "image/bmp",
                              "ico": "image/x-icon", "avif": "image/avif"]
            let mime = imageTypes[(relative as NSString).pathExtension.lowercased()]
            let limit = mime == nil ? 2_000_000 : 8_000_000
            guard let url = fileURL(relative, under: root),
                  (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
                  let handle = try? FileHandle(forReadingFrom: url) else {
                emit("fileUnavailable", ["project": root.path, "path": relative, "message": "无法读取这个文件"])
                return
            }
            defer { try? handle.close() }
            let data: Data
            do {
                data = try handle.read(upToCount: limit) ?? Data()
            } catch {
                emit("fileUnavailable", ["project": root.path, "path": relative, "message": "无法读取这个文件"])
                return
            }
            guard data.count < limit else {
                let message = mime == nil ? "源文件超过 2 MB，无法在编辑器中打开" : "图片超过 8 MB，无法预览"
                emit("fileUnavailable", ["project": root.path, "path": relative, "message": message])
                return
            }
            if let mime {
                emit("image", ["project": root.path, "path": relative,
                               "dataURL": "data:\(mime);base64,\(data.base64EncodedString())"])
                return
            }
            guard !data.contains(0), let text = String(data: data, encoding: .utf8) else {
                emit("fileUnavailable", ["project": root.path, "path": relative,
                                         "message": "这个文件无法作为 UTF-8 文本编辑，也没有可用的预览。"])
                return
            }
            emit("file", ["project": root.path, "path": relative, "content": text])
        case "resolveDefinition":
            guard let root, let path = body["path"] as? String,
                  let symbol = body["symbol"] as? String else { return }
            let qualifier = body["qualifier"] as? String ?? ""
            let kind = body["kind"] as? String ?? "symbol"
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                if var result = DefinitionResolver.resolve(root: root, current: path,
                        symbol: symbol, qualifier: qualifier, kind: kind) {
                    result["project"] = root.path
                    result["source"] = path
                    self?.emit("definition", result)
                }
            }
        case "searchProject":
            guard let root, let query = body["query"] as? String else { return }
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let items = ProjectSearch.search(root: root, query: query)
                self?.emit("searchResults", ["project": root.path, "query": query, "items": items])
            }
        case "saveFile":
            guard let root, let relative = body["path"] as? String,
                  let content = body["content"] as? String,
                  let url = fileURL(relative, under: root) else { return }
            do {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try content.write(to: url, atomically: true, encoding: .utf8)
                emit("saved", ["path": relative])
            } catch { emit("error", ["message": error.localizedDescription]) }
        case "createFile", "createFolder":
            guard let root, let relative = body["path"] as? String,
                  let url = fileURL(relative, under: root) else {
                emit("error", ["message": "请输入项目内的相对路径"])
                return
            }
            let creatingFile = op == "createFile"
            do {
                let directory = creatingFile ? url.deletingLastPathComponent() : url
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                if creatingFile { try Data().write(to: url, options: .withoutOverwriting) }
                let path = String(url.path.dropFirst(root.path.count + 1))
                emit(creatingFile ? "fileCreated" : "folderCreated", ["path": path, "project": root.path])
            } catch { emit("error", ["message": error.localizedDescription]) }
        case "renameFile":
            guard let root, let oldPath = body["path"] as? String,
                  let newPath = body["newPath"] as? String,
                  let source = fileURL(oldPath, under: root),
                  let destination = fileURL(newPath, under: root) else { return }
            guard !FileManager.default.fileExists(atPath: destination.path) else {
                emit("error", ["message": "目标文件已存在"])
                return
            }
            do {
                try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(),
                                                        withIntermediateDirectories: true)
                try FileManager.default.moveItem(at: source, to: destination)
                emit("renamed", ["project": root.path, "path": oldPath, "newPath": newPath])
            } catch { emit("error", ["message": error.localizedDescription]) }
        case "revealInFinder":
            guard let root, let relative = body["path"] as? String else { return }
            guard let url = relative.isEmpty ? root : fileURL(relative, under: root) else { return }
            NSWorkspace.shared.activateFileViewerSelecting([url])
        case "copyText":
            guard let text = body["text"] as? String else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        case "copyItems":
            guard message.frameInfo.isMainFrame, let root, let relative = body["path"] as? String,
                  let source = fileURL(relative, under: root),
                  FileManager.default.fileExists(atPath: source.path) else { return }
            let pasteboard = NSPasteboard.general
            pasteboard.clearContents()
            guard pasteboard.writeObjects([source as NSURL]) else {
                emit("error", ["message": "无法写入文件剪贴板"])
                return
            }
            let moving = body["mode"] as? String == "cut"
            application.cutFile = moving ? (root, relative, pasteboard.changeCount) : nil
            emit("notice", ["message": (moving ? "已剪切 " : "已复制 ") + source.lastPathComponent])
        case "pasteItems":
            guard message.frameInfo.isMainFrame, let root, let target = body["target"] as? String,
                  let destinationDirectory = target.isEmpty ? root : fileURL(target, under: root) else { return }
            let pasteboard = NSPasteboard.general
            let sources: [(url: URL, movePath: String?)]
            let usingCutClipboard: Bool
            if let paths = body["paths"] as? [String] {
                let moving = body["mode"] as? String == "cut"
                sources = paths.compactMap { relative in
                    fileURL(relative, under: root).map { ($0, moving ? relative : nil) }
                }
                usingCutClipboard = false
            } else if let cutFile = application.cutFile, cutFile.project.path == root.path,
                      cutFile.changeCount == pasteboard.changeCount,
                      let source = fileURL(cutFile.path, under: root) {
                sources = [(source, cutFile.path)]
                usingCutClipboard = true
            } else {
                let urls = pasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
                guard !urls.isEmpty else {
                    emit("notice", ["message": "剪贴板里没有文件"])
                    return
                }
                sources = urls.map { ($0.standardizedFileURL, nil) }
                usingCutClipboard = false
            }
            let manager = FileManager.default
            var isDirectory: ObjCBool = false
            guard manager.fileExists(atPath: destinationDirectory.path, isDirectory: &isDirectory), isDirectory.boolValue else {
                emit("error", ["message": "粘贴目标文件夹已不存在"])
                return
            }
            var moves: [[String: String]] = []
            defer {
                if usingCutClipboard && !moves.isEmpty { application.cutFile = nil }
                emit("pasted", ["project": root.path, "moves": moves])
            }
            do {
                for (source, movePath) in sources {
                    let resolvedSource = source.resolvingSymlinksInPath().path
                    if destinationDirectory.path == resolvedSource || destinationDirectory.path.hasPrefix(resolvedSource + "/") {
                        emit("error", ["message": "不能把文件夹粘贴到它自己里面"])
                        continue
                    }
                    if movePath != nil && source.deletingLastPathComponent().path == destinationDirectory.path { continue }
                    let base = source.deletingPathExtension().lastPathComponent
                    let ext = source.pathExtension
                    var destination = destinationDirectory.appendingPathComponent(source.lastPathComponent)
                    var copyIndex = 0
                    while manager.fileExists(atPath: destination.path) {
                        copyIndex += 1
                        let suffix = copyIndex == 1 ? " copy" : " copy \(copyIndex)"
                        destination = destinationDirectory.appendingPathComponent(ext.isEmpty ? base + suffix : base + suffix + "." + ext)
                    }
                    if let movePath {
                        try manager.moveItem(at: source, to: destination)
                        moves.append(["path": movePath, "newPath": String(destination.path.dropFirst(root.path.count + 1))])
                    } else {
                        try manager.copyItem(at: source, to: destination)
                    }
                }
            } catch {
                emit("error", ["message": error.localizedDescription])
            }
        case "deleteFile":
            guard let root, let relative = body["path"] as? String,
                  let url = fileURL(relative, under: root) else { return }
            do {
                try FileManager.default.trashItem(at: url, resultingItemURL: nil)
                emit("deleted", ["path": relative, "project": root.path])
            } catch { emit("error", ["message": error.localizedDescription]) }
        case "codexHistory":
            guard message.frameInfo.isMainFrame, let root, let request = body["request"] as? Int else { return }
            showCodexHistory(project: root, request: request)
        case "startProcess":
            guard message.frameInfo.isMainFrame, let root, let id = body["id"] as? String, let command = body["command"] as? String,
                  let client = body["client"] as? String, var route = body["route"] as? String,
                  sessions[id] == nil, pendingCodexRestores[id] == nil else { return }
            let launch: ModelCLILaunch?
            do {
                if client == "codex", route != "native", let selected = modelRoute(for: client), selected != "native" {
                    route = selected
                }
                guard route == modelRoute(for: client) else {
                    throw ModelSettings.Failure(message: "模型设置已变更，请选择模型后新建会话")
                }
                let useRoutedLaunch = route != "native" && ModelCLILaunch.terminalModelRoutingClients.contains(client)
                launch = !useRoutedLaunch && (modelPreferences.enabled || client == "codex")
                    ? try modelLaunch(for: client) : nil
                if let recovery = body["recovery"] as? [String: Any] {
                    guard client == "codex", let launch,
                          let source = (recovery["id"] as? String).flatMap(UUID.init(uuidString:)),
                          let loginShell = recovery["loginShell"] as? Bool else {
                        throw ModelSettings.Failure(message: "无效的 Codex 会话。")
                    }
                    try restoreCodex(id: id, project: root, route: route, launch: launch,
                                     source: source, sourceUsesLoginShell: loginShell)
                    return
                }
            } catch {
                emit("startFailed", ["id": id, "message": error.localizedDescription])
                return
            }
            if client == "codex", let launch,
               let plugin = CLIPluginManager.plugin(client), let executable = CLIPluginManager.executable(for: plugin) {
                let request = UUID()
                pendingCodexRestores[id] = request
                let environment = ["PATH": CLIPluginManager.searchPath()]
                let launchRoute = route
                let native = launchRoute == "native"
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    let routingConfiguration = try? CodexConversation.configurationForModelRouting(
                        executable: executable, project: root, environment: environment, native: native)
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.pendingCodexRestores.removeValue(forKey: id) == request else { return }
                        self.startCLIProcess(id: id, root: root, command: command, client: client, route: launchRoute,
                                             launch: launch, routingConfiguration: routingConfiguration)
                    }
                }
                return
            }
            startCLIProcess(id: id, root: root, command: command, client: client, route: route, launch: launch)
        case "switchProcessModel":
            let recoverProvider = body["recoverProvider"] as? Bool == true
            guard message.frameInfo.isMainFrame, let id = body["id"] as? String,
                  let route = body["route"] as? String, let session = sessions[id],
                  session.client == "codex" || (session.modelRouter != nil && route != "native" && !recoverProvider),
                  session.route != route || session.savedCodexThread != nil || recoverProvider ||
                    (route == "native" && body["repairHistory"] as? Bool == true),
                  session.switchRoute == nil,
                  route == modelRoute(for: session.client, wire: session.modelRouter?.wire) else {
                if message.frameInfo.isMainFrame, let id = body["id"] as? String {
                    emit("modelSwitchFailed", ["id": id, "message": "当前 CLI 会话无法切换模型。"])
                }
                return
            }
            if let source = session.savedCodexThread {
                session.switchRoute = route
                do {
                    try continueCodex(id: id, session: session, route: route, source: source)
                } catch {
                    failCodexSwitch(id: id, session: session, message: error.localizedDescription)
                }
                return
            }
            guard session.process.isRunning else {
                emit("modelSwitchFailed", ["id": id, "message": "CLI 会话已经退出。"])
                return
            }
            if !recoverProvider {
                guard body["busy"] as? Bool != true, session.canSwitchModel else {
                    emit("modelSwitchFailed", ["id": id, "message": "请等 CLI 当前操作结束，再切换模型。"])
                    return
                }
                guard (session.client == "codex" && !session.hasDraftInput) || body["composerEmpty"] as? Bool == true else {
                    emit("modelSwitchFailed", ["id": id, "message": "请清空 CLI 输入框里的草稿，再切换模型。"])
                    return
                }
                if session.route != route, let router = session.modelRouter {
                    do {
                        let target = route == "native" ? nil : try modelSettings.modelRouterTarget(for: route, client: session.client)
                        if target.map({ $0.model.context >= session.modelRouterContext }) ?? session.nativeModelRouting,
                           try router.select(target) {
                            session.route = route
                            session.requestedModelRoute = nil
                            session.hasDraftInput = false
                            session.providerID = target?.provider.id
                            var selected: [String: Any] = ["id": id, "route": route]
                            if let model = router.modelID { selected["modelID"] = model }
                            emit("processModelSelected", selected)
                            return
                        }
                    } catch {
                        emit("modelSwitchFailed", ["id": id, "message": error.localizedDescription])
                        return
                    }
                }
            }
            guard session.client == "codex" else {
                emit("modelSwitchFailed", ["id": id, "message": "当前 CLI 会话无法原地切换到所选模型。"])
                return
            }
            _ = ioctl(session.master.fileDescriptor, TIOCGWINSZ, &session.switchSize)
            if !session.hasSubmittedInput && !recoverProvider {
                do {
                    let launch = try modelLaunch(for: session.client)
                    if startCLIProcess(id: id, root: session.project, command: "",
                                       client: session.client, route: route, launch: launch, resetTerminal: true,
                                       size: session.switchSize, replacing: session) {
                        session.discardPendingInput()
                        let process = session.process
                        if process.isRunning { process.terminate() }
                        DispatchQueue.main.asyncAfter(deadline: .now() + .seconds(2)) { [weak process] in
                            if let process, process.isRunning { _ = kill(process.processIdentifier, SIGKILL) }
                        }
                    }
                } catch {
                    emit("modelSwitchFailed", ["id": id, "message": error.localizedDescription])
                }
                return
            }
            if recoverProvider, let selected = body["selectedThread"] as? String {
                guard let thread = UUID(uuidString: selected) else {
                    emit("modelSwitchFailed", ["id": id, "message": "无法确认 Codex 选中的会话 ID。"])
                    return
                }
                session.selectedCodexThread = thread
            }
            if recoverProvider && body["fromCommandCenter"] as? Bool == true {
                guard let trace = session.selectionTrace, let offset = session.codexSelectionOffset else {
                    emit("modelSwitchFailed", ["id": id, "message": "无法确认 Codex 选中的会话 ID。"])
                    return
                }
                session.codexSelectionOffset = nil
                let dismissPicker = body["dismissPicker"] as? Bool == true
                // Codex writes its trace asynchronously. Let the selection request reach the file.
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(100)) { [weak self, weak session] in
                    guard let self, let session, self.sessions[id] === session,
                          session.process.isRunning, session.switchRoute == nil else { return }
                    guard self.modelRoute(for: session.client) == route,
                          let thread = trace.selectedThread(after: offset) else {
                        self.emit("modelSwitchFailed", ["id": id, "message": "无法确认 Codex 选中的会话 ID。"])
                        return
                    }
                    session.selectedCodexThread = thread
                    session.switchRoute = route
                    self.exitCodexForSwitch(id: id, session: session, dismissPicker: dismissPicker)
                }
                return
            }
            session.switchRoute = route
            exitCodexForSwitch(id: id, session: session, dismissPicker: false)
        case "startTerminal":
            guard let root, let id = body["id"] as? String,
                  terminalSessions[id] == nil else { return }
            guard let launcher = Bundle.main.url(forAuxiliaryExecutable: "ProjectShell") else {
                emit("error", ["message": "找不到项目终端启动程序"])
                return
            }
            let shell = body["shell"] as? String == "bash" ? "/bin/bash" : "/bin/zsh"
            var master: Int32 = -1, slave: Int32 = -1
            guard openpty(&master, &slave, nil, nil, nil) == 0 else {
                emit("error", ["message": "无法创建终端"])
                return
            }
            let masterHandle = FileHandle(fileDescriptor: master, closeOnDealloc: true)
            let slaveHandle = FileHandle(fileDescriptor: slave, closeOnDealloc: true)
            var size = winsize(ws_row: UInt16(max(1, body["rows"] as? Int ?? 24)),
                               ws_col: UInt16(max(2, body["cols"] as? Int ?? 80)),
                               ws_xpixel: 0, ws_ypixel: 0)
            _ = ioctl(master, TIOCSWINSZ, &size)
            let process = Process()
            process.executableURL = launcher
            process.arguments = [shell]
            if let relative = body["cwd"] as? String, !relative.isEmpty, let directory = fileURL(relative, under: root) {
                var isDirectory: ObjCBool = false
                process.currentDirectoryURL = FileManager.default.fileExists(atPath: directory.path, isDirectory: &isDirectory) && isDirectory.boolValue ? directory : root
            } else {
                process.currentDirectoryURL = root
            }
            var environment = ProcessInfo.processInfo.environment
            environment["TERM"] = "xterm-256color"
            process.environment = environment
            process.standardInput = slaveHandle
            process.standardOutput = slaveHandle
            process.standardError = slaveHandle
            masterHandle.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                if data.isEmpty {
                    handle.readabilityHandler = nil
                    DispatchQueue.main.async { [weak self] in
                        guard self?.terminalSessions[id]?.master === handle else { return }
                        // Release the controlling terminal on hangup so the shell can finish exiting.
                        try? handle.close()
                    }
                    return
                }
                self?.emit("terminalBytes", ["id": id, "data": data.base64EncodedString()])
            }
            process.terminationHandler = { [weak self] task in
                self?.emit("terminalExit", ["id": id, "code": task.terminationStatus])
                DispatchQueue.main.async {
                    masterHandle.readabilityHandler = nil
                    try? masterHandle.close()
                    self?.terminalSessions.removeValue(forKey: id)
                }
            }
            do {
                try process.run()
                try? slaveHandle.close()
                terminalSessions[id] = (process, masterHandle)
                emit("terminalStarted", ["id": id])
            } catch {
                masterHandle.readabilityHandler = nil
                try? masterHandle.close()
                try? slaveHandle.close()
                emit("error", ["message": error.localizedDescription])
            }
        case "terminalInput":
            guard let id = body["id"] as? String, let data = body["data"] as? String,
                  let session = terminalSessions[id] else { return }
            try? session.master.write(contentsOf: Data(data.utf8))
        case "terminalResize":
            guard let id = body["id"] as? String, let session = terminalSessions[id] else { return }
            var size = winsize(ws_row: UInt16(max(1, body["rows"] as? Int ?? 24)),
                               ws_col: UInt16(max(2, body["cols"] as? Int ?? 80)),
                               ws_xpixel: 0, ws_ypixel: 0)
            _ = ioctl(session.master.fileDescriptor, TIOCSWINSZ, &size)
        case "terminalTerminate":
            guard let id = body["id"] as? String, let session = terminalSessions[id] else { return }
            if session.process.isRunning { session.process.terminate() }
        case "sendProcess":
            guard message.frameInfo.isMainFrame, let id = body["id"] as? String, let text = body["text"] as? String,
                  let session = sessions[id], session.switchRoute == nil,
                  modelSettings.canUse(route: session.route, for: session.client) else {
                if message.frameInfo.isMainFrame, let id = body["id"] as? String {
                    emit("processInputFailed", ["id": id, "message": "CLI 会话已退出或模型已切换，请重新发送。"])
                }
                return
            }
            guard !requiresModelChange(session) else {
                emit("processInputFailed", ["id": id, "message": "请先完成模型切换。"])
                return
            }
            submitCLIInput(text, to: session, id: id)
        case "processInput":
            guard message.frameInfo.isMainFrame, let id = body["id"] as? String, let data = body["data"] as? String,
                  let session = sessions[id], session.switchRoute == nil,
                  modelSettings.canUse(route: session.route, for: session.client) else { return }
            if requiresModelChange(session), body["userInput"] as? Bool == true,
               !["\u{1b}", "\u{03}", "\u{15}", "\u{7f}", "\u{08}"].contains(data) { return }
            if body["userInput"] as? Bool == true {
                session.recordTerminalInput(data)
                if session.client == "codex", body["codexSelection"] as? Bool == true,
                   ["\r", "\n", "\u{1b}[13u"].contains(data) {
                    session.hasSubmittedInput = true
                    session.codexSelectionOffset = session.selectionTrace?.offset()
                }
            }
            writeCLIInput(Data(data.utf8), to: session, id: id)
        case "resizeProcess":
            guard let id = body["id"] as? String, let session = sessions[id] else { return }
            let fd = session.master.fileDescriptor
            var size = winsize(ws_row: UInt16(clamping: max(1, body["rows"] as? Int ?? 18)),
                               ws_col: UInt16(clamping: max(2, body["cols"] as? Int ?? 48)),
                               ws_xpixel: 0, ws_ypixel: 0)
            var previous = winsize()
            if ioctl(fd, TIOCGWINSZ, &previous) == 0,
               previous.ws_row == size.ws_row, previous.ws_col == size.ws_col { return }
            guard ioctl(fd, TIOCSWINSZ, &size) == 0 else { return }
            // Process can attach the slave streams without creating a foreground PTY group.
            if tcgetpgrp(fd) <= 0 && session.process.isRunning {
                _ = kill(session.process.processIdentifier, SIGWINCH)
            }
        case "terminateProcess":
            guard let id = body["id"] as? String else { return }
            pendingCodexRestores.removeValue(forKey: id)
            guard let session = sessions[id] else { return }
            session.switchTimeout?.cancel()
            session.switchRoute = nil
            session.discardPendingInput()
            session.modelRouter?.stop()
            if session.process.isRunning { session.process.terminate() }
            else { sessions.removeValue(forKey: id) }
        default: break
        }
    }
}

final class A8Application: NSObject, NSApplicationDelegate {
    fileprivate private(set) var workbenches: [A8IDE] = []
    private var shortcutMonitor: Any?
    fileprivate let modelSettings = ModelSettings()
    fileprivate let buildVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "未标记"
    fileprivate let gitQueue = DispatchQueue(label: "com.a8.ide.git", qos: .userInitiated)
    fileprivate let conversationQueue = DispatchQueue(label: "com.a8.ide.conversations", qos: .utility)
    fileprivate var conversationStore: ConversationStore?
    fileprivate var pluginInstalls: [String: Process] = [:]
    fileprivate var cutFile: (project: URL, path: String, changeCount: Int)?
    fileprivate var a8CatalogSyncRevision: String?
    fileprivate var a8CatalogAttempt: (revision: String, time: TimeInterval)?
    fileprivate private(set) var projects = UserDefaults.standard.stringArray(forKey: "projects") ?? []
    fileprivate private(set) var commandCatalog: [[String: String]] = []
    #if A8_SPARKLE
    private var updateController: SPUStandardUpdaterController?
    #else
    private var checkingForUpdates = false
    private var pendingUpdateTag: String?
    private static let repository = "https://github.com/aiba-a8/a8-ide"
    #endif

    fileprivate enum Theme: String {
        case system, dark, navy, light

        var appearance: NSAppearance? {
            switch self {
            case .system: return nil
            case .dark, .navy: return NSAppearance(named: .darkAqua)
            case .light: return NSAppearance(named: .aqua)
            }
        }
    }
    fileprivate private(set) var theme = UserDefaults.standard.string(forKey: "ideTheme").flatMap(Theme.init(rawValue:)) ?? .dark

    private var activeWorkbench: A8IDE? {
        let window = NSApp.keyWindow ?? NSApp.mainWindow
        return workbenches.first { $0.window === window } ?? workbenches.last
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.appearance = theme.appearance
        if let iconURL = Bundle.main.url(forResource: "A8-Icon", withExtension: "png"),
           let icon = NSImage(contentsOf: iconURL) { NSApp.applicationIconImage = icon }
        buildMenuBar()
        shortcutMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, let workbench = self.workbenches.first(where: { $0.window === event.window }) else { return event }
            return workbench.handleShortcutChord(event)
        }
        newWindow()
        startUpdateChecks()
    }

    fileprivate func newWindow() {
        let workbench = A8IDE(application: self)
        workbenches.append(workbench)
        workbench.openWindow()
    }

    fileprivate func removeWindow(_ workbench: A8IDE) {
        workbenches.removeAll { $0 === workbench }
    }

    fileprivate func cycleWindows(forward: Bool) -> Bool {
        let visible = workbenches.filter { $0.window.isVisible && !$0.window.isMiniaturized }
        guard visible.count > 1, let current = visible.firstIndex(where: { $0.window.isKeyWindow }) else { return false }
        let offset = forward ? 1 : visible.count - 1
        visible[(current + offset) % visible.count].window.makeKeyAndOrderFront(nil)
        return true
    }

    fileprivate func rememberProject(_ path: String, in workbench: A8IDE) {
        guard !projects.contains(path) else { return }
        projects.append(path)
        UserDefaults.standard.set(projects, forKey: "projects")
        for other in workbenches where other !== workbench {
            other.emit("projects", ["items": projects])
        }
    }

    fileprivate func broadcast(_ type: String, _ payload: [String: Any]) {
        for workbench in workbenches { workbench.emit(type, payload) }
    }

    fileprivate func setTheme(_ option: Theme) {
        theme = option
        UserDefaults.standard.set(option.rawValue, forKey: "ideTheme")
        NSApp.appearance = option.appearance
        broadcast("appTheme", ["theme": option.rawValue])
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let shortcutMonitor { NSEvent.removeMonitor(shortcutMonitor) }
        workbenches.forEach { $0.stopProcesses() }
        pluginInstalls.values.forEach { if $0.isRunning { $0.terminate() } }
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !workbenches.isEmpty else { return .terminateNow }
        let all = DispatchGroup()
        for workbench in workbenches {
            all.enter()
            workbench.flushConversation { all.leave() }
        }
        all.notify(queue: .main) { sender.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }

    private func buildMenuBar() {
        let bar = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            item.submenu = menu
            bar.addItem(item)
            return menu
        }
        func item(_ menu: NSMenu, _ title: String, _ identifier: String,
                  _ key: String = "", _ modifiers: NSEvent.ModifierFlags = [.command], display: String? = nil) {
            let entry = NSMenuItem(title: title, action: #selector(performMenuAction(_:)), keyEquivalent: key)
            entry.target = self
            entry.representedObject = identifier
            if !key.isEmpty { entry.keyEquivalentModifierMask = modifiers }
            menu.addItem(entry)
            let labels: [(NSEvent.ModifierFlags, String)] = [(.control, "⌃"), (.option, "⌥"), (.shift, "⇧"), (.command, "⌘")]
            let shortcut = display ?? (key.isEmpty ? "" : labels.filter { modifiers.contains($0.0) }.map(\.1).joined() + key.uppercased())
            commandCatalog.append(["action": identifier, "title": title, "group": menu.title, "shortcut": shortcut])
        }

        let appMenu = submenu("A8 IDE")
        item(appMenu, "关于 A8 IDE", "about")
        item(appMenu, "检查更新…", "checkForUpdates")
        item(appMenu, "连接 Android 手机…", "connectPhone")
        item(appMenu, "断开 Android 手机", "disconnectPhone")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 A8 IDE", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 A8 IDE", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let file = submenu("文件")
        item(file, "新建窗口", "newWindow")
        item(file, "新建项目…", "newProject")
        item(file, "新建文件…", "newFile", "n")
        item(file, "克隆 Git 仓库…", "gitClone")
        item(file, "新建文件夹…", "newFolder")
        file.addItem(.separator())
        item(file, "打开文件或文件夹…", "openResource", "o")
        item(file, "打开项目文件夹…", "openProject")
        item(file, "快速打开文件…", "quickOpen", "p")
        file.addItem(.separator())
        item(file, "保存", "save", "s")
        item(file, "重命名文件…", "renameFile")
        item(file, "将文件移到废纸篓…", "deleteFile")
        file.addItem(.separator())
        item(file, "关闭编辑器", "closeEditor", "w")
        item(file, "关闭所有编辑器", "closeAllEditors", display: "⌘K ⌘W")
        item(file, "重新打开关闭的文件", "reopenEditor", "t", [.command, .shift])

        let edit = submenu("编辑")
        item(edit, "撤销", "undo", "z")
        item(edit, "重做", "redo", "z", [.command, .shift])
        edit.addItem(.separator())
        item(edit, "剪切", "cut", "x")
        item(edit, "复制", "copy", "c")
        item(edit, "粘贴", "paste", "v")
        edit.addItem(.separator())
        item(edit, "查找", "find", "f")
        item(edit, "替换", "replace", "f", [.command, .option])
        item(edit, "查找下一个", "findNext", "g")
        item(edit, "查找上一个", "findPrevious", "g", [.command, .shift])
        item(edit, "在项目中查找", "searchProject", "f", [.command, .shift])
        edit.addItem(.separator())
        item(edit, "切换行注释", "toggleComment", display: "⌘/")
        item(edit, "增加行缩进", "indentLines", display: "⌘]")
        item(edit, "减少行缩进", "outdentLines", display: "⌘[")
        item(edit, "上移行", "moveLineUp", display: "⌥↑")
        item(edit, "下移行", "moveLineDown", display: "⌥↓")
        item(edit, "向上复制行", "copyLineUp", display: "⇧⌥↑")
        item(edit, "向下复制行", "copyLineDown", display: "⇧⌥↓")
        item(edit, "删除当前行", "deleteLine", display: "⇧⌘K")

        let selection = submenu("选择")
        item(selection, "全选", "selectAll", "a")
        item(selection, "选择当前行", "selectLine", display: "⌘L")

        let view = submenu("查看")
        item(view, "命令面板…", "commandPalette", "p", [.command, .shift], display: "⇧⌘P / F1")
        item(view, "切换资源管理器侧栏", "toggleSidebar", "b")
        item(view, "资源管理器", "showFiles", "e", [.command, .shift])
        item(view, "搜索", "searchProject")
        item(view, "源代码管理", "showSourceControl", "g", [.control, .shift])
        item(view, "与 AI 对话", "focusChat", "i", [.control, .command])
        item(view, "新建 AI 会话", "newAISession", display: "⌘N（聚焦对话输入框时）")
        item(view, "Editor 内 AI 编码", "inlineAI", display: "⌘I")
        item(view, "选择 AI 模型", "pickChatModel", display: "⌥⌘.")
        item(view, "切换 AI 对话", "toggleChat")
        item(view, "CLI 插件", "showPlugins")
        view.addItem(.separator())
        item(view, "切换终端面板", "toggleTerminal", "`", [.control])
        item(view, "最大化终端", "maximizeTerminal")
        item(view, "切换 Markdown 预览", "toggleMarkdownPreview", "v", [.command, .shift])
        item(view, "切换文件预览", "togglePreview")
        view.addItem(.separator())
        item(view, "放大", "zoomIn", "=")
        item(view, "缩小", "zoomOut", "-")
        item(view, "重置缩放", "zoomReset", display: "⌘Numpad0")

        let go = submenu("转到")
        item(go, "返回上一个位置", "goBack", display: "⌃-")
        item(go, "前进到下一个位置", "goForward", display: "⌃⇧-")
        item(go, "转到定义", "goToDefinition", String(UnicodeScalar(NSF12FunctionKey)!), [], display: "F12")
        item(go, "转到行…", "goToLine", "g", [.control])
        go.addItem(.separator())
        item(go, "下一个编辑器", "nextEditor", "\t", [.control], display: "⌃Tab")
        item(go, "上一个编辑器", "previousEditor", "\t", [.control, .shift], display: "⌃⇧Tab")

        let run = submenu("运行")
        item(run, "运行当前文件", "runFile")

        let terminal = submenu("终端")
        item(terminal, "新建终端", "newTerminal", "`", [.control, .shift])
        item(terminal, "拆分终端", "splitTerminal", display: "⌘\\ / ⌃⇧5（终端聚焦时）")
        item(terminal, "清屏", "clearTerminal")
        item(terminal, "终止当前终端", "killTerminal")
        item(terminal, "切换终端面板", "toggleTerminal")

        let windowMenu = submenu("窗口")
        item(windowMenu, "最小化", "minimize", "m")
        item(windowMenu, "切换全屏", "fullscreen", "f", [.control, .command])
        item(windowMenu, "下一个窗口", "nextWindow", "`")
        item(windowMenu, "上一个窗口", "previousWindow", "`", [.command, .shift])

        let help = submenu("帮助")
        item(help, "键盘快捷键", "shortcuts", display: "⌘K ⌘S")
        NSApp.mainMenu = bar
        NSApp.windowsMenu = windowMenu
    }

    @objc private func performMenuAction(_ sender: NSMenuItem) {
        guard let action = sender.representedObject as? String else { return }
        activeWorkbench?.runMenuAction(action, sender: sender)
    }

    private func startUpdateChecks() {
        #if A8_SPARKLE
        updateController = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: nil)
        #else
        checkForUpdates(automatically: true)
        Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            self?.checkForUpdates(automatically: true)
        }
        #endif
    }

    func checkForUpdates() {
        #if A8_SPARKLE
        updateController?.checkForUpdates(nil)
        #else
        checkForUpdates(automatically: false)
        #endif
    }

    #if !A8_SPARKLE
    private struct Release: Decodable {
        let tag_name: String
    }

    private func checkForUpdates(automatically: Bool) {
        if automatically {
            showPendingUpdate()
            let lastCheck = UserDefaults.standard.object(forKey: "A8LastReleaseCheck") as? Date
            if let lastCheck, Date().timeIntervalSince(lastCheck) < 86_400 { return }
        }
        guard !checkingForUpdates else { return }
        checkingForUpdates = true
        UserDefaults.standard.set(Date(), forKey: "A8LastReleaseCheck")
        if !automatically { activeWorkbench?.emit("notice", ["message": "正在检查更新…"]) }
        Task { @MainActor in
            defer { checkingForUpdates = false }
            let alert = NSAlert()
            alert.messageText = "检查更新"
            do {
                guard let url = A8IDE.link("A8ReleaseAPIURL",
                    fallback: "https://api.github.com/repos/aiba-a8/a8-ide/releases/latest") else {
                    throw URLError(.badURL)
                }
                let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
                let (data, response) = try await URLSession.shared.data(for: request)
                guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                    throw URLError(.badServerResponse)
                }
                let tag = try JSONDecoder().decode(Release.self, from: data).tag_name
                let latest = tag.hasPrefix("v") ? String(tag.dropFirst()) : tag
                let format = #"^[0-9]{8}\.[0-9]{6}$"#
                if latest.range(of: format, options: .regularExpression) != nil,
                   buildVersion.range(of: format, options: .regularExpression) != nil {
                    if automatically {
                        pendingUpdateTag = latest > buildVersion ? tag : nil
                        showPendingUpdate()
                        return
                    }
                    pendingUpdateTag = nil
                    alert.informativeText = latest > buildVersion
                        ? "发现新版本 \(tag)\n当前 Build \(buildVersion)" : "当前 Build \(buildVersion) 已是最新版本。"
                } else {
                    guard !automatically else { return }
                    alert.informativeText = "当前 Build \(buildVersion)\n最新发布：\(tag)"
                }
            } catch {
                guard !automatically else { return }
                alert.informativeText = "暂时无法获取发布信息。\n当前 Build \(buildVersion)"
            }
            showReleaseAlert(alert, dismissTitle: "关闭")
        }
    }

    func showPendingUpdate() {
        guard let tag = pendingUpdateTag, NSApp.isActive,
              let window = activeWorkbench?.window, window.isKeyWindow, window.attachedSheet == nil else { return }
        pendingUpdateTag = nil
        let alert = NSAlert()
        alert.messageText = "发现新版本 \(tag)"
        alert.informativeText = "当前 Build \(buildVersion)"
        showReleaseAlert(alert, dismissTitle: "稍后提醒")
    }

    private func showReleaseAlert(_ alert: NSAlert, dismissTitle: String) {
        guard let workbench = activeWorkbench else { return }
        alert.addButton(withTitle: "打开发布页")
        alert.addButton(withTitle: dismissTitle)
        alert.beginSheetModal(for: workbench.window) { [weak workbench] result in
            if result == .alertFirstButtonReturn {
                workbench?.openExternal(A8IDE.link("A8ReleasesURL", fallback: Self.repository + "/releases"))
            }
        }
    }
    #endif

}

#if A8_SPARKLE
extension A8Application: SPUUpdaterDelegate {
    func updater(_ updater: SPUUpdater, shouldPostponeRelaunchForUpdate item: SUAppcastItem,
                 untilInvokingBlock installHandler: @escaping () -> Void) -> Bool {
        guard !workbenches.isEmpty else { return false }
        let saves = DispatchGroup()
        for workbench in workbenches {
            saves.enter()
            workbench.web.evaluateJavaScript("window.flushPendingSave?.()") { _, _ in saves.leave() }
        }
        saves.notify(queue: .main, execute: installHandler)
        return true
    }
}
#endif

@main
struct A8Main {
    static func main() {
        let app = NSApplication.shared
        let delegate = A8Application()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }
}
