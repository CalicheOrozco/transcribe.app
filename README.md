# Transcribe

Saca el transcript de cualquier video o audio directamente en tu navegador, con tiempos y traducción opcional. Tus archivos no salen de tu equipo: no hay servidor, ni cuentas, ni claves de API.

Basado en [subvid.app](https://github.com/midudev/subvid.app). Reutiliza su transcripción con Whisper, su detección de idioma, su extracción de audio y su traducción, pero sin el editor de subtítulos ni la exportación de video.

## Qué hace

1. **Eliges un archivo**: MP4, MOV, WebM, MKV, MP3, WAV, M4A, OGG… Lo arrastras o lo buscas.
2. **Opciones**:
   - **Idioma del audio**: se detecta solo, o lo eliges a mano si se equivoca.
   - **Modelo**: **Base** (más rápido) o **Small** (más preciso, pero pesa unas 3 veces más y tarda más).
3. **Ves el proceso**: extraer el audio → descargar el modelo (MB y %) → detectar el idioma → transcribir (fragmento N de M, %). También muestra el tiempo transcurrido, cuánto falta aproximadamente y si usa la GPU (WebGPU) o la CPU. El texto aparece en vivo mientras transcribe, y puedes cancelar en cualquier momento.
4. **Dos vistas**, sin volver a transcribir:
   - **Con tiempos**: `[01:23] texto…`. Clic en el tiempo para saltar a ese momento del video o audio.
   - **Texto corrido**: agrupado en párrafos. Clic en una frase para saltar a ese momento.
5. **Corregir**: en la vista con tiempos, haz clic en una frase y edítala (Enter para terminar). Si ya estaba traducida, su traducción queda marcada y aparece el botón **Traducir lo editado**.
6. **Traducir**: elige el idioma y pulsa **Traducir**. La traducción aparece en una columna al lado y la puedes ocultar con **Mostrar traducción**.
7. **Exportar**: **Copiar**, **.txt** o **.docx**, con el original, la traducción o ambos, en la vista que tengas elegida (con tiempos o texto corrido).

> No guarda historial. Lo que no exportes se pierde al recargar o cerrar la página; la app te avisa antes de salir.

## Requisitos

| Necesitas | Versión | Cómo revisarlo |
| --- | --- | --- |
| [Node.js](https://nodejs.org) | 24 o más reciente | `node -v` |
| [pnpm](https://pnpm.io) | Reciente (probado con la 12) | `pnpm -v` |
| Navegador | Chrome o Edge recientes (recomendado) | — |
| Internet | Solo la primera vez que usas cada modelo | — |

Si no tienes pnpm, instálalo con:

```sh
npm install -g pnpm
```

### Sobre el navegador

- **Chrome o Edge**: usan la GPU (WebGPU), que es unas 2 veces más rápida. Chrome además trae un **traductor integrado** que no necesita descargar modelos desde la app.
- **Firefox**: funciona, pero transcribe con la CPU (más lento) y traduce con los modelos locales.
- **Safari**: no lo he probado.

## Cómo correrlo

### 1. Instalar las dependencias (solo la primera vez)

Abre una terminal en la carpeta del proyecto:

```sh
cd C:\Users\Caliche\Videos\transcribe.app
pnpm install
```

### 2. Arrancar la app

```sh
pnpm dev
```

Abre en el navegador:

- Español: <http://localhost:4321/>
- Inglés: <http://localhost:4321/en/>

Para detenerla, presiona `Ctrl + C` en la terminal.

### 3. Usarla

1. Arrastra un video o audio a la zona de arriba a la izquierda.
2. Elige el idioma del audio (o déjalo en "Detectar automáticamente") y el modelo.
3. Pulsa **Transcribir** y sigue el avance en el panel **Proceso**.
4. Cuando termine, cambia de vista, corrige, traduce o exporta.

### La primera vez tarda más

La primera transcripción descarga cosas que después quedan guardadas en la caché del navegador:

| Qué | De dónde | Cuándo |
| --- | --- | --- |
| Modelo Whisper base (~190 MB con GPU) o small (unas 3 veces más) | Hugging Face | La primera vez que usas cada modelo |
| Motor ONNX Runtime | jsDelivr | La primera vez |
| FFmpeg (~32 MB) | jsDelivr | Solo si el navegador no puede leer el archivo por sí mismo |
| Traductor | Chrome, o un modelo local de Hugging Face (de ~110 MB hasta casi 900 MB según el par de idiomas) | La primera vez que traduces entre esos idiomas |

Después de eso, transcribir es mucho más rápido. Por ejemplo, un audio de 53 s tardó 49 s la primera vez (incluida la descarga) y 30 s las siguientes, con la GPU.

## Otros comandos

```sh
pnpm test                    # pruebas de la lógica del transcript
pnpm check                   # revisión de tipos
pnpm build                   # genera la versión final en dist/
pnpm preview                 # sirve dist/ en http://localhost:4321
pnpm dev --port 4400         # usar otro puerto si el 4321 está ocupado
```

## Problemas comunes

| Problema | Solución |
| --- | --- |
| `pnpm` no se reconoce | Instálalo con `npm install -g pnpm` y abre una terminal nueva. |
| Error sobre la versión de Node | Actualiza Node.js a la versión 24 o más reciente. |
| El puerto 4321 está ocupado | `pnpm dev --port 4400` y abre <http://localhost:4400/>. |
| Se queda en "Descargar el modelo" | Revisa tu conexión: la primera vez descarga el modelo de Hugging Face. |
| Aparece "La GPU falló, reintentando en CPU…" | No tienes que hacer nada: la app vuelve a empezar sola con la CPU. |
| "Este archivo no tiene pista de audio" | El video no tiene sonido; prueba con otro archivo. |
| "Copiar" no funciona | Abre la app en `localhost` (no con la IP de tu red): el navegador solo permite copiar en `localhost` o `https`. |
| Quieres liberar espacio de los modelos | En Chrome: Configuración → Privacidad y seguridad → Datos de sitios → busca `localhost` y bórralos. |

## Cómo está hecho

Sitio estático con [Astro](https://astro.build) y [Tailwind CSS](https://tailwindcss.com). La IA corre en el navegador con [transformers.js](https://huggingface.co/docs/transformers.js).

| Pieza | Archivo |
| --- | --- |
| Página e interfaz | `src/components/App.astro`, `src/scripts/main.ts` |
| Estilos (modo oscuro, acento verde) | `src/styles/global.css` |
| Textos de la interfaz en español e inglés | `src/i18n/ui.ts` |
| Extraer el audio (WebCodecs con mediabunny; FFmpeg WASM de respaldo) | `src/scripts/media/audio.ts` |
| Whisper en un Web Worker (detección de idioma, texto en vivo) | `src/scripts/transcriber.worker.ts` |
| Cliente de los workers (reintento en CPU si falla la GPU, cancelar) | `src/scripts/transformersClient.ts` |
| Segmentos, párrafos, vista en vivo y exportar a texto | `src/scripts/transcript.ts` |
| Traducción (traductor de Chrome → MarianMT → NLLB) | `src/scripts/translation.ts`, `src/scripts/translation.worker.ts` |
| Exportar a Word | `src/scripts/exportDocx.ts` |
| Idiomas y modelos | `src/scripts/languages.ts` |
| Pruebas | `tests/transcript.test.ts` |

## Licencia

Contiene código de subvid.app, publicado bajo la [PolyForm Noncommercial License 1.0.0](LICENSE): se puede usar para fines personales y no comerciales, pero no para fines comerciales.

Required Notice: Copyright (c) 2026 midudev and contributors.
