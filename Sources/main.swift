import Cocoa
import WebKit
import PDFKit
import UniformTypeIdentifiers

let appSupport: URL = {
    let u = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("FilmFlow Workflow", isDirectory: true)
    try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
    return u
}()
let autosaveURL = appSupport.appendingPathComponent("autosave.ffworkflow")
let baseTemplateURL = appSupport.appendingPathComponent("plantilla-base.ffworkflow")
let libraryURL: URL = {
    let u = appSupport.appendingPathComponent("Proyectos", isDirectory: true)
    try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
    return u
}()
let lastProjectURL = appSupport.appendingPathComponent("ultimo-proyecto.txt")
let kvURL = appSupport.appendingPathComponent("kv", isDirectory: true)
let ioQueue = DispatchQueue(label: "com.filmflowtv.workflow.io", qos: .userInitiated)
func safeID(_ s: String) -> String { String(s.filter { $0.isLetter || $0.isNumber || $0 == "-" }.prefix(64)) }

// MARK: - Importación única desde iCloud Drive (solo lectura)
// Lee la copia antigua en iCloud Drive/FilmFlow Workflow/Proyectos y copia a la biblioteca local
// solo lo que no existe o es más nuevo. Nunca escribe, mueve ni borra nada en las carpetas de iCloud.
enum ICloudImport {
    static let fm = FileManager.default
    static var dir: URL {
        fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Mobile Documents/com~apple~CloudDocs/FilmFlow Workflow/Proyectos", isDirectory: true)
    }
    static func modified(_ o: [String: Any]?) -> String { String(describing: o?["modified"] ?? "") }
    static func localMeta(_ id: String) -> [String: Any]? {
        guard let d = try? Data(contentsOf: libraryURL.appendingPathComponent("\(id).meta.json")) else { return nil }
        return try? JSONSerialization.jsonObject(with: d) as? [String: Any]
    }
    /// Proyectos de iCloud que faltan en local o son más nuevos (items) y archivos aún sin descargar (pending).
    /// Los marcadores ".nombre.icloud" son archivos desalojados: se pide su descarga (no escribe nada) y se cuentan como pendientes.
    static func list() -> [String: Any] {
        let files = (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        var out: [[String: Any]] = []
        var pending = Set<String>()
        for f in files {
            let n = f.lastPathComponent
            if n.hasPrefix(".") && n.hasSuffix(".icloud") {
                let real = String(n.dropFirst().dropLast(".icloud".count))
                try? fm.startDownloadingUbiquitousItem(at: dir.appendingPathComponent(real))
                if let id = real.split(separator: ".").first { pending.insert(String(id)) }
                continue
            }
            guard n.hasSuffix(".meta.json") else { continue }
            guard let d = try? Data(contentsOf: f), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let raw = o["id"] as? String else { continue }
            let id = safeID(raw)
            guard !id.isEmpty, fm.fileExists(atPath: dir.appendingPathComponent("\(id).ffworkflow").path) else { continue }
            if let lm = localMeta(id), modified(lm) >= modified(o) { continue }
            out.append(o)
        }
        // un proyecto con algún archivo pendiente no se ofrece hasta que baje completo
        out = out.filter { !pending.contains(safeID($0["id"] as? String ?? "")) }
        return ["items": out, "pending": pending.count]
    }
    static func importIds(_ ids: [String]) -> Int {
        var n = 0
        for raw in ids {
            let id = safeID(raw)
            guard !id.isEmpty else { continue }
            let src = dir.appendingPathComponent("\(id).ffworkflow"), msrc = dir.appendingPathComponent("\(id).meta.json")
            guard let doc = try? Data(contentsOf: src), let meta = try? Data(contentsOf: msrc) else { continue }
            if let lm = localMeta(id), let om = try? JSONSerialization.jsonObject(with: meta) as? [String: Any], modified(lm) >= modified(om) { continue }
            do {
                try doc.write(to: libraryURL.appendingPathComponent("\(id).ffworkflow"), options: .atomic)
                try meta.write(to: libraryURL.appendingPathComponent("\(id).meta.json"), options: .atomic)
                n += 1
            } catch {}
        }
        return n
    }
}
let webRoot = Bundle.main.resourceURL!.appendingPathComponent("web", isDirectory: true)
let verbose = CommandLine.arguments.contains("--export")
let docType = UTType(exportedAs: "com.filmflowtv.workflow.project", conformingTo: .json)

// MARK: - PDF export (offscreen web view, one page at a time so portrait and landscape pages can be mixed)

final class PDFExporter: NSObject, WKNavigationDelegate {
    let web: WKWebView
    let window: NSWindow
    let json: String
    let completion: (Data?, String?) -> Void
    var output = PDFDocument()

    init(json: String, completion: @escaping (Data?, String?) -> Void) {
        self.json = json
        self.completion = completion
        let cfg = WKWebViewConfiguration()
        cfg.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")
        cfg.userContentController.addUserScript(WKUserScript(source: "window.FF_EXPORT = true;", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1100, height: 1100), configuration: cfg)
        window = NSWindow(contentRect: NSRect(x: -5000, y: -5000, width: 1100, height: 1100),
                          styleMask: [.borderless], backing: .buffered, defer: false)
        super.init()
        window.contentView = web
        window.orderBack(nil)
        web.navigationDelegate = self
        web.loadFileURL(webRoot.appendingPathComponent("index.html"), allowingReadAccessTo: webRoot)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if verbose { print("loaded") }
        web.callAsyncJavaScript("return await window.prepareExport(p)", arguments: ["p": json], in: nil, in: .page) { r in
            switch r {
            case .success(let v):
                let n = (v as? NSNumber)?.intValue ?? 0
                if verbose { print("pages", n) }
                self.renderPage(0, of: n)
            case .failure(let e):
                self.finish(nil, e.localizedDescription)
            }
        }
    }

    func renderPage(_ i: Int, of n: Int) {
        if verbose { print("page", i) }
        if i >= n { finish(output.dataRepresentation(), nil); return }
        web.callAsyncJavaScript("return await window.showExportPage(i)", arguments: ["i": i], in: nil, in: .page) { r in
            guard case .success(let v) = r, let d = v as? [String: Any],
                  let w = (d["w"] as? NSNumber)?.doubleValue, let h = (d["h"] as? NSNumber)?.doubleValue else {
                self.finish(nil, "No se pudo preparar la página \(i + 1)"); return
            }
            if verbose, let imgs = d["imgs"] as? [Any], !imgs.isEmpty { print("  images", imgs) }
            let conf = WKPDFConfiguration()
            conf.rect = CGRect(x: 0, y: 0, width: w, height: h)
            self.web.createPDF(configuration: conf) { res in
                switch res {
                case .success(let data):
                    if let doc = PDFDocument(data: data), let page = doc.page(at: 0) {
                        self.output.insert(page, at: self.output.pageCount)
                    }
                    self.renderPage(i + 1, of: n)
                case .failure(let e):
                    self.finish(nil, e.localizedDescription)
                }
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(nil, "nav: \(error)") }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish(nil, "prov: \(error)") }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { finish(nil, "web process terminated") }

    func finish(_ data: Data?, _ err: String?) {
        window.orderOut(nil)
        completion(data, err)
    }
}

// MARK: - App

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandlerWithReply, WKUIDelegate, WKNavigationDelegate, NSWindowDelegate {
    var window: NSWindow!
    var web: WKWebView!
    var currentURL: URL?
    var exporter: PDFExporter?
    var pendingOpen: URL?
    var pageLoaded = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Headless test mode: FilmFlowWorkflow --export in.json out.pdf
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--export"), args.count > i + 2 {
            let json = (try? String(contentsOfFile: args[i + 1], encoding: .utf8)) ?? ""
            exporter = PDFExporter(json: json) { data, err in
                if let data { try? data.write(to: URL(fileURLWithPath: args[i + 2])); print("OK") }
                else { print("ERROR", err ?? "") }
                NSApp.terminate(nil)
            }
            return
        }

        buildMenu()
        let cfg = WKWebViewConfiguration()
        cfg.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        cfg.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "native")
        web = WKWebView(frame: .zero, configuration: cfg)
        web.uiDelegate = self
        web.navigationDelegate = self
        web.setValue(false, forKey: "drawsBackground")

        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1500, height: 950)
        let size = NSSize(width: min(1560, screen.width * 0.94), height: min(980, screen.height * 0.94))
        window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "FilmFlow Workflow"
        window.minSize = NSSize(width: 1100, height: 700)
        window.contentView = web
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("MainWindow")
        window.makeKeyAndOrderFront(nil)
        web.loadFileURL(webRoot.appendingPathComponent("index.html"), allowingReadAccessTo: webRoot)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard let u = urls.first else { return }
        if pageLoaded { openFile(u) } else { pendingOpen = u }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageLoaded = true
        if let u = pendingOpen { pendingOpen = nil; openFile(u) }
    }

    func openFile(_ u: URL) {
        guard let s = try? String(contentsOf: u, encoding: .utf8) else { return }
        currentURL = u
        web.callAsyncJavaScript("window.loadProjectFromNative(s, n)", arguments: ["s": s, "n": u.lastPathComponent], in: nil, in: .page, completionHandler: nil)
    }

    // File inputs (<input type=file>) inside the web view
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let p = NSOpenPanel()
        p.allowsMultipleSelection = parameters.allowsMultipleSelection
        p.canChooseDirectories = false
        p.allowedContentTypes = [.image]
        p.beginSheetModal(for: window) { r in completionHandler(r == .OK ? p.urls : nil) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "Aceptar")
        a.addButton(withTitle: "Cancelar")
        a.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.beginSheetModal(for: window) { _ in completionHandler() }
    }

    // MARK: Bridge  — JS: await window.webkit.messageHandlers.native.postMessage({cmd, ...})
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else {
            replyHandler(nil, "bad message"); return
        }
        let json = body["json"] as? String ?? ""
        let name = body["name"] as? String ?? "Workflow"
        switch cmd {
        case "loadAutosave":
            replyHandler(try? String(contentsOf: autosaveURL, encoding: .utf8), nil)
        case "autosave":
            try? json.write(to: autosaveURL, atomically: true, encoding: .utf8)
            replyHandler(true, nil)
        case "loadBaseTemplate":
            replyHandler(try? String(contentsOf: baseTemplateURL, encoding: .utf8), nil)
        case "saveBaseTemplate":
            try? json.write(to: baseTemplateURL, atomically: true, encoding: .utf8)
            replyHandler(true, nil)
        case "resetBaseTemplate":
            try? FileManager.default.removeItem(at: baseTemplateURL)
            replyHandler(true, nil)
        case "libList":
            ioQueue.async {
                let fm = FileManager.default
                let files = (try? fm.contentsOfDirectory(at: libraryURL, includingPropertiesForKeys: nil)) ?? []
                var out: [[String: Any]] = []
                for f in files where f.lastPathComponent.hasSuffix(".meta.json") {
                    if let d = try? Data(contentsOf: f), let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { out.append(o) }
                }
                DispatchQueue.main.async { replyHandler(out, nil) }
            }
        case "libSave":
            let id = safeID(body["id"] as? String ?? "")
            let meta = body["meta"] as? String ?? "{}"
            let keepLast = body["keepLast"] as? Bool ?? false
            guard !id.isEmpty else { replyHandler(nil, "id vacío"); return }
            ioQueue.async {
                do {
                    try json.write(to: libraryURL.appendingPathComponent("\(id).ffworkflow"), atomically: true, encoding: .utf8)
                    try meta.write(to: libraryURL.appendingPathComponent("\(id).meta.json"), atomically: true, encoding: .utf8)
                    if !keepLast { try? id.write(to: lastProjectURL, atomically: true, encoding: .utf8) }
                    DispatchQueue.main.async { replyHandler(true, nil) }
                } catch {
                    DispatchQueue.main.async { replyHandler(nil, error.localizedDescription) }
                }
            }
        case "libLoad":
            let id = safeID(body["id"] as? String ?? "")
            ioQueue.async {
                let s = try? String(contentsOf: libraryURL.appendingPathComponent("\(id).ffworkflow"), encoding: .utf8)
                DispatchQueue.main.async { replyHandler(s, nil) }
            }
        case "libDelete":
            let id = safeID(body["id"] as? String ?? "")
            for ext in ["ffworkflow", "meta.json"] {
                let u = libraryURL.appendingPathComponent("\(id).\(ext)")
                if FileManager.default.fileExists(atPath: u.path) { try? FileManager.default.trashItem(at: u, resultingItemURL: nil) }
            }
            replyHandler(true, nil)
        case "icloudImportList":
            ioQueue.async { let l = ICloudImport.list(); DispatchQueue.main.async { replyHandler(l, nil) } }
        case "icloudImport":
            let ids = body["ids"] as? [String] ?? []
            ioQueue.async { let n = ICloudImport.importIds(ids); DispatchQueue.main.async { replyHandler(n, nil) } }
        case "libLast":
            replyHandler(try? String(contentsOf: lastProjectURL, encoding: .utf8), nil)
        case "libSetLast":
            let id = safeID(body["id"] as? String ?? "")
            guard !id.isEmpty else { replyHandler(nil, "id vacío"); return }
            ioQueue.async {
                try? id.write(to: lastProjectURL, atomically: true, encoding: .utf8)
                DispatchQueue.main.async { replyHandler(true, nil) }
            }
        case "kvGet":
            let key = safeID(body["key"] as? String ?? "")
            guard !key.isEmpty else { replyHandler(nil, "clave vacía"); return }
            ioQueue.async {
                let s = try? String(contentsOf: kvURL.appendingPathComponent("\(key).txt"), encoding: .utf8)
                DispatchQueue.main.async { replyHandler(s, nil) }
            }
        case "kvSet":
            let key = safeID(body["key"] as? String ?? "")
            guard !key.isEmpty else { replyHandler(nil, "clave vacía"); return }
            let value = body["value"] as? String   // null (NSNull) o ausente → borrar
            ioQueue.async {
                let u = kvURL.appendingPathComponent("\(key).txt")
                do {
                    if let value {
                        try FileManager.default.createDirectory(at: kvURL, withIntermediateDirectories: true)
                        try value.write(to: u, atomically: true, encoding: .utf8)
                    } else if FileManager.default.fileExists(atPath: u.path) {
                        try FileManager.default.removeItem(at: u)
                    }
                    DispatchQueue.main.async { replyHandler(true, nil) }
                } catch {
                    DispatchQueue.main.async { replyHandler(nil, error.localizedDescription) }
                }
            }
        case "libWipe":
            ioQueue.async {
                let fm = FileManager.default
                for f in (try? fm.contentsOfDirectory(at: libraryURL, includingPropertiesForKeys: nil)) ?? [] { try? fm.removeItem(at: f) }
                for u in [baseTemplateURL, lastProjectURL, kvURL, autosaveURL] where fm.fileExists(atPath: u.path) { try? fm.removeItem(at: u) }
                DispatchQueue.main.async { replyHandler(true, nil) }
            }
        case "authRestore":
            replyHandler(GoogleAuth.shared.restore(), nil)
        case "authSignIn":
            let clientId = body["clientId"] as? String ?? ""
            let scopes = body["scopes"] as? [String] ?? []
            GoogleAuth.shared.signIn(clientId: clientId, scopes: scopes, anchor: window, hint: body["hint"] as? String,
                                     expectedEmail: body["expectedEmail"] as? String) { r in
                switch r {
                case .success(let info): replyHandler(info, nil)
                case .failure(let e): replyHandler(nil, e.bridgeMessage)
                }
            }
        case "authAddScope":
            GoogleAuth.shared.addScope(body["scope"] as? String ?? "", anchor: window) { r in
                switch r {
                case .success(let ok): replyHandler(ok, nil)
                case .failure(let e): replyHandler(nil, e.bridgeMessage)
                }
            }
        case "authSignOut":
            GoogleAuth.shared.signOut()
            replyHandler(true, nil)
        case "driveRequest":
            var headers: [String: String] = [:]
            for (k, v) in body["headers"] as? [String: Any] ?? [:] { headers[k] = "\(v)" }
            GoogleAuth.shared.request(method: body["method"] as? String ?? "GET", url: body["url"] as? String ?? "",
                                      headers: headers, body: body["body"] as? String) { r in
                switch r {
                case .success(let o): replyHandler(o, nil)
                case .failure(let e): replyHandler(nil, e.bridgeMessage)
                }
            }
        case "exportFile":
            let p = NSSavePanel()
            p.allowedContentTypes = [docType]
            p.nameFieldStringValue = name + ".ffworkflow"
            p.beginSheetModal(for: window) { r in
                guard r == .OK, let u = p.url else { replyHandler(nil, nil); return }
                do { try json.write(to: u, atomically: true, encoding: .utf8); replyHandler(u.lastPathComponent, nil) }
                catch { replyHandler(nil, error.localizedDescription) }
            }
        case "newDocument":
            currentURL = nil
            replyHandler(true, nil)
        case "save":
            let saveAs = body["saveAs"] as? Bool ?? false
            if let u = currentURL, !saveAs {
                do { try json.write(to: u, atomically: true, encoding: .utf8); replyHandler(u.lastPathComponent, nil) }
                catch { replyHandler(nil, error.localizedDescription) }
                return
            }
            let p = NSSavePanel()
            p.allowedContentTypes = [docType]
            p.nameFieldStringValue = name + ".ffworkflow"
            p.beginSheetModal(for: window) { r in
                guard r == .OK, let u = p.url else { replyHandler(nil, nil); return }
                do {
                    try json.write(to: u, atomically: true, encoding: .utf8)
                    self.currentURL = u
                    replyHandler(u.lastPathComponent, nil)
                } catch { replyHandler(nil, error.localizedDescription) }
            }
        case "open":
            let p = NSOpenPanel()
            p.allowedContentTypes = [docType, .json]
            p.beginSheetModal(for: window) { r in
                guard r == .OK, let u = p.url, let s = try? String(contentsOf: u, encoding: .utf8) else { replyHandler(nil, nil); return }
                self.currentURL = u
                replyHandler(["json": s, "name": u.lastPathComponent], nil)
            }
        case "exportPDF":
            let p = NSSavePanel()
            p.allowedContentTypes = [.pdf]
            p.nameFieldStringValue = name + ".pdf"
            p.beginSheetModal(for: window) { r in
                guard r == .OK, let u = p.url else { replyHandler(nil, nil); return }
                self.exporter = PDFExporter(json: json) { data, err in
                    self.exporter = nil
                    guard let data else { replyHandler(nil, err ?? "Error al exportar"); return }
                    do {
                        try data.write(to: u)
                        replyHandler(u.path, nil)
                    } catch { replyHandler(nil, error.localizedDescription) }
                }
            }
        case "openPath":
            if let path = body["path"] as? String { NSWorkspace.shared.open(URL(fileURLWithPath: path)) }
            replyHandler(true, nil)
        case "revealPath":
            if let path = body["path"] as? String { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
            replyHandler(true, nil)
        case "setTitle":
            window.title = name
            replyHandler(true, nil)
        default:
            replyHandler(nil, "unknown command")
        }
    }

    // MARK: Menu — shortcuts are forwarded to the web app
    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Acerca de FilmFlow Workflow", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Ocultar", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Salir", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let fileItem = NSMenuItem(); main.addItem(fileItem)
        let fileMenu = NSMenu(title: "Archivo")
        func add(_ t: String, _ k: String, _ a: String, _ mods: NSEvent.ModifierFlags = .command) {
            let it = NSMenuItem(title: t, action: #selector(menuAction(_:)), keyEquivalent: k)
            it.keyEquivalentModifierMask = mods
            it.representedObject = a
            it.target = self
            fileMenu.addItem(it)
        }
        add("Mis proyectos", "p", "library")
        add("Nuevo proyecto", "n", "new")
        add("Importar archivo…", "o", "open")
        add("Guardar", "s", "save")
        add("Exportar archivo .ffworkflow…", "s", "saveAs", [.command, .shift])
        fileMenu.addItem(.separator())
        add("Exportar PDF…", "e", "export")
        fileItem.submenu = fileMenu

        let editItem = NSMenuItem(); main.addItem(editItem)
        let editMenu = NSMenu(title: "Edición")
        editMenu.addItem(withTitle: "Deshacer", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Rehacer", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cortar", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copiar", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Pegar", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Seleccionar todo", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu

        let winItem = NSMenuItem(); main.addItem(winItem)
        let winMenu = NSMenu(title: "Ventana")
        winMenu.addItem(withTitle: "Minimizar", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "Pantalla completa", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        winItem.submenu = winMenu
        NSApp.mainMenu = main
    }

    @objc func menuAction(_ sender: NSMenuItem) {
        guard let a = sender.representedObject as? String else { return }
        web.evaluateJavaScript("window.menuCommand && window.menuCommand('\(a)')", completionHandler: nil)
    }
}

setvbuf(stdout, nil, _IONBF, 0)
let activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "FilmFlow Workflow")
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(CommandLine.arguments.contains("--export") ? .accessory : .regular)
app.run()
