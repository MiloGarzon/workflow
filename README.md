# FilmFlow Workflow

App de macOS para crear los documentos de flujo de trabajo (workflow) de FilmFlow y exportarlos a PDF.

## Instalar
Arrastra `build/FilmFlow Workflow.app` a la carpeta **Aplicaciones**.
Si macOS avisa que no puede verificar al desarrollador: clic derecho sobre la app → **Abrir**.

## Uso rápido
- **Proyecto**: nombre, código, productora, versión, fecha, modo **Oscuro/Claro**, color de acento, logos e imagen de portada.
- **Mis proyectos** (⌘P): todos los workflows se guardan solos dentro de la app y siguen siendo editables. Desde ahí: abrir, duplicar (para una nueva versión), exportar como archivo `.ffworkflow`, eliminar (va a la Papelera) o importar un archivo.
- **Secciones** (barra izquierda): arrastra para reordenar; el interruptor de cada hoja la enciende o apaga en el PDF. **＋ Añadir sección** inserta plantillas (Captura de cámara, Audio, Data workflow, Storage, Laboratorio, Burn-ins, etc.).
- **Traer hoja de otro documento**: el botón ⇆ de una hoja la reemplaza por una copia exacta de cualquier hoja de otro proyecto de Mis proyectos (mismo lugar y número); **＋ Añadir sección › Desde otro documento…** la añade como hoja nueva. El documento de origen no se modifica.
- **Cámaras**: en la sección de cámaras, **＋ Añadir cámara** agrega las que necesites (copia las especificaciones de la anterior) y puedes elegir 1, 2 o 3 por fila.
- **Uso de la hoja** (panel Sección): *Normal* (fluye en varias hojas), *Una sola hoja* (reduce si no cabe), *Llenar la hoja* (agranda todo hasta ocupar la hoja completa y lo reparte de arriba a abajo) o *Repartir en la hoja* (tamaño normal, bloques repartidos de arriba a abajo).
- **Diseño de cada bloque**: *Escala del bloque* (80 %–200 %) para agrandar o achicar un bloque frente a los demás, y *Ubicar al final de la hoja* para bajar ese bloque (y los siguientes) al pie de la hoja.
- **Una sola página / Columnas libres** (panel Sección): “Todo en una sola página” mete la sección en una hoja y la reduce si no cabe; “Columnas libres” deja elegir por bloque columna izquierda, derecha o ancho completo. El cálculo de storage con 4+ cámaras se muestra en 2 columnas.
- **Imágenes vacías**: un bloque de imagen sin archivo no sale en el PDF; una hoja que solo tiene imágenes vacías se omite (aparece marcada “sin img”).
- **Bloques**: párrafo, viñetas, datos `Clave: Valor`, cámara, tarjeta de especificaciones, tabla `col | col`, imagen, nota, contactos, nomenclatura, cálculo de storage, diagrama de flujo, salto de página. Botón de ancho (Completo / ½ / ⅓) para poner bloques lado a lado.
- **Imágenes**: arrastrar, pegar (⌘V) o “Elegir…”.
- **Formato de texto**: cada caja de texto tiene una barra con negrita (⌘B), cursiva (⌘I), subrayado (⌘U), tachado (⌘⇧X), resaltado (⌘⇧H), lista con viñetas (⌘⇧8), lista numerada (⌘⇧7), sangría (Tab / ⇧Tab), alineación y tamaño de texto. Se guarda como marcas: `**negrita**`, `*cursiva*`, `++subrayado++`, `~~tachado~~`, `==resaltado==`, `- viñeta`, `1. número`.
- La paginación es automática; las secciones pueden ser verticales u horizontales.
- ⌘S guardar ahora, ⌘N nuevo (desde la plantilla base), ⌘O importar archivo, ⌘⇧S exportar archivo, ⌘E exportar PDF.
- “Guardar como plantilla base” (en Proyecto) hace que los nuevos proyectos partan de tu versión.
- **Inicio de sesión y backup en Google Drive**: al abrir la app inicias sesión con tu correo `@filmflowtv.com`. Tus proyectos se guardan en tu Google Drive (carpeta `FilmFlow Workflow`) y se sincronizan solos cada minuto, también con la versión web; si hay un conflicto gana el más reciente y la otra versión se conserva como copia. Sin conexión puedes seguir trabajando y todo se sincroniza al volver.
- **Migración desde iCloud**: la primera vez que inicias sesión en el Mac, si encuentra una copia antigua en `iCloud Drive/FilmFlow Workflow/Proyectos`, te ofrece traer esos proyectos (solo los que faltan o son más nuevos). Las carpetas de iCloud no se modifican.
- Los proyectos viven en `~/Library/Application Support/FilmFlow Workflow/Proyectos/`.

## Recompilar
`./build.sh` (requiere Xcode). El diseño del PDF está en `web/doc.css` y `web/renderer.js`; las plantillas de sección en `web/defaults.js`.

## Instalar en otros Mac
`./make-dmg.sh` genera `build/FilmFlow Workflow <versión>.dmg`. La primera vez en otro Mac: clic derecho › Abrir.

### Firma y notarización (opcional)
Sin configurar nada, la app y el DMG se firman ad-hoc (en otro Mac: clic derecho › Abrir la primera vez). Para distribuir sin ese paso hace falta una cuenta Apple Developer; ambas variables son opcionales:
- `DEVELOPER_ID`: certificado "Developer ID Application" instalado en el Llavero, p. ej. `export DEVELOPER_ID="Developer ID Application: Nombre (TEAMID)"`. `build.sh` firma la app con hardened runtime (y `make-dmg.sh` firma el DMG).
- `NOTARY_PROFILE`: perfil de credenciales guardado una vez con `xcrun notarytool store-credentials <perfil>` (pide Apple ID, Team ID y una contraseña específica de app); luego `export NOTARY_PROFILE=<perfil>`. Requiere también `DEVELOPER_ID`.

```
export DEVELOPER_ID="Developer ID Application: …"
export NOTARY_PROFILE=<perfil>
./build.sh && ./make-dmg.sh
```
Con ambas, `make-dmg.sh` envía el DMG a Apple (`notarytool submit --wait`) y le grapa el ticket (`stapler staple`); si la notarización falla, el script se detiene con error. Comprobar: `spctl -a -vvv -t install "build/FilmFlow Workflow <versión>.dmg"`.

## Configurar Google (antes de publicar)
El inicio de sesión y Drive necesitan un proyecto de Google Cloud: sigue `docs/google-cloud-setup.md`. Antes de publicar la web o repartir la app hay que poner los IDs de cliente reales en `web/config.js` (`WEB_CLIENT_ID`, `MAC_CLIENT_ID`); mientras digan `PENDIENTE` la pantalla de acceso muestra "Falta configurar Google".

## Pruebas
`npm test` (o `node --test tests/`) ejecuta las pruebas de sincronización, Drive, login y renderizado; no necesitan red ni dependencias.

## Publicar una versión
Regla: en cada cambio de `web/` que se publique, sube **juntos** todos los `?v=N` de `web/index.html` y `CACHE = 'ff-vN'` de `web/sw.js` (incluidos los `?v=` de su lista `SHELL`) al mismo número nuevo. Si no, los dispositivos pueden quedarse con archivos viejos en caché.

## Versión web (iPhone / iPad)
Se publica sola en https://milogarzon.github.io/workflow/ cada vez que se sube a GitHub un cambio en `web/` (GitHub Actions, `.github/workflows/pages.yml`).
- Inicia sesión con tu correo `@filmflowtv.com`: tus proyectos son los mismos que en el Mac (se sincronizan por Google Drive).
- En iPhone/iPad: Safari › Compartir › “Agregar a inicio” para usarla como app. Funciona sin conexión: los cambios se guardan en el dispositivo y se sincronizan al reconectar.
- Cerrar sesión borra la biblioteca local del dispositivo (lo guardado en Drive no se toca).
- **Equipo** (solo la cuenta de administración, `ADMIN_EMAIL` en `web/config.js`): en Mis proyectos, el botón **Equipo** muestra los documentos que cada persona compartió en modo lectura; se abren sin poder editarlos y se pueden duplicar en tus proyectos.
- PDF en iOS: botón PDF › Compartir › Guardar en Archivos.
