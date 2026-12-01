import Cocoa
import AuthenticationServices
import CryptoKit
import Security

// Login con Google en el Mac: ASWebAuthenticationSession + PKCE (S256), refresh token en el Llavero.
// Los tokens nunca salen de aquí: JavaScript solo recibe la identidad y las respuestas de Drive
// a través del proxy `request(...)`. Todo se usa desde el hilo principal.
enum GoogleAuthError: Error, LocalizedError {
    case cancelled
    case auth(String)      // hay que volver a iniciar sesión
    case network(String)   // sin conexión / fallo de red
    case other(String)

    var errorDescription: String? {
        switch self {
        case .cancelled: return "Inicio de sesión cancelado"
        case .auth(let m), .network(let m), .other(let m): return m
        }
    }
    /// Prefijo que auth.js usa para distinguir el tipo de error.
    var bridgeMessage: String {
        switch self {
        case .cancelled: return "cancel:Inicio de sesión cancelado"
        case .auth(let m): return "auth:" + m
        case .network(let m): return "network:" + m
        case .other(let m): return m
        }
    }
}

final class GoogleAuth: NSObject, ASWebAuthenticationPresentationContextProviding, URLSessionTaskDelegate {
    static let shared = GoogleAuth()

    static let domain = "filmflowtv.com"
    static let driveFileScope = "https://www.googleapis.com/auth/drive.file"
    static let keychainService = "com.filmflowtv.workflow.google"
    static let allowedPrefixes = ["https://www.googleapis.com/", "https://openidconnect.googleapis.com/"]
    let authURL = "https://accounts.google.com/o/oauth2/v2/auth"
    let tokenURL = URL(string: "https://oauth2.googleapis.com/token")!
    let revokeURL = URL(string: "https://oauth2.googleapis.com/revoke")!
    let userinfoURL = URL(string: "https://openidconnect.googleapis.com/v1/userinfo")!

    private let defaults = UserDefaults.standard
    private let kAccount = "google.account"   // {email, clientId, scopes, identity}
    private let kConsented = "google.consented"

    private var session: ASWebAuthenticationSession?   // referencia fuerte mientras está abierta
    private weak var anchor: NSWindow?
    private var cached: (value: String, exp: Date)?
    private var refreshWaiters: [(Result<String, GoogleAuthError>) -> Void] = []
    private lazy var http: URLSession = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: .main)

    // MARK: Cuenta guardada

    private var account: [String: Any]? {
        get { defaults.dictionary(forKey: kAccount) }
        set { if let v = newValue { defaults.set(v, forKey: kAccount) } else { defaults.removeObject(forKey: kAccount) } }
    }

    /// Identidad guardada (userinfo) si hay un refresh token en el Llavero.
    func restore() -> [String: Any]? {
        guard let acc = account, let email = acc["email"] as? String, let id = acc["identity"] as? [String: Any],
              refreshToken(for: email) != nil else { return nil }
        return id
    }

    // MARK: Login

    /// `expectedEmail`: si se indica, una cuenta distinta se rechaza antes de tocar la sesión guardada.
    func signIn(clientId: String, scopes: [String], anchor: NSWindow, hint: String? = nil, expectedEmail: String? = nil,
                completion: @escaping (Result<[String: Any], GoogleAuthError>) -> Void) {
        guard session == nil else { completion(.failure(.other("Ya hay un inicio de sesión en curso"))); return }
        let parts = clientId.split(separator: ".")
        guard clientId.hasSuffix(".apps.googleusercontent.com"), parts.count >= 4 else {
            completion(.failure(.other("ID de cliente de Google no válido"))); return
        }
        let scheme = parts.reversed().joined(separator: ".")   // com.googleusercontent.apps.<id>
        let redirect = scheme + ":/oauth2redirect"
        let verifier = Self.randomURLSafe(32)
        let challenge = Self.base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
        let state = Self.randomURLSafe(16)

        var c = URLComponents(string: authURL)!
        var q: [URLQueryItem] = [
            .init(name: "client_id", value: clientId),
            .init(name: "redirect_uri", value: redirect),
            .init(name: "response_type", value: "code"),
            .init(name: "scope", value: scopes.joined(separator: " ")),
            .init(name: "code_challenge", value: challenge),
            .init(name: "code_challenge_method", value: "S256"),
            .init(name: "state", value: state),
            .init(name: "access_type", value: "offline"),
            .init(name: "include_granted_scopes", value: "true"),
            .init(name: "hd", value: Self.domain),
        ]
        if !defaults.bool(forKey: kConsented) { q.append(.init(name: "prompt", value: "consent")) }
        if let h = hint, !h.isEmpty { q.append(.init(name: "login_hint", value: h)) }
        c.queryItems = q
        guard let url = c.url else { completion(.failure(.other("URL de login no válida"))); return }

        self.anchor = anchor
        let s = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { [weak self] cb, err in
            DispatchQueue.main.async {
                guard let self else { return }
                self.session = nil
                if let err {
                    if (err as? ASWebAuthenticationSessionError)?.code == .canceledLogin { completion(.failure(.cancelled)) }
                    else { completion(.failure(.other(err.localizedDescription))) }
                    return
                }
                let items = cb.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }?.queryItems ?? []
                let get = { (n: String) in items.first(where: { $0.name == n })?.value }
                if let e = get("error") { completion(.failure(e == "access_denied" ? .cancelled : .other("Google: " + e))); return }
                guard get("state") == state, let code = get("code") else {
                    completion(.failure(.other("Respuesta de Google no válida"))); return
                }
                self.exchange(code: code, verifier: verifier, clientId: clientId, redirect: redirect, scopes: scopes,
                              expectedEmail: expectedEmail?.lowercased(), completion: completion)
            }
        }
        s.presentationContextProvider = self
        s.prefersEphemeralWebBrowserSession = false
        session = s
        if !s.start() { session = nil; completion(.failure(.other("No se pudo abrir el inicio de sesión de Google"))) }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        anchor ?? NSApp.keyWindow ?? NSApp.windows.first ?? NSWindow()
    }

    private func exchange(code: String, verifier: String, clientId: String, redirect: String, scopes: [String], expectedEmail: String?,
                          completion: @escaping (Result<[String: Any], GoogleAuthError>) -> Void) {
        post(tokenURL, ["code": code, "client_id": clientId, "redirect_uri": redirect,
                        "grant_type": "authorization_code", "code_verifier": verifier]) { [weak self] r in
            guard let self else { return }
            switch r {
            case .failure(let e): completion(.failure(e))
            case .success(let (status, obj)):
                guard status == 200, let access = obj["access_token"] as? String else {
                    completion(.failure(.other("Google rechazó el inicio de sesión: " + ((obj["error_description"] ?? obj["error"]) as? String ?? "HTTP \(status)"))))
                    return
                }
                let expires = (obj["expires_in"] as? NSNumber)?.doubleValue ?? 3600
                let newRefresh = obj["refresh_token"] as? String
                self.fetchUserinfo(access) { ur in
                    switch ur {
                    case .failure(let e): completion(.failure(e))
                    case .success(let raw):
                        let info = raw.filter { !($0.value is NSNull) }   // UserDefaults solo acepta tipos plist
                        let email = (info["email"] as? String ?? "").lowercased()
                        // defensa en profundidad: auth.js vuelve a comprobarlo con checkIdentity
                        guard info["hd"] as? String == Self.domain, info["email_verified"] as? Bool == true,
                              email.hasSuffix("@" + Self.domain) else {
                            self.revoke(newRefresh ?? access)
                            completion(.failure(.other("Solo cuentas @" + Self.domain))); return
                        }
                        // reconectar / pedir permisos: otra cuenta se rechaza sin tocar la sesión actual
                        if let expected = expectedEmail, !expected.isEmpty, email != expected {
                            self.revoke(newRefresh ?? access)   // solo el token nuevo
                            completion(.failure(.other("Inicia sesión con " + expected))); return
                        }
                        // permisos realmente concedidos (Google devuelve "scope" separado por espacios).
                        // Sin "scope" no se supone nada: sin drive.file la sincronización fallaría para siempre.
                        let granted = (obj["scope"] as? String)?.split(separator: " ").map(String.init) ?? []
                        guard granted.contains(Self.driveFileScope) else {
                            // no se revoca: podría ser la sesión actual (reconectar); la próxima vez se pide el consentimiento
                            self.defaults.set(false, forKey: self.kConsented)
                            completion(.failure(.other("FilmFlow necesita permiso para sus archivos en Google Drive. Vuelve a intentarlo y marca la casilla de Google Drive.")))
                            return
                        }
                        // si cambió de cuenta, borra el refresh token anterior
                        if let old = self.account?["email"] as? String, old != email {
                            self.deleteRefreshToken(for: old)
                        }
                        let refresh = newRefresh ?? self.refreshToken(for: email)
                        guard let refresh else {
                            self.defaults.set(false, forKey: self.kConsented)
                            completion(.failure(.other("Google no entregó acceso sin conexión. Vuelve a intentarlo.")))
                            return
                        }
                        guard self.saveRefreshToken(refresh, for: email) else {
                            completion(.failure(.other("No se pudo guardar la sesión en el Llavero"))); return
                        }
                        self.defaults.set(true, forKey: self.kConsented)
                        self.cached = (access, Date().addingTimeInterval(expires - 60))
                        self.account = ["email": email, "clientId": clientId, "scopes": scopes, "granted": granted, "identity": info]
                        completion(.success(info))
                    }
                }
            }
        }
    }

    /// Pide un permiso adicional (login incremental con la misma cuenta).
    func addScope(_ scope: String, anchor: NSWindow, completion: @escaping (Result<Bool, GoogleAuthError>) -> Void) {
        guard let acc = account, let clientId = acc["clientId"] as? String else { completion(.failure(.auth("Sin sesión"))); return }
        let wanted = scope.split(separator: " ").map(String.init)
        guard !wanted.isEmpty else { completion(.success(true)); return }
        // ya concedidos: no abre la hoja de Google
        if let granted = acc["granted"] as? [String], wanted.allSatisfy(granted.contains) { completion(.success(true)); return }
        var scopes = acc["scopes"] as? [String] ?? []
        for s in wanted where !scopes.contains(s) { scopes.append(s) }
        let email = acc["email"] as? String
        signIn(clientId: clientId, scopes: scopes, anchor: anchor, hint: email, expectedEmail: email) { [weak self] r in
            switch r {
            case .failure(let e): completion(.failure(e))
            case .success:
                let granted = self?.account?["granted"] as? [String] ?? []
                completion(.success(wanted.allSatisfy(granted.contains)))
            }
        }
    }

    func signOut() {
        if let email = account?["email"] as? String {
            if let r = refreshToken(for: email) { revoke(r) }
            deleteRefreshToken(for: email)
        } else if let t = cached?.value { revoke(t) }
        cached = nil
        account = nil
        let waiters = refreshWaiters; refreshWaiters = []
        waiters.forEach { $0(.failure(.auth("Sesión cerrada"))) }
    }

    private func revoke(_ token: String) {
        post(revokeURL, ["token": token]) { _ in }
    }

    // MARK: Access token

    func accessToken(force: Bool = false, completion: @escaping (Result<String, GoogleAuthError>) -> Void) {
        if force { cached = nil }
        if let c = cached, Date() < c.exp { completion(.success(c.value)); return }
        guard let acc = account, let email = acc["email"] as? String, let clientId = acc["clientId"] as? String,
              let refresh = refreshToken(for: email) else { completion(.failure(.auth("Sin sesión de Google"))); return }
        refreshWaiters.append(completion)
        guard refreshWaiters.count == 1 else { return }   // ya hay una renovación en curso
        post(tokenURL, ["client_id": clientId, "refresh_token": refresh, "grant_type": "refresh_token"]) { [weak self] r in
            guard let self else { return }
            let result: Result<String, GoogleAuthError>
            switch r {
            case .failure(let e): result = .failure(e)
            case .success(let (status, obj)):
                if self.account == nil {
                    result = .failure(.auth("Sesión cerrada"))
                } else if status == 200, let t = obj["access_token"] as? String {
                    let exp = (obj["expires_in"] as? NSNumber)?.doubleValue ?? 3600
                    self.cached = (t, Date().addingTimeInterval(exp - 60))
                    result = .success(t)
                } else if status == 400 || status == 401 {
                    result = .failure(.auth((obj["error_description"] ?? obj["error"]) as? String ?? "Sesión vencida"))
                } else {
                    result = .failure(.other("Google HTTP \(status)"))
                }
            }
            let waiters = self.refreshWaiters; self.refreshWaiters = []
            waiters.forEach { $0(result) }
        }
    }

    // MARK: Proxy de Drive

    static func isAllowed(_ url: String) -> Bool { allowedPrefixes.contains { url.hasPrefix($0) } }

    func request(method: String, url: String, headers: [String: String], body: String?,
                 completion: @escaping (Result<[String: Any], GoogleAuthError>) -> Void) {
        guard Self.isAllowed(url), let u = URL(string: url) else { completion(.failure(.other("URL no permitida"))); return }
        func run(force: Bool, retry: Bool) {
            accessToken(force: force) { [weak self] tr in
                guard let self else { return }
                switch tr {
                case .failure(let e): completion(.failure(e))
                case .success(let token):
                    var req = URLRequest(url: u)
                    req.httpMethod = method.isEmpty ? "GET" : method.uppercased()
                    for (k, v) in headers where k.lowercased() != "authorization" { req.setValue(v, forHTTPHeaderField: k) }
                    req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
                    if let body { req.httpBody = Data(body.utf8) }
                    self.http.dataTask(with: req) { data, resp, err in
                        if let err { completion(.failure(Self.netError(err))); return }
                        guard let h = resp as? HTTPURLResponse else { completion(.failure(.other("Respuesta no válida"))); return }
                        if h.statusCode == 401 && retry { run(force: true, retry: false); return }
                        var out: [String: Any] = ["status": h.statusCode, "body": String(decoding: data ?? Data(), as: UTF8.self)]
                        if let loc = h.value(forHTTPHeaderField: "Location") { out["location"] = loc }
                        completion(.success(out))
                    }.resume()
                }
            }
        }
        run(force: false, retry: true)
    }

    /// No seguir redirecciones fuera de los dominios permitidos (llevarían el token).
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(Self.isAllowed(request.url?.absoluteString ?? "") ? request : nil)
    }

    // MARK: HTTP helpers

    private func fetchUserinfo(_ token: String, completion: @escaping (Result<[String: Any], GoogleAuthError>) -> Void) {
        var req = URLRequest(url: userinfoURL)
        req.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        http.dataTask(with: req) { data, resp, err in
            if let err { completion(.failure(Self.netError(err))); return }
            guard (resp as? HTTPURLResponse)?.statusCode == 200, let data,
                  let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                completion(.failure(.other("No se pudo verificar la cuenta"))); return
            }
            completion(.success(o))
        }.resume()
    }

    private func post(_ url: URL, _ form: [String: String], completion: @escaping (Result<(Int, [String: Any]), GoogleAuthError>) -> Void) {
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        var allowed = CharacterSet.alphanumerics; allowed.insert(charactersIn: "-._~")
        req.httpBody = form.map { "\($0.key)=\($0.value.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")" }
            .joined(separator: "&").data(using: .utf8)
        http.dataTask(with: req) { data, resp, err in
            if let err { completion(.failure(Self.netError(err))); return }
            let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
            let obj = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            completion(.success((status, obj)))
        }.resume()
    }

    private static func netError(_ e: Error) -> GoogleAuthError {
        .network((e as NSError).localizedDescription)
    }

    private static func base64url(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func randomURLSafe(_ n: Int) -> String {
        var b = [UInt8](repeating: 0, count: n)
        if SecRandomCopyBytes(kSecRandomDefault, n, &b) != errSecSuccess {
            b = (0..<n).map { _ in UInt8.random(in: 0...255) }
        }
        return base64url(Data(b))
    }

    // MARK: Llavero

    private func keyQuery(_ email: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: Self.keychainService,
         kSecAttrAccount as String: email]
    }

    private func refreshToken(for email: String) -> String? {
        var q = keyQuery(email)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    private func saveRefreshToken(_ token: String, for email: String) -> Bool {
        let data = Data(token.utf8)
        let st = SecItemUpdate(keyQuery(email) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if st == errSecSuccess { return true }
        guard st == errSecItemNotFound else { return false }
        var q = keyQuery(email)
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }

    private func deleteRefreshToken(for email: String) {
        SecItemDelete(keyQuery(email) as CFDictionary)
    }
}
