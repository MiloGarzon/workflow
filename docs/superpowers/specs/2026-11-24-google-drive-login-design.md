# Login FilmFlow y backup en Google Drive

## Para qué
Hoy la app solo sirve para una persona: el backup va al iCloud personal y la web se comunica con el Mac a través de la carpeta de iCloud. Ahora otros colaboradores de FilmFlow tienen que poder instalar el DMG o abrir el enlace de la web y crear sus propios documentos desde cero, en computador, iPhone o iPad, y también sin conexión. Cada uno guarda su backup en el Drive de su correo corporativo. El administrador (Camilo) puede ver los documentos de todos.

## Objetivos
- **Login obligatorio con Google**, solo para cuentas `@filmflowtv.com`. La primera vez hay que iniciar sesión con conexión. Después la app abre sin conexión con la sesión guardada.
- **Backup y sincronización en el Drive de cada usuario:** la carpeta `Mi unidad › FilmFlow Workflow` guarda un archivo `.ffworkflow` por documento. La misma cuenta en el Mac, el iPhone y el iPad ve los mismos documentos.
- **Funcionalidad completa en la web**, que se instala como app (PWA) y abre sin conexión.
- **Sin conexión primero:** todo se guarda en el dispositivo al instante y se sincroniza con Drive cuando hay red.
- **Cada usuario ve solo sus documentos.**
- **Administrador:** la carpeta de cada usuario se comparte automáticamente con el administrador en modo lector. El administrador tiene en la app una vista "Equipo" con los documentos de cada persona, que puede abrir en solo lectura, exportar a PDF o duplicar en su biblioteca.
- **Migración:** los proyectos que ya existen (biblioteca del Mac, copia de iCloud y biblioteca de la web) suben a Drive al iniciar sesión por primera vez.
- **DMG que se instala sin advertencias** (firmado y notarizado).

## No objetivos
- Edición simultánea en tiempo real. Casi nunca dos personas editan el mismo documento.
- Compartir documentos entre colaboradores desde la app. Si hace falta, se exporta el `.ffworkflow`, como hoy.
- Plantilla base común de FilmFlow para todos. Cada usuario tiene la suya, igual que hoy. Queda para después.
- Separar las imágenes del JSON. Siguen dentro del `.ffworkflow` como data URL.
- Servidor propio o base de datos.

## Anti-objetivos
- Que la app pueda ver el resto del Drive de un colaborador. Se usa el scope `drive.file`, salvo el administrador (ver abajo).
- Perder un cambio por un conflicto de sincronización. La versión perdedora siempre se conserva como copia.
- Que un colaborador vea documentos ajenos.
- Que alguien fuera de `filmflowtv.com` entre a la app.

## Enfoques
- **A. Drive de cada usuario + compartir la carpeta con el administrador (elegido).** No necesita servidor, no tiene costo y cada uno es dueño de lo suyo.
- **B. Unidad compartida del equipo.** Se descartó porque el usuario quiere que cada colaborador haga backup en su propio Drive.
- **C. Base de datos central (Firebase o Supabase).** Se descartó: daría tiempo real, pero obliga a rehacer el almacenamiento y el modo sin conexión, y añade costo y mantenimiento.
- **D. Cuenta de servicio con acceso a todo el dominio para el administrador.** Se descartó porque exige un servidor y da a la app acceso a todo el Drive de la empresa.

## Diseño

### Configuración en Google Cloud (la hace el administrador una vez)
- Un proyecto de Google Cloud dentro de la organización filmflowtv.com, con la Drive API activada.
- Pantalla de consentimiento de tipo **Interna**: Google bloquea cualquier cuenta fuera del dominio. Como es interna, los scopes restringidos no requieren verificación de Google.
- Dos clientes OAuth:
  - **Aplicación web**, con orígenes autorizados `https://milogarzon.github.io` y `http://localhost:8765`.
  - **iOS**, con bundle id `com.filmflowtv.workflow`, para el Mac. Google admite este tipo de cliente en macOS con PKCE y sin secreto, y redirige a `com.googleusercontent.apps.<id>:/oauth2redirect`.
- Los IDs de cliente y el correo del administrador se guardan en `web/config.js`. No son secretos.

### Identidad
- Scopes para todos: `openid email profile https://www.googleapis.com/auth/drive.file`.
- Después de iniciar sesión, la app llama a `https://openidconnect.googleapis.com/v1/userinfo` y solo acepta la cuenta si `hd === "filmflowtv.com"` y `email_verified`. Esto es una segunda barrera; la primera es la pantalla de consentimiento interna.
- La identidad (`email`, `name`, `picture`) se guarda en el dispositivo y permite abrir la app sin conexión.
- **Web:** se usa Google Identity Services (token client). El token de acceso dura 1 hora y no hay refresh token. Cuando vence, se pide uno nuevo en silencio (`prompt: ''`). Si el navegador lo bloquea, aparece "Reconectar con Google" en la barra y el documento sigue funcionando local mientras tanto.
- **Mac:** Google no permite el login dentro de un WKWebView, así que se usa `ASWebAuthenticationSession` con PKCE y el refresh token se guarda en el Llavero. El token nunca pasa a JavaScript: las llamadas a Drive desde la app del Mac pasan por un proxy nativo (`native('driveRequest')`). Así además se evita el problema de CORS de las páginas `file://`.
- **Cerrar sesión** (menú de usuario): sincroniza lo pendiente, borra la biblioteca local y la sesión, y vuelve a la pantalla de login. Si quedan cambios sin subir porque no hay conexión, lo advierte y pide confirmar.

### Estructura en Drive
- La carpeta `FilmFlow Workflow` está en la raíz de Mi unidad, la crea la app y su id se guarda en local. Si ya existe una carpeta creada por la app, la reutiliza.
- Cada documento es un archivo `<Nombre> <Versión>.ffworkflow` (la misma regla de `syncName`), con `mimeType: application/json`.
  - `appProperties.ffId` es el id del proyecto e identifica el documento aunque se renombre.
  - `appProperties.ffModified` es el `updatedAt` del proyecto.
  - `description` guarda el JSON de `projectMeta`, para listar sin descargar.
- La plantilla base se guarda en `plantilla-base.ffworkflow`, con `appProperties.ffKind = "base"`.
- Las versiones anteriores y lo borrado quedan en el historial de versiones y en la papelera de Drive (30 días). Reemplazan a `Historial/` y `Eliminados/`.

### Sincronización
- La biblioteca local sigue igual: archivos en Application Support en el Mac e IndexedDB en la web. La interfaz nunca espera a Drive.
- Para cada documento se guarda en local un **estado de sincronización**: `{ ffId, driveId, syncedModified, syncedDriveTime }`, es decir, el `updatedAt` y el `modifiedTime` de Drive en la última sincronización correcta.
- **Cuándo se sincroniza:** al abrir la app, al volver el foco o la conexión (`online`), 5 s después de cada guardado y cada 60 s mientras la app está abierta.
- **Cómo:** se lista la carpeta (archivos no eliminados) y una función pura `planSync(local, remote, state)` decide qué hacer con cada documento:

| Local | Drive | Acción |
|---|---|---|
| cambió desde la última sincronización | igual | subir |
| igual | cambió | descargar y avisar al editor (`onExternalUpdate`) |
| cambió | cambió | conflicto: gana el `updatedAt` más reciente y la otra versión se guarda como documento nuevo "Nombre (conflicto AAAA-MM-DD HH:MM)" |
| existe, nunca sincronizado | no existe | subir como nuevo |
| no existe | existe y no tiene estado | descargar (viene de otro dispositivo) |
| borrado en local | existe | enviar a la papelera de Drive |
| existe y no cambió | ya no está (lo borraron en otro dispositivo) | borrar en local |
| existe y cambió | ya no está | volver a subir como nuevo |

- La subida es siempre resumable (`uploadType=resumable`), así funciona con cualquier tamaño de documento.
- Si hay un error de red o de cuota, se reintenta en el siguiente ciclo. Los errores de autenticación muestran "Reconectar con Google".
- En la barra se muestra el estado: "Sincronizado", "Sincronizando…", "Sin conexión: los cambios se subirán al reconectar" o "Error: …".

### Sin conexión (web)
- Un service worker `web/sw.js` guarda en caché el app shell (html, css, js, íconos, `cameras.js`) con la estrategia "cache-first y actualizar en segundo plano". La caché se nombra con la versión `?v=` y se limpia al cambiar.
- El script de Google Identity Services no está disponible sin conexión. Con una sesión guardada la app abre igual. Sin sesión, la pantalla de login dice "Necesitas conexión para iniciar sesión la primera vez".
- `manifest.json` ya permite instalar la app. Se mantiene.

### Administrador
- Al crear su carpeta, la app de cada usuario la comparte con el administrador: permiso `{ type: user, role: reader, emailAddress: ADMIN_EMAIL }` sin correo de aviso. En cada sincronización comprueba que el permiso exista y, si alguien lo quitó, lo vuelve a crear. El scope `drive.file` permite gestionar permisos de lo que la app creó.
- Como el scope `drive.file` del administrador no ve carpetas que crearon otros, la vista Equipo pide además el scope `drive.readonly` (autorización incremental, solo para su cuenta y solo al abrir esa vista).
- **Vista Equipo** (botón en Mis proyectos, solo visible para `ADMIN_EMAIL`): busca `sharedWithMe` con carpetas llamadas `FilmFlow Workflow` y lista los documentos agrupados por dueño (nombre y correo), con fecha de modificación. Acciones: **Ver** (abre en solo lectura con el aviso "Documento de <persona> · solo lectura" y sin guardado automático), **Exportar PDF** y **Duplicar en mis proyectos**.
- La pantalla de login avisa: "Tus documentos se guardan en tu Google Drive y se comparten en modo lectura con la administración de FilmFlow."

### Migración
- Al primer login en cualquier dispositivo, todo lo que hay en la biblioteca local sube como nuevo (cae en la regla "nunca sincronizado"). Si otro dispositivo ya subió el mismo `ffId`, se reconcilia en lugar de duplicarse.
- En el Mac, antes del primer login, se ofrece una vez "Traer los proyectos de la copia de iCloud", con el mismo restaurar de hoy. Después se retira el código de iCloud (`ICloudBackup`, la sincronización de `Workflows/`, la barra de backup y los botones "Abrir desde iCloud" y "Guardar en iCloud"). Las carpetas de iCloud existentes no se tocan.
- El botón "Guardar en iCloud" de la web vuelve a ser "Guardar". La exportación e importación de `.ffworkflow` siguen disponibles en Mis proyectos.

### Distribución
- La web sigue en GitHub Pages con la misma Action.
- El DMG se firma con Developer ID y se notariza (requiere Apple Developer Program, 99 USD al año, a cargo del administrador). Además, la firma estable evita que el Llavero pida permiso después de cada actualización.

## Decisiones mías (revisables)
- El administrador tiene permiso de lector, no de editor. Para trabajar sobre un documento ajeno, lo duplica.
- Cerrar sesión borra la biblioteca local, pensando en equipos compartidos.
- En un conflicto gana el más reciente y el otro se conserva como copia. No se pregunta al usuario.
- Sincronización cada 60 s, sin la API de cambios de Drive. Es suficiente para decenas de documentos por persona.
- `web/config.js` es público en GitHub Pages: contiene los IDs de cliente (no son secretos) y el correo del administrador. La seguridad real la ponen la pantalla de consentimiento interna y los permisos de Drive.

## Riesgos a validar al empezar
- **Login en la PWA instalada en iPhone/iPad:** las ventanas emergentes de OAuth en modo standalone de iOS pueden fallar. La fase 1 lo prueba primero en un iPhone real. Si falla, se cambia a un redirect OAuth en la misma ventana (`response_type=token`).
- **Tamaño de los documentos con muchas fotos:** la subida resumable lo resuelve, pero la sincronización con datos móviles puede ser lenta.
- **Keychain con firma ad-hoc:** hasta tener Developer ID, el Mac puede pedir acceso al Llavero después de cada recompilación.
