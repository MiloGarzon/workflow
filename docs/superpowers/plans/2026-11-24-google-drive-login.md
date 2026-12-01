# Login FilmFlow y backup en Google Drive — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Que cualquier colaborador `@filmflowtv.com` use la app (Mac o web, también sin conexión) con login de Google y backup en su propio Drive, y que el administrador pueda ver los documentos de todos.

**Architecture:** La biblioteca local no cambia (Application Support en Mac, IndexedDB en web). Sobre ella hay un motor de sincronización compartido en JS (`sync.js`) que usa una función pura `planSync` y un cliente REST de Drive (`drive.js`) que funciona sobre un *transport* inyectado. En la web, el transport es `fetch` con un token de Google Identity Services. En el Mac, es un proxy nativo (`native('driveRequest')`) con un token obtenido vía `ASWebAuthenticationSession` y guardado en el Llavero. El acceso del administrador funciona con un permiso de lector que cada app pone sobre la carpeta del usuario.

**Tech Stack:** JS vanilla en `web/` (sin build); tests con `node --test` (Node 26, sin dependencias) para los módulos puros; Swift 5 + WebKit + AuthenticationServices en `Sources/`; Drive API v3 REST; Google Identity Services (`https://accounts.google.com/gsi/client`).

**Spec:** `docs/superpowers/specs/2026-11-24-google-drive-login-design.md`

## Global Constraints
- Dominio permitido: `filmflowtv.com`. Solo se acepta la cuenta si `userinfo.hd === "filmflowtv.com"` y `email_verified === true`.
- Scopes base: `openid email profile https://www.googleapis.com/auth/drive.file`. El scope `https://www.googleapis.com/auth/drive.readonly` se pide solo para `ADMIN_EMAIL`, al abrir la vista Equipo.
- Carpeta en Drive: `FilmFlow Workflow`, en la raíz de Mi unidad. Archivos `<syncName(p)>.ffworkflow` con `mimeType: application/json`, `appProperties.ffId`, `appProperties.ffModified` y `description` = `projectMeta(p)`. La plantilla base es `plantilla-base.ffworkflow`, con `appProperties.ffKind = "base"` y `ffId = "__base__"`.
- Permiso del administrador: `{ type: "user", role: "reader", emailAddress: ADMIN_EMAIL }` con `sendNotificationEmail=false`.
- Sincronización: al abrir la app, al recuperar el foco, en el evento `online`, 5 s después de cada guardado y cada 60 s.
- Nombre de copia por conflicto: `<nombre> (conflicto AAAA-MM-DD HH:MM)`, en hora local.
- Claves kv: `auth.identity`, `sync.state`, `sync.tombstones`, `sync.folderId`.
- Todo texto visible al usuario va en español. Al tocar `index.html`, la versión de assets `?v=15` pasa a `?v=16`.
- La interfaz nunca espera a Drive: guardar y abrir siempre son locales.
- No se borra nada de las carpetas de iCloud existentes.

## Review Focus
- **Dos dispositivos suben el mismo `ffId` antes de tener estado** (por ejemplo, la migración en Mac y en iPhone): `planSync` enlaza o resuelve como conflicto, nunca duplica. Hay test en la Task 1.
- **Hay dos archivos en Drive con el mismo `ffId`** (por ejemplo, alguien duplicó el archivo a mano en Drive): se usa el de `driveTime` más reciente y el otro se ignora, no se descarga como documento extra. Hay test en la Task 1.
- **El token vence en medio de una sincronización** (401): el ciclo se detiene, el estado pasa a `auth`, no se marca nada como sincronizado y el siguiente ciclo después de reconectar completa todo. Hay test en la Task 4.
- **Se edita el documento abierto mientras llega una descarga de Drive:** si `state.dirty` es true, la descarga no pisa el editor. El documento queda como cambiado en ambos lados y la sincronización siguiente lo resuelve como conflicto, con copia. Se verifica en la Task 4.
- **Un colaborador quita a mano el permiso del administrador en Drive:** el siguiente ciclo lo vuelve a crear. Hay test en la Task 2 (`ensureReader` idempotente) y se verifica en la Task 8.

---

## Paso previo (lo hace el administrador, con la guía de la Task 3)
Crear el proyecto en Google Cloud, activar la Drive API, configurar la pantalla de consentimiento **Interna** y crear dos clientes OAuth: **Web** (orígenes `https://milogarzon.github.io` y `http://localhost:8765`) e **iOS** (bundle `com.filmflowtv.workflow`). Las tasks 1 y 2 no dependen de esto; desde la Task 3 en adelante, sí.

---

## Fase 1 — Login y sincronización en la web

### Task 1: Planificador de sincronización puro

**Files:**
- Create: `web/sync-plan.js`
- Create: `tests/sync-plan.test.js`
- Create: `package.json` (solo `{ "private": true, "scripts": { "test": "node --test tests/" } }`)

**Interfaces:**
- Produces: `planSync({ local, remote, state, tombstones }) -> Action[]`
  - `local: Array<{ id: string, modified: string }>`
  - `remote: Array<{ driveId: string, ffId: string, ffModified: string, driveTime: string }>`
  - `state: Record<string, { driveId: string, syncedModified: string, syncedDriveTime: string }>`
  - `tombstones: string[]` (ids borrados en local y todavía sin borrar en Drive)
  - `Action`: `{type:'upload', id, driveId|null}` · `{type:'download', id, driveId}` · `{type:'conflict', id, driveId, winner:'local'|'remote'}` · `{type:'link', id, driveId}` · `{type:'trashRemote', id, driveId}` · `{type:'deleteLocal', id}` · `{type:'forget', id}`
- El archivo se exporta como módulo dual: `if (typeof module === 'object') module.exports = api; else window.FFSyncPlan = api;`

- [ ] **Step 1: Write the failing tests** in `tests/sync-plan.test.js` (`node:test` + `node:assert/strict`), one per row of the spec table plus the Review Focus cases:
  - `upload when only local changed`: state `{a:{driveId:'d1',syncedModified:'1',syncedDriveTime:'t1'}}`, local `a@2`, remote `a@t1` → `[{type:'upload',id:'a',driveId:'d1'}]`
  - `download when only remote changed`: local `a@1`, remote `a@t2` → `[{type:'download',id:'a',driveId:'d1'}]`
  - `conflict picks newer updatedAt`: local `a@2025-01-02`, remote `ffModified 2025-01-03`, `driveTime t2` → `winner:'remote'`; and the reverse → `winner:'local'`
  - `new local uploads with null driveId`: no state, no remote → `upload` with `driveId:null`
  - `new remote downloads`: no local, no state → `download`
  - `same ffId on both without state, equal modified → link`; `different modified → conflict`
  - `tombstone with remote → trashRemote`; `tombstone without remote → forget`
  - `remote gone, local unchanged → deleteLocal`; `remote gone, local changed → upload driveId:null`
  - `unchanged → no actions`
  - `duplicate remote ffId uses newest driveTime`: two remotes `a` (`d1@t1`, `d2@t3`), no local → exactly one `download` with `driveId:'d2'`

- [ ] **Step 2: Run to verify it fails**
Run: `node --test tests/`
Expected: FAIL, `Cannot find module '../web/sync-plan.js'`

- [ ] **Step 3: Implement `planSync` in `web/sync-plan.js`**
"Cambió en local" = sin estado, o `local.modified !== state.syncedModified`. "Cambió en Drive" = `remote.driveTime !== state.syncedDriveTime`. Primero se deduplica `remote` por `ffId`, quedándose con el `driveTime` mayor. Los ids `__base__` se tratan como cualquier otro.

- [ ] **Step 4: Run to verify it passes**
Run: `node --test tests/`
Expected: todos PASS

- [ ] **Step 5: Commit**
```bash
git add web/sync-plan.js tests/sync-plan.test.js package.json
git commit -m "Sincronización: planificador puro con tests"
```

### Task 2: Cliente REST de Drive

**Files:**
- Create: `web/drive.js`
- Create: `tests/drive.test.js`

**Interfaces:**
- Consumes: un transport `(req: { method, url, headers?, body? }) => Promise<{ status: number, body: string, location?: string }>`
- Produces: `FFDrive.create(transport)` (módulo dual como en la Task 1), que devuelve:
  - `findOrCreateFolder(name: string) -> Promise<string>` (folderId)
  - `listDocs(folderId) -> Promise<Array<{ driveId, name, ffId, ffModified, driveTime, meta: object|null, kind: 'doc'|'base' }>>` (pagina con `nextPageToken`; `q = '<folderId>' in parents and trashed=false`)
  - `uploadDoc({ driveId|null, folderId, name, json, ffId, ffModified, meta, kind }) -> Promise<{ driveId, driveTime }>` (siempre `uploadType=resumable`: POST/PATCH de metadatos, luego PUT del cuerpo a `location`)
  - `downloadDoc(driveId) -> Promise<string>` (`alt=media`)
  - `trash(driveId) -> Promise<void>` (PATCH `{ trashed: true }`)
  - `ensureReader(fileId, email) -> Promise<boolean>` (lista los permisos; los crea solo si falta ese email; devuelve true si los creó)
  - `listTeam() -> Promise<Array<{ owner: { name, email }, folderId, docs: Doc[] }>>` (carpetas `sharedWithMe and name='FilmFlow Workflow' and mimeType='application/vnd.google-apps.folder'`, luego `listDocs` de cada una)
  - Errores: `FFDrive.AuthError` cuando status es 401; `FFDrive.DriveError` (con `.status`) cuando es ≥400.

- [ ] **Step 1: Write the failing tests** with a fake transport that records requests and returns canned responses:
  - `uploadDoc new` → first request `POST https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,modifiedTime` whose JSON body has `parents:[folderId]`, `appProperties:{ffId,ffModified,ffKind:'doc'}`, `description` = meta string, `mimeType:'application/json'`; second request is `PUT` to the returned `location` with body = json; resolves `{driveId, driveTime}` from the second response.
  - `uploadDoc existing` uses `PATCH .../files/<driveId>?uploadType=resumable...` and sends no `parents`.
  - `listDocs` follows `nextPageToken` across 2 pages and maps `appProperties`/`description` (with invalid `description`, `meta:null`).
  - `ensureReader` with the permission already present → no POST, returns false. Without it → POST `.../files/<id>/permissions?sendNotificationEmail=false` with `{type:'user',role:'reader',emailAddress}` → returns true.
  - Status 401 → rejects with `AuthError`; 500 → `DriveError` with `status:500`.

- [ ] **Step 2: Run to verify it fails** — `node --test tests/` → FAIL `Cannot find module '../web/drive.js'`
- [ ] **Step 3: Implement `web/drive.js`** with the signatures above (base `https://www.googleapis.com/drive/v3`, upload base `https://www.googleapis.com/upload/drive/v3`, `fields` minimal).
- [ ] **Step 4: Run to verify it passes** — `node --test tests/` → todos PASS
- [ ] **Step 5: Commit** — `git add web/drive.js tests/drive.test.js && git commit -m "Cliente REST de Google Drive"`

### Task 3: Login web, kv y pantalla de acceso

**Files:**
- Create: `web/config.js` — `window.FFConfig = { DOMAIN: 'filmflowtv.com', ADMIN_EMAIL: 'csilva@filmflowtv.com', WEB_CLIENT_ID: '<del paso previo>', MAC_CLIENT_ID: '<del paso previo>', FOLDER: 'FilmFlow Workflow' }`
- Create: `web/auth.js`, `tests/auth.test.js`
- Create: `web/account.js` (pantalla de login, menú de usuario, indicador de sincronización)
- Modify: `web/web.js` (comandos `kvGet`, `kvSet`, `libWipe`)
- Modify: `web/index.html` (scripts `config.js`, `sync-plan.js`, `drive.js`, `auth.js`, `sync.js`, `account.js`; `<script src="https://accounts.google.com/gsi/client" async>`; `?v=16`)
- Modify: `web/app.js` (el arranque espera a `FFAccount.gate()` antes de cargar la biblioteca)
- Create: `docs/google-cloud-setup.md` (guía paso a paso del paso previo, en español)

**Interfaces:**
- Produces: `FFAuth.checkIdentity(userinfo, domain) -> { email, name, picture }` (lanza `Error('Solo cuentas @filmflowtv.com')` si no cumple), testeado.
- Produces (web): `FFAuth.restore() -> Promise<Identity|null>` (lee `auth.identity` de kv), `FFAuth.signIn() -> Promise<Identity>`, `FFAuth.transport` (fetch con `Authorization: Bearer`; ante un 401 intenta una sola renovación silenciosa y, si falla, lanza `AuthError`), `FFAuth.reconnect()` (requiere gesto del usuario), `FFAuth.ensureScope(scope) -> Promise<boolean>`, `FFAuth.signOut()`.
- Produces: `native('kvGet', {key}) -> string|null`, `native('kvSet', {key, value: string|null})`, `native('libWipe')` (borra proyectos, meta, base, last y todas las claves kv).
- Produces: `FFAccount.gate() -> Promise<Identity>`: si `restore()` devuelve identidad, sigue; si no, muestra la pantalla de login (logo, "Iniciar sesión con Google", aviso de privacidad del spec). Sin conexión y sin sesión muestra "Necesitas conexión para iniciar sesión la primera vez".

- [ ] **Step 1: Write failing tests** `tests/auth.test.js`: `checkIdentity` acepta `{hd:'filmflowtv.com', email_verified:true, email:'a@filmflowtv.com'}`; rechaza `hd` ausente, `hd:'gmail.com'` y `email_verified:false`.
- [ ] **Step 2: Run** `node --test tests/` → FAIL
- [ ] **Step 3: Implement** `auth.js` (`google.accounts.oauth2.initTokenClient` con `hint` = último email y `hd: DOMAIN`; userinfo en `https://openidconnect.googleapis.com/v1/userinfo`), `account.js`, comandos kv/libWipe en `web.js` (store `kv` existente) y el gate en el arranque de `app.js`.
- [ ] **Step 4: Run** `node --test tests/` → PASS
- [ ] **Step 5: Verify in browser:** actualizar `.claude/launch.json` (`web` → `cd <ruta real>/FilmFlowWorkflow/web && exec python3 -m http.server 8765`) y hacer `preview_start web`. Debe salir la pantalla de login. Login con la cuenta del administrador → entra a la app. Recargar → entra sin pedir login. En consola, `FFAuth.checkIdentity({hd:'gmail.com'})` → lanza error. Sin errores en consola.
- [ ] **Step 6: Commit** — `git add web/ tests/auth.test.js docs/google-cloud-setup.md && git commit -m "Login con Google limitado a filmflowtv.com"`

### Task 4: Motor de sincronización e indicador de estado

**Files:**
- Create: `web/sync.js`, `tests/sync.test.js`
- Modify: `web/app.js` (`saveToLibrary` → `FFSync.kick(5000)`; borrar en Mis proyectos → `FFSync.noteDeleted(id)`; `window.onExternalUpdate`: el texto pasa a "Proyecto actualizado con cambios de otro dispositivo"; los botones "Abrir desde iCloud" y "Guardar en iCloud" de la web vuelven a "Importar archivo…" y "Guardar"; `updateFileLabel` muestra "guardado")
- Modify: `web/account.js` (chip de estado en la barra)

**Interfaces:**
- Consumes: `planSync` (Task 1), `FFDrive.create` (Task 2), `native('kvGet'|'kvSet'|'libList'|'libLoad'|'libSave'|'libDelete'|'loadBaseTemplate'|'saveBaseTemplate')`, `FFAuth.transport` (Task 3).
- Produces: `FFSync.create({ native, drive, identity, adminEmail, onStatus, onRemoteUpdate }) -> { runOnce(): Promise<void>, kick(ms), noteDeleted(id), start(), pending(): Promise<number> }`. `start()` programa los disparadores del spec.
  - Status: `{ state: 'ok'|'syncing'|'offline'|'error'|'auth', detail?: string, at?: string }`. Textos del chip: "Sincronizado", "Sincronizando…", "Sin conexión: los cambios se subirán al reconectar", "Reconectar con Google" (clic → `FFAuth.reconnect()`), "Error: <detail>".
  - `runOnce`: carpeta (`sync.folderId` o `findOrCreateFolder`) → `ensureReader(folderId, adminEmail)` (no se hace si identity es el admin) → `listDocs` → `planSync` → ejecuta las acciones en orden → guarda `sync.state` después de cada acción correcta. Si hay conflicto, el perdedor se guarda como documento nuevo con `id = uid()+uid()`, nombre con el sufijo del spec y `updatedAt` nuevo. Si hay descarga del documento abierto con `state.dirty`, se omite (se marca como no sincronizado).
  - La plantilla base entra a `local` como `{ id:'__base__', modified }`. Su `modified` está en kv `sync.baseModified` y se actualiza cuando `saveBaseTemplate` se llama desde la app.

- [ ] **Step 1: Write failing tests** `tests/sync.test.js` con `native` y `drive` falsos en memoria:
  - `first run uploads local docs and records state`
  - `conflict keeps both`: tras `runOnce`, `libList` tiene 2 documentos y uno se llama `X (conflicto …)`
  - `auth error stops cycle`: `drive.uploadDoc` lanza `AuthError` en la 2.ª acción → status `auth`, la 1.ª queda en `sync.state` y la 2.ª no
  - `offline`: `listDocs` rechaza con `TypeError('Failed to fetch')` → status `offline`, sin cambios en kv
  - `admin share skipped for admin identity`: con identity = adminEmail no se llama `ensureReader`
- [ ] **Step 2: Run** `node --test tests/` → FAIL
- [ ] **Step 3: Implement `web/sync.js`** y los cambios en `app.js` y `account.js`.
- [ ] **Step 4: Run** `node --test tests/` → PASS
- [ ] **Step 5: Verify in browser:** con la preview de la Task 3, crear un documento y esperar a "Sincronizado". En Drive (navegador) aparece `FilmFlow Workflow/<nombre>.ffworkflow` compartido con el admin solo si la cuenta no es la del admin. En una segunda pestaña privada con la misma cuenta, el documento aparece. Editar en una pestaña → la otra lo recibe en menos de 60 s. Editar en ambas sin conexión (DevTools offline) y reconectar → se ven 2 documentos, uno con "(conflicto …)". Recorrer la Review Focus 4.
- [ ] **Step 6: Commit** — `git commit -am "Sincronización con Google Drive en la web"` (incluir `git add` de los archivos nuevos)
- [ ] **Step 7: Publicar y validar en iPhone:** push a `main` (despliega Pages). En un iPhone: abrir la web, "Agregar a inicio", abrir desde el ícono e iniciar sesión. **Si el popup de OAuth falla en modo standalone**, cambiar `FFAuth.signIn` a redirect en la misma ventana (`https://accounts.google.com/o/oauth2/v2/auth?response_type=token&…&redirect_uri=<url de la app>` y leer `#access_token` al volver), repetir la prueba y hacer commit.

---

## Fase 2 — Sin conexión en la web

### Task 5: Service worker

**Files:**
- Create: `web/sw.js`
- Modify: `web/index.html` (registro: `if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js')`)

**Interfaces:**
- `sw.js`: `const CACHE = 'ff-v16'`. Lista del app shell: `./`, `index.html`, `app.css`, `doc.css`, `cameras.js`, `defaults.js`, `web.js`, `renderer.js`, `app.js`, `config.js`, `sync-plan.js`, `drive.js`, `auth.js`, `sync.js`, `account.js`, `manifest.json`, `brand-icon.png`, `apple-touch-icon.png` (con su `?v=16`). Estrategia cache-first y actualización en segundo plano, solo para el mismo origen; nunca cachea `googleapis.com` ni `accounts.google.com`. En `activate` borra las cachés que no son `CACHE`.

- [ ] **Step 1: Implement `web/sw.js`** y el registro.
- [ ] **Step 2: Verify in browser:** cargar la preview y recargar una vez. En DevTools Application, el SW aparece activo. Marcar offline y recargar → la app abre con la sesión guardada y los documentos. Editar y volver a online → el chip pasa a "Sincronizado".
- [ ] **Step 3: Verify en iPhone (tras push):** con la app de inicio ya abierta una vez, activar modo avión, abrir la app, editar, desactivar modo avión → sincroniza.
- [ ] **Step 4: Commit** — `git add web/sw.js web/index.html && git commit -m "Web sin conexión con service worker"`

---

## Fase 3 — App del Mac

### Task 6: Login nativo y proxy de Drive en el Mac

**Files:**
- Create: `Sources/GoogleAuth.swift`
- Modify: `Sources/main.swift` (comandos del bridge `authRestore`, `authSignIn`, `authAddScope`, `authSignOut`, `driveRequest`, `kvGet`, `kvSet`, `libWipe`)
- Modify: `build.sh` (compilar `Sources/*.swift`)
- Modify: `web/auth.js` (rama `hasNative`: las mismas funciones `FFAuth.*` delegan en `native(...)`; `transport` = `req => native('driveRequest', req)`)

**Interfaces:**
- `final class GoogleAuth` (singleton `shared`):
  - `signIn(clientId: String, scopes: [String], anchor: NSWindow, completion: (Result<[String: Any], Error>) -> Void)`: `ASWebAuthenticationSession` con PKCE S256, `callbackURLScheme` = id del cliente invertido (`com.googleusercontent.apps.<id>`), `redirect_uri` = `<scheme>:/oauth2redirect`, `access_type=offline`, `prompt=consent` solo la primera vez y `hd=filmflowtv.com`. Intercambia el código en `https://oauth2.googleapis.com/token`, guarda el refresh token en el Llavero (servicio `com.filmflowtv.workflow.google`, cuenta = email) y devuelve el userinfo.
  - `accessToken(completion: (Result<String, Error>) -> Void)`: cachea el token hasta 60 s antes de que venza y luego lo renueva con el refresh token.
  - `restore() -> [String: Any]?` (identidad guardada si hay refresh token), `addScope(_:)`, `signOut()` (revoca en `https://oauth2.googleapis.com/revoke` y borra del Llavero).
- Bridge `driveRequest {method, url, headers, body}` → `{status, body, location}`, con `Authorization` añadido en Swift. Solo acepta URLs que empiezan por `https://www.googleapis.com/` u `https://openidconnect.googleapis.com/`; cualquier otra → error "URL no permitida".
- kv en el Mac: archivos en `appSupport/kv/<safeID(key)>.txt`. `libWipe` borra `Proyectos/*`, `plantilla-base.ffworkflow`, `ultimo-proyecto.txt` y `kv/`.

- [ ] **Step 1: Implement** `GoogleAuth.swift`, los comandos del bridge y la rama nativa de `auth.js`.
- [ ] **Step 2: Build** — Run: `./build.sh`. Expected: `Built: build/FilmFlow Workflow.app`, sin errores.
- [ ] **Step 3: Verify en el Mac:** abrir la app → pantalla de login → "Iniciar sesión con Google" abre la hoja del sistema → entra. Cerrar y volver a abrir → entra sin login. Crear un documento → aparece en Drive y en la web con la misma cuenta. En la consola del inspector, `native('driveRequest',{method:'GET',url:'https://example.com'})` → error "URL no permitida".
- [ ] **Step 4: Commit** — `git add Sources build.sh web/auth.js && git commit -m "Mac: login con Google y proxy de Drive"`

### Task 7: Migración desde iCloud y retiro del código de iCloud

**Files:**
- Modify: `Sources/main.swift` (quitar `ICloudBackup`, el timer de 20 s, el observer de `didBecomeActive` para iCloud y los comandos `backup*`; añadir `icloudImportList` y `icloudImport {ids}`, que leen `iCloud Drive/FilmFlow Workflow/Proyectos` y copian a la biblioteca solo los ids que no existen o son más nuevos)
- Modify: `web/app.js` (quitar `backupBar` y `openRestore`; en el primer arranque en el Mac tras el login, si `kv('migration.icloud')` no existe e `icloudImportList` devuelve algo, preguntar con `confirm`: "¿Traer N proyectos de tu copia en iCloud Drive?"; después guardar `migration.icloud = 'done'`)
- Modify: `README.md` (secciones de backup y versión web según el spec), `make-dmg.sh` (texto LÉEME: paso 3 → "Inicia sesión con tu correo @filmflowtv.com; tus proyectos se guardan en tu Google Drive")

- [ ] **Step 1: Implement** los cambios.
- [ ] **Step 2: Build** `./build.sh` → `Built: …`, y `grep -n "ICloudBackup\|iCloud" Sources/*.swift web/*.js` → solo las coincidencias de `icloudImport*` y su texto.
- [ ] **Step 3: Verify en el Mac:** borrar `kv/migration.icloud.txt`, abrir la app → aparece la pregunta → Aceptar → los proyectos aparecen en Mis proyectos y en Drive, sin duplicados de los que ya estaban. Las carpetas de iCloud siguen intactas (`ls` antes y después).
- [ ] **Step 4: Commit** — `git commit -am "Migración desde iCloud y retiro del backup en iCloud"`

---

## Fase 4 — Administrador

### Task 8: Vista Equipo y modo solo lectura

**Files:**
- Create: `web/team.js`
- Modify: `web/app.js` (botón "Equipo" en Mis proyectos solo si `identity.email === FFConfig.ADMIN_EMAIL`; `loadProject(p, { readOnly, owner })`: con `readOnly`, `changed()` y `saveToLibrary()` no hacen nada, aparece el banner "Documento de <owner> · solo lectura" con los botones "Duplicar en mis proyectos" y "Cerrar", y "Exportar PDF" sigue activo)
- Modify: `web/app.css` (banner y overlay con las clases `lib-ov` y `lib-card` existentes)

**Interfaces:**
- Consumes: `FFAuth.ensureScope('https://www.googleapis.com/auth/drive.readonly')`, `FFDrive.listTeam()`, `FFDrive.downloadDoc()`.
- Produces: `FFTeam.open({ drive, onOpen(projectJson, owner) })`: overlay con buscador; grupos por dueño (nombre, correo, número de documentos); filas con nombre, documento, versión y fecha; acción "Ver".

- [ ] **Step 1: Implement** `team.js` y el modo solo lectura.
- [ ] **Step 2: Verify:** con una segunda cuenta `@filmflowtv.com` de prueba, crear un documento en la web. Con la cuenta del administrador, Mis proyectos › Equipo → pide permiso de Drive la primera vez → aparece la otra cuenta con su documento → Ver → se abre con el banner. Editar no guarda nada (recargar y comprobar). Duplicar → queda en Mis proyectos del admin y se sincroniza. En el Drive de la cuenta de prueba, quitar el permiso del admin → tras el siguiente ciclo (≤60 s) vuelve a estar.
- [ ] **Step 3: Commit** — `git add web/team.js && git commit -am "Vista Equipo para el administrador"`

---

## Fase 5 — Cerrar sesión y distribución

### Task 9: Cerrar sesión

**Files:**
- Modify: `web/account.js` (menú de usuario con foto, nombre y "Cerrar sesión")

**Interfaces:**
- Consumes: `FFSync.runOnce`, `FFSync.pending()`, `native('libWipe')`, `FFAuth.signOut()`.
- Flujo: `runOnce()`; si `pending() > 0`, mostrar `confirm("Hay N cambios sin subir a Drive. Si cierras sesión se perderán. ¿Cerrar sesión igual?")`; luego `libWipe` → `signOut` → `location.reload()`.

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Verify** en la web y en el Mac: cerrar sesión → pantalla de login y biblioteca vacía; volver a entrar → los documentos bajan de Drive. Sin conexión con un cambio pendiente, cerrar sesión → aparece la advertencia con N = 1.
- [ ] **Step 3: Commit** — `git commit -am "Cerrar sesión"`

### Task 10: DMG firmado y notarizado

**Files:**
- Modify: `build.sh` (si existe `DEVELOPER_ID` en el entorno: `codesign --force --deep --options runtime -s "$DEVELOPER_ID"`; si no, firma ad-hoc como hoy)
- Modify: `make-dmg.sh` (si existe `NOTARY_PROFILE`: firmar el DMG con `DEVELOPER_ID`, `xcrun notarytool submit "$OUT" --keychain-profile "$NOTARY_PROFILE" --wait` y `xcrun stapler staple "$OUT"`; el LÉEME quita el paso de "clic derecho › Abrir" cuando está notarizado)
- Modify: `README.md` (cómo configurar `DEVELOPER_ID` y `xcrun notarytool store-credentials`)

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Verify sin credenciales:** `./build.sh && ./make-dmg.sh` → genera el DMG como hoy.
- [ ] **Step 3: Verify con credenciales (requiere la cuenta Apple Developer del administrador):** `spctl -a -vvv -t install "build/FilmFlow Workflow <v>.dmg"` → `accepted source=Notarized Developer ID`.
- [ ] **Step 4: Commit** — `git commit -am "Firma y notarización opcionales del DMG"`
