# Configuración de Google Cloud (administrador)

Esta guía crea los dos IDs de cliente OAuth que necesita FilmFlow Workflow para el login con Google (solo `@filmflowtv.com`) y la sincronización con Drive. Hazla con la cuenta de administrador de la organización `filmflowtv.com`.

## 1. Crear el proyecto
1. Entra en https://console.cloud.google.com con tu cuenta `@filmflowtv.com`.
2. En el selector de proyectos, elige la organización **filmflowtv.com** y pulsa **Proyecto nuevo**.
3. Nombre: `FilmFlow Workflow`. Crea el proyecto y selecciónalo.

## 2. Activar la API de Drive
1. Menú **APIs y servicios > Biblioteca**.
2. Busca **Google Drive API** y pulsa **Habilitar**.

## 3. Pantalla de consentimiento OAuth
1. **APIs y servicios > Pantalla de consentimiento de OAuth** (o **Google Auth Platform > Branding**).
2. Tipo de usuario: **Interna** (solo cuentas de la organización).
3. Nombre de la app: `FilmFlow Workflow`; correo de asistencia: el tuyo.
4. En **Acceso a los datos / Permisos**, añade estos scopes:
   - `openid`
   - `email`
   - `profile`
   - `https://www.googleapis.com/auth/drive.file`
   - `https://www.googleapis.com/auth/drive.readonly`
5. Guarda.

## 4. Cliente web
1. **APIs y servicios > Credenciales > Crear credenciales > ID de cliente de OAuth**.
2. Tipo de aplicación: **Aplicación web**. Nombre: `FilmFlow Web`.
3. **Orígenes autorizados de JavaScript**:
   - `https://milogarzon.github.io`
   - `http://localhost:8765`
4. No hace falta URI de redirección. Crea el cliente y copia el **ID de cliente**.

## 5. Cliente iOS (app de Mac)
1. **Crear credenciales > ID de cliente de OAuth**, tipo **iOS**. Nombre: `FilmFlow Mac`.
2. ID del paquete (bundle ID): `com.filmflowtv.workflow`.
3. Crea el cliente y copia el **ID de cliente**.

## 6. Pegar los IDs
Edita `web/config.js` y sustituye `PENDIENTE`:

```js
WEB_CLIENT_ID: '<ID del cliente web>.apps.googleusercontent.com',
MAC_CLIENT_ID: '<ID del cliente iOS>.apps.googleusercontent.com',
```

Mientras valgan `PENDIENTE`, la pantalla de acceso mostrará "Falta configurar Google". Tras cambiarlos, sube los cambios y recarga la web (puede tardar unos minutos en propagarse en GitHub Pages).

Después de pegar los IDs, sube la versión de los archivos para que ningún dispositivo se quede con el `config.js` viejo en caché: cambia **todos** los `?v=N` de `web/index.html` por `?v=N+1` y, a la vez, `CACHE = 'ff-vN'` de `web/sw.js` por `'ff-vN+1'` (también los `?v=` de la lista `SHELL` en `web/sw.js`). Luego vuelve a compilar el Mac (`./build.sh`).
