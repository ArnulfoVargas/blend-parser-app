# BlendParser

App de escritorio (Tauri 2 + Rust) que convierte modelos `.blend`, OBJ, FBX, glTF/GLB y PLY con materiales y
texturas en un `.3mf` que Bambu Studio abre **ya pintado por filamento**.

- Carga por arrastrar y soltar, por el diálogo o con "Abrir con…".
- Proyectos `.bpproj` (`Ctrl+S`, `Ctrl+Shift+S`): guardan el modelo extraído con sus texturas,
  la paleta y sus uniones, la pintura manual, las zonas de la cubeta, el tamaño, el giro,
  los cortes, las operaciones de malla y color, la impresora y la purga por par. Se reabren
  sin Blender, desde el menú Archivo (con los recientes), arrastrándolos o con "Abrir con…".
  El historial de deshacer no se guarda. Al cerrar o abrir otro archivo con cambios sin
  guardar se pide confirmación. Exportar el 3MF pasa a `Ctrl+E`.
- Importación multicolor mediante Blender, con avisos persistentes de recursos faltantes y
  aproximaciones de color. Consulta [formatos, unidades y limitaciones](docs/importacion.md).
- Materiales a pintura por triángulo (`paint_color`), con bordes subdivididos como hace Bambu.
- Colores objetivo editables por ranura del AMS, o sugeridos de nuevo con 2 a 12 filamentos.
- Reducción de colores por cercanía (ΔE en Lab): de 10 a 5 uniendo los más parecidos, o
  unión manual de una ranura a otra. Las uniones re-etiquetan la pintura (respetan lo pintado
  a mano) y persisten aunque se recalcule.
- Vista previa 3D: orbitar, mover y acercar; vista de filamentos o de textura original.
- Pincel sobre la malla con los colores objetivo, con deshacer (`Ctrl+Z`).
- Mis filamentos (menú Editar): los 298 colores de un solo tono de Bambu Lab, con su línea
  (PLA Basic, PETG HF…) y su nombre en español e inglés, más los tuyos. Marca los que tienes y,
  con «Sugerir colores solo con los que tengo», la paleta se elige entre esas bobinas (la
  combinación de N que deja menos ΔE frente al modelo). Cada ranura puede llevar su filamento:
  sigue pintando lo mismo, se imprime y estima con el color de la bobina, avisa si se aleja del
  color del modelo, y el 3MF nombra su material y, si Bambu Studio lo trae para la impresora,
  su preset («Bambu PETG HF @BBL X1C»). El inventario se guarda en `filaments.json` y los
  filamentos de cada ranura, en el proyecto.
- Cubeta por color original (`K`): un clic elige el color que el modelo tiene ahí (aunque
  la paleta lo haya unido a otra ranura) y lo manda a la ranura del pincel, en esa zona
  conectada o en todo el modelo, o lo añade como color nuevo. La zona se resalta antes de
  aplicar, se vuelve a clasificar con los bordes finos del modelo original, sobrevive a
  recalcular la pintura mientras no cambien los triángulos y se deshace con `Ctrl+Z`.
- Impresora y boquilla, con buscador: las 87 impresoras de una sola boquilla que trae Bambu
  Studio (Bambu Lab, Anker, Anycubic, Creality, Elegoo, Geeetech, Prusa, Qidi, Tronxy, Troodon,
  Voron y Voxelab), con las boquillas de su perfil, o una impresora propia con su volumen, sus
  boquillas y, si se quiere, el perfil de una del catálogo. Las propias y la última elección se
  guardan en `printers.json`, en la carpeta de configuración de la app.
- Tamaño por ejes (X, Y, Z) con bloqueo de proporciones, escala en %, tamaño original y
  deshacer; ajuste a la placa que respeta el margen, las zonas excluidas de la impresora y
  la reserva de la torre de purga. Regla para medir entre dos puntos del modelo (`M`).
- Desperdicio estimado: purga por cambio según el sentido del cambio de color (editable por
  par y exportada al 3MF), multiplicador, purga inicial, torre y purga aprovechada en relleno,
  con desglose en g, m y mm³. Los ajustes se guardan en `settings.json`.
- Interfaz en español e inglés (menú Editar > Preferencias).
- La boquilla manda en la preparación: los bordes de color no se cortan más fino que media
  boquilla, la estimación usa la altura de capa de su perfil y se avisa de las manchas de color
  demasiado pequeñas para ella.
- Optimizaciones para imprimir más rápido: limpiar islas de color, nivel de detalle de bordes,
  simplificar la malla y aplanar la base, con estimación de cambios de filamento y purga.
- Reparación de malla: une vértices duplicados, quita triángulos degenerados y caras repetidas,
  y elimina piezas sueltas menores que un tamaño dado.
- Separar piezas (`D`): detecta la geometría desconectada de cada objeto (uniendo antes los
  vértices a menos de una tolerancia explícita, para no partir mallas sin soldar), la colorea
  por objeto de destino y permite agrupar piezas, dejarlas en el modelo y elegir si quedan en
  su posición de ensamblaje o sobre la placa. En mallas continuas sólo propone cortes
  (estrechamientos y cambios de color), que se revisan y confirman en Sección.
- Cortar con conectores (`J`): sobre el plano de corte, pasadores con alojamiento o espigas
  sueltas, redondos o cuadrados, con diámetro, profundidad, giro y holgura en mm. Cada conector
  se comprueba antes de cortar (dentro de la sección, separado de los demás, con pared alrededor
  y sin atravesar el modelo) y se ve en la vista antes de confirmar.
- Dividir para la impresora (`K`): cuando el modelo no cabe a su escala, propone el menor
  número de cortes iguales por eje para que cada pieza quepa en el espacio útil de la placa
  (margen, zonas excluidas y torre), permite ajustarlos, apoyar las piezas sobre su corte y
  añadir espigas en las uniones, y reparte las piezas en varias placas del 3MF.
- Región (`X`): un pincel que selecciona parte de la superficie sin pintarla (sólo caras
  visibles o atravesando el modelo, con borrar, ampliar, pieza entera, suavizar e invertir) y la
  elimina o la extrae como pieza, cerrada con una carcasa de grosor elegido o con una tapa a una
  profundidad elegida. La superficie de cierre se ve antes de aplicar.
- Separar por color: en Región, un clic elige todas las caras del mismo filamento, material
  original o color parecido (ΔE ajustable), en todo el modelo o sólo las unidas. Los bordes de
  color que cruzan triángulos pueden convertirse en aristas para que la selección los siga. Cada
  región separada sale como pieza propia o todas en un objeto, y con carcasa se puede dar holgura
  para que la pieza encaje en el hueco que deja.
- Exportar por color: un `.zip` con un STL cerrado por color (cáscara del grosor elegido hacia
  dentro; opcionalmente el color principal como sólido completo) y una lista de colores.
- Piezas en un solo 3MF: cada pieza que se conserva al cortar es un objeto aparte, con su
  origen en el centro de su huella y un nombre estable («Modelo – pieza 2») que sigue a la
  pieza aunque se dejen otras fuera. Al exportar se eligen las piezas; el acomodo fino y el
  reparto en placas se dejan a Bambu Studio (Organizar).
- Miniatura en el 3MF: el modelo con sus colores de filamento, dibujado por el visor
  (tres cuartos, de frente o como se ve; en Preferencias), para Bambu Studio, Bambu Handy y
  el explorador de archivos. Si el visor no puede dibujarla, el 3MF sale sin ella.
- Exportar por color **para armar a mano** (el método por defecto): cada pieza es de un solo color y
  tiene un camino recto y libre para entrar en su sitio, en el orden de la guía. Donde el borde de un
  color es casi plano (una pierna, la cabeza, una bota) esa parte sale entera y se pega sobre el
  corte, con pasadores opcionales; las demás manchas son incrustaciones de paredes rectas que entran
  en su hueco con la holgura elegida. Funciona con modelos abiertos (se cierran antes) y con cáscaras
  que se solapan. Ver [Separar por color para armar a mano](#separar-por-color-para-armar-a-mano).
- Exportar por color **por vóxeles**: divide el modelo en piezas **sólidas** (no cáscaras) que encajan entre sí.
  Cada voxel interior toma el color de la superficie pintada más cercana, o solo hasta una
  profundidad dada sobre un núcleo de un color; las migas se unen a su vecina. Las superficies se
  pulen igual a ambos lados de cada unión: el borde de color queda sobre la superficie del modelo
  (sin ranura), la piel sigue al modelo sin escalones y cada unión se simplifica una sola vez y se
  usa volteada por la otra pieza, así que encajan exactas y siguen cerradas. Por fuera, cada
  pieza lleva la superficie exacta del modelo (aristas vivas incluidas): se hace un poco más grande
  y se recorta contra el modelo con una booleana exacta ([manifold-rust](https://github.com/larsbrubaker/manifold-rust),
  Rust puro). Si el modelo no está cerrado, esa pieza conserva la superficie aproximada y el resumen
  lo dice. Opcionalmente,
  **espigas** como de bloque de juguete: en cada unión con sitio, una espiga redonda (diámetro,
  alto y holgura a elegir) sale de una pieza y entra en un alojamiento de la otra, con pared
  alrededor; la superficie de ambas se coloca exacta sobre su cilindro, así que la holgura se
  respeta aunque sea menor que el vóxel. La guía avisa de qué uniones llevan espiga y de las que
  entrarían desde direcciones cruzadas. El `.zip` trae un
  3MF con las piezas giradas sobre su cara más plana y acomodadas en placas de un solo color, un
  STL por pieza y una guía de armado (`guia-de-armado.html` con imágenes de cada paso, e
  `instrucciones.txt`).
- Exportar por color: un `.zip` con un STL cerrado por color y una lista de colores. Las piezas
  siguen los bordes pintados (cada subdivisión de la pintura, no el color dominante de cada
  triángulo) y cada color es una cáscara del grosor elegido hacia dentro. Opcionalmente el color
  principal es el cuerpo, con un hueco de ese grosor donde encaja cada cáscara: juntos forman el
  modelo sin solaparse.

## Perfiles de impresora en el 3MF

El catálogo es `crates/bp-3mf/src/catalog.json`, generado desde `resources/profiles` de
[BambuStudio](https://github.com/bambulab/BambuStudio) con:

```sh
node scripts/sync-printers.mjs [commit]
```

La build de Cargo convierte el JSON versionado en una tabla Rust dentro de `OUT_DIR`.
La tabla queda embebida en el ejecutable: la app no consulta GitHub ni parsea el JSON
al arrancar. El bake es offline, se repite al cambiar el JSON o el generador y valida
identificadores, volumen, boquillas y presets antes de compilar. El script de arriba
solo se ejecuta manualmente para actualizar los datos desde Bambu Studio; no forma
parte de la build. Guarda el JSON actualizado en Git para reproducir el mismo bake.

Para cada impresora y boquilla, el 3MF nombra el preset de máquina de Bambu Studio, su proceso
por defecto (o el compatible con la capa más cercana a media boquilla) y un PLA para ella. Una
impresora propia sin perfil lleva en el 3MF su volumen (`printable_area`, `printable_height`),
la boquilla y la altura de capa.

Quedan fuera las impresoras de dos extrusores (H2D, H2D Pro, H2C, X2D): su 3MF necesita otra
configuración de filamentos.

## Catálogo de filamentos

`crates/bp-3mf/src/filaments.json` sale de `resources/profiles/BBL/filament/filaments_color_codes.json`
y `resources/profiles/BBL.json` de [BambuStudio](https://github.com/bambulab/BambuStudio):

```sh
node scripts/sync-filaments.mjs [commit]
```

Guarda los colores de un solo tono (los degradados y multicolor no son un color de ranura), el
material de cada línea según su preset y las impresoras para las que Bambu Studio tiene preset.
Como el de impresoras, se ejecuta solo a mano y el JSON se guarda en Git.

## Torre de purga y desperdicio

BlendParser **no cambia la torre** que el 3MF pide a Bambu Studio: sigue en la posición de
siempre (`wipe_tower_x/y`) y la genera el laminador. La app estima su huella como la imprime
Bambu Studio 2, cuadrada y con nervios: el lado justo para el cebado de la capa con más
cambios con un 150 % de separación, nunca menos que el mínimo para su altura (5 mm hasta
5 mm de alto, 20 a 100 mm, 40 a 250 mm, 60 desde 350 mm), más los nervios (8 mm / √2) y 3 mm
de borde; o el lado que se indique. Aparta ese espacio, con la separación y el margen
elegidos, al comprobar si el modelo cabe y al ajustarlo a la placa. El modelo sigue
centrado. Las zonas excluidas (`bed_exclude_area`) salen del perfil de Bambu Studio.

Los cambios se cuentan como el laminador los hace: un color solo cuenta en una capa si ocupa
al menos dos líneas de la boquilla (las astillas de borde no provocan un cambio), y el orden de
los colores se planifica en todas las capas para purgar lo mínimo: cada capa empieza con el
filamento cargado y termina en el que conviene a la siguiente.

El desperdicio suma tres partes, cada una una sola vez: purga en los cambios (a la basura;
la parte aprovechada en relleno o soportes se muestra aparte y no suma), purga inicial y
torre (paredes y nervios con líneas de 1,25 × la boquilla, puentes cada 10 mm en las capas sin
cambios, primera capa maciza, borde y 45 mm³ de cebado por cambio, como `filament_prime_volume`).
En las impresoras sin conducto de purga la purga acaba en la torre, pero se cuenta como purga.

La purga por cambio es la de la tabla de Bambu Studio (`FlushVolCalc.cpp`):

- Si los dos colores están a menos de ΔE00 5 de los que Bambu midió
  (`resources/flush/flush_data_standard.txt`), el valor medido; si no, su fórmula, que combina
  la distancia de tono y saturación con cuánto aclara el nuevo color (de oscuro a claro cuesta
  mucho más), con un mínimo de 60 mm³.
- Encima, el volumen de la boquilla de la impresora (`nozzle_volume`: 92 mm³ en A1, A1 mini y
  A2L, 107 en X1 y P1, 110 en P2S, 145 en H2S; 0 en las demás), con un tope de 900 mm³.
- Con filamentos elegidos en las ranuras, al menos lo que Bambu midió entre materiales (PLA y
  PETG, 650 mm³), 230 mm³ al pasar a un material de soporte y 700 como mínimo al salir de él.

Pendiente: comparar la estimación con lo que informa Bambu Studio al laminar. La CLI de
Bambu Studio 2.x se cierra al laminar desde la línea de comandos en Windows, así que hay que
hacerlo desde la interfaz: exportar el modelo de ejemplo a 75 mm con 4 colores y anotar la
diferencia con «Filamento → Purgado» y «Torre» del resumen de laminado. Con ese modelo la app
estima 430 cambios, 164,4 g de purga, 15,0 g de torre y 179,5 g en total.

## Idiomas

Los textos de la interfaz están en `src/i18n/`: `es.ts` es la referencia y el respaldo, y cada
idioma es un archivo con las mismas claves. En el primer arranque se usa el idioma del sistema
si hay catálogo para él; si no, el inglés. La elección se guarda en el almacenamiento de la
ventana. El backend no redacta mensajes: envía una clave (`error.*`, `progress.*`) con sus
valores y la interfaz la traduce.

Para añadir un idioma:

1. Copia `src/i18n/en.ts` como `xx.ts` y traduce los textos. Respeta los huecos `{nombre}`; las
   entradas `{ one, other }` son plurales.
2. Regístralo en `LANGS` y `CATALOGS` en `src/i18n/index.ts`, con su nombre en ese idioma.
3. Si el ZIP por color debe salir en ese idioma, añade su `ZipText` en `crates/bp-3mf/src/lib.rs`.
4. Comprueba: `npm run build` falla si al catálogo le falta o le sobra una clave, y
   `npm run check:i18n` revisa textos vacíos, huecos y las claves que usan `index.html`, el
   backend y `extract.py`. Las dos corren en CI.

## Descarga

Los instaladores de Windows (`.exe`, `.msi`), Linux (`.AppImage`, `.deb`, `.rpm`) y
macOS (`.dmg` para Intel `x64` o Apple Silicon `aarch64`) se publican en
[Releases](https://github.com/ArnulfoVargas/blend-parser-app/releases). Hace falta tener
**Blender 3.6 o posterior** instalado.

En macOS, abre el `.dmg` de tu arquitectura y arrastra BlendParser a Aplicaciones.
Las builds usan firma **ad hoc**, sin certificado Developer ID ni notarización de Apple;
macOS puede pedir que autorices su apertura en **Ajustes del Sistema → Privacidad y seguridad**.
Esta firma es independiente de la firma del actualizador. No hacen falta secretos de Apple
para generar estas builds. Consulta la [guía de firma de Tauri](https://v2.tauri.app/distribute/sign/macos/)
para configurar Developer ID y notarización si se habilitan más adelante.

Los instaladores de Windows se firman con un certificado de
[SignPath Foundation](https://signpath.org) en cuanto el proyecto queda aprobado; hasta entonces
salen sin firmar, y SmartScreen puede pedir "Más información > Ejecutar de todas formas". Aun
firmados, SmartScreen puede avisar en las primeras descargas de una versión mientras el
certificado gana reputación.

**Code signing policy / Política de firma de código:** [CODE_SIGNING.md](CODE_SIGNING.md).
Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

### Activar la firma (mantenedores)

1. Solicitar el proyecto en [signpath.org/apply](https://signpath.org/apply.html) y activar la
   verificación en dos pasos en GitHub y en SignPath.
2. En SignPath: crear el proyecto con el repositorio de GitHub como origen, pegar
   [`.signpath/artifact-configuration.xml`](.signpath/artifact-configuration.xml) como configuración
   de artefactos y crear una política de firma `release-signing` con aprobación manual.
3. En GitHub (Settings > Secrets and variables > Actions): el secreto `SIGNPATH_API_TOKEN` y las
   variables `SIGNPATH_ORGANIZATION_ID` y `SIGNPATH_PROJECT_SLUG` (y `SIGNPATH_SIGNING_POLICY_SLUG`
   si la política no se llama `release-signing`).

Con `SIGNPATH_PROJECT_SLUG` definida, el flujo de release compila los instaladores, espera la
aprobación en SignPath, vuelve a firmarlos para el actualizador y los publica.

## Requisitos para compilar

- **Blender** 3.6 o posterior. La app lo busca en `C:\Program Files\Blender Foundation`,
  `/Applications/Blender.app`, `/usr/bin` o en `PATH`; también se puede indicar con
  `BLENDER_PATH` o desde la app.
- Rust estable (1.88+), Node 20, y en Windows WebView2 (viene con Windows 11).
- Linux: `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf`.
- macOS: Xcode Command Line Tools (`xcode-select --install`).

## Desarrollo

```sh
npm install
npm run tauri dev                    # desarrollo con recarga
npm run tauri build -- --no-bundle   # solo el ejecutable, en target/release
npm run tauri build                  # instaladores de la plataforma actual
```

CI compila y ejecuta los tests de Rust en runners macOS nativos: `macos-14` para
Apple Silicon y `macos-15-intel` para Intel. Además genera los `.dmg`, verifica la firma
ad hoc y la arquitectura del ejecutable, y guarda los instaladores como artefactos de cada
ejecución. Las builds de PR desactivan los artefactos del actualizador para no necesitar
secretos; no crean releases. Todavía hace falta probar manualmente la interfaz y una
conversión con Blender en un Mac.

Antes de cada commit (lo mismo que comprueba CI):

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm run build
```

Prueba con un modelo real y Blender instalado:

```sh
BP_SAMPLE_BLEND=ruta/al/modelo.blend cargo test --release -p bp-blend -- --ignored --nocapture
```

## Línea de comandos

`blendparser-cli` convierte modelos (con Blender) y proyectos `.bpproj` (sin Blender) a 3MF
sin abrir la ventana, uno o una carpeta entera, con el mismo núcleo y escritor que la app.
Toma las impresoras propias, la última elegida y los ajustes del desperdicio de la carpeta de
configuración de la app, así que con el mismo modelo y ajustes da el mismo 3MF (sin miniatura,
que la dibuja el visor).

```sh
cargo build --release -p bp-cli          # target/release/blendparser-cli
blendparser-cli convert dragon.blend --colors 4 --size 80 -o dragon.3mf
blendparser-cli convert modelos/ --out-dir 3mf/ --printer "Bambu Lab X1 Carbon" --nozzle 0.6 --json
blendparser-cli printers                 # identificadores de impresora
blendparser-cli --help
```

Un archivo que falla no detiene el lote. Códigos de salida: 0 todo convertido, 1 convertido con
avisos, 2 algún archivo falló, 64 uso incorrecto.

## Actualizaciones automáticas

Desde la 0.0.2, BlendParser busca una versión nueva al arrancar (y al pulsar la versión en
la barra superior). Lee `latest.json` del último Release de GitHub, comprueba la firma con la
clave pública de `tauri.conf.json`, instala y se reinicia. En Linux se actualiza el AppImage;
`.deb` y `.rpm` se actualizan a mano. En macOS se distribuye un `.app.tar.gz` firmado para
el actualizador de cada arquitectura; el `.dmg` sirve para la instalación inicial.

La clave privada de firma está fuera del repositorio, en `~/.tauri/blendparser.key` (con su
contraseña en `~/.tauri/blendparser.key.password`), y en los secretos del repositorio
`TAURI_SIGNING_PRIVATE_KEY` y `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. **Guarda una copia de
seguridad**: sin ella, las instalaciones existentes no aceptarán actualizaciones nuevas.

## Publicar una versión

Cada PR fusionada a `main` publica una versión automáticamente cuando pasan todas las
comprobaciones de CI. Por defecto incrementa el parche (`0.0.2` → `0.0.3`); añade a la PR
la etiqueta `release:minor` o `release:major` antes de fusionarla para subir esos componentes.
Si tiene ambas, gana `release:major`. Un push directo a `main` no publica una versión.

La automatización toma la versión más alta entre los tags `alpha-*`, `beta-*`, `v*` y la
versión del código. Actualiza los manifiestos y lockfiles en un commit de release derivado
del commit que pasó CI, y sube solamente tags: **no escribe en `main`** ni necesita un PAT.
La versión en `main` puede quedar por debajo de la publicada; la versión distribuida está
en su tag `alpha-X.Y.Z`. El tag `release-source-<sha>` permite reintentar el mismo commit
sin crear otra versión. Las reservas de tags son atómicas para evitar colisiones.

El workflow reutilizable de Release se invoca directamente desde CI, porque los tags
creados con `GITHUB_TOKEN` no disparan otro workflow. Compila Windows, Linux y macOS
(Intel y Apple Silicon), firma los paquetes para el actualizador y valida que `latest.json`
contenga las cuatro entradas: `windows-x86_64`, `linux-x86_64`, `darwin-x86_64` y
`darwin-aarch64`. Solo entonces publica el borrador. Las subidas se ejecutan en serie
para no sobrescribir entradas del manifiesto. El soporte macOS se aplica a tags que
incluyan estos cambios.
Si falla una build, el release queda como borrador y la versión anterior sigue disponible.
Reintenta con **Re-run all jobs** en CI o con **Actions → Release → Run workflow**, indicando
el tag existente. Un release ya publicado se omite. No borres los tags de seguimiento.

Los secretos `TAURI_SIGNING_PRIVATE_KEY` y `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` deben seguir
configurados en GitHub. El workflow solicita `contents: write`; no requiere permitir que
Actions apruebe PRs ni cambiar las protecciones de `main`.

Para crear una versión manualmente:

```sh
npm run release -- 0.0.3 --push
```

El script sube la versión en `package.json`, `Cargo.toml` y `tauri.conf.json`, hace commit,
crea el tag `alpha-0.0.3` y lo sube. El tag lanza `.github/workflows/release.yml`, que comprueba
que tag y versión coinciden, compila Windows, Linux y macOS, firma los paquetes del actualizador y publica el Release con
`latest.json`. Las versiones usan tres números (`mayor.menor.parche`). Usa `--channel beta` o
`--channel v` para otros prefijos de tag.

El icono se genera desde `src-tauri/icons/source/app-icon.svg` con `npx tauri icon <png de 1024 px>`.

## Arquitectura

```
crates/
  bp-core/    Dominio puro, sin E/S ni UI
    scene       Escena fuente: mallas en mm, UV, texturas, color de vértice
    field       Color en cualquier punto (UV directa o transferencia por punto más cercano)
    palette     Paleta automática: k-means++ ponderado en Lab
    paint       Árbol de pintura 1→4 por triángulo (TriangleSelector de Bambu)
    encode      paint_color, bit a bit como Bambu Studio
    mesh        Reparación, piezas sueltas, simplificación (meshoptimizer), aplanado con corte real
    optimize    Limpieza de islas de color por adyacencia
    estimate    Cambios de filamento por capa, con su sentido
    waste       Desperdicio: purga por par de colores, purga inicial y torre
    split       Piezas sólidas por color: vóxeles, Voronoi de la superficie, tetraedros marchantes,
                pulido compartido entre piezas, espigas con holgura (split/pins.rs) y piel
                exacta del modelo por booleanas (split/skin.rs)
    kit         Orientación de cada pieza, acomodo en placas por color y orden de armado
    render      Renderizador por software para las imágenes de la guía
    split/shells  Cáscaras que siguen la pintura y encajan en el cuerpo principal
    split/assemble  Piezas que se arman a mano: cortes planos en los bordes de color, incrustaciones
                con dirección de entrada, orden de armado y cierre de modelos abiertos
    bvh         Picking del pincel, consulta por esfera, punto más cercano
    fit         Cortes necesarios para caber en la placa y reparto de piezas en placas
    connect     Conectores de un corte: geometría, holgura, validación y colocación automática
    separate    Piezas desconectadas con tolerancia de soldadura y propuestas de corte
    region      Cortar una región de la superficie: carcasa (con holgura) o tapa, con su validación
    refine      Bordes de color dentro de un triángulo convertidos en aristas, sin uniones en T
    project     Casos de uso: paleta, tamaño, operaciones, pincel, deshacer, vista previa
  bp-blend/   Infraestructura: ejecuta Blender headless con extract.py y lee el volcado binario
  bp-3mf/     Escritor del 3MF de Bambu (pintado o por placas), STL binario y ZIP con guía de armado;
              plate: espacio en la placa; project_file: el contenedor .bpproj
  bp-cli/     blendparser-cli: conversión por lotes sin interfaz
src-tauri/    Capa de aplicación: comandos, estado, malla en binario hacia la UI
src/          Interfaz (TypeScript + three.js), diseño Dose
  api.ts        Tipos y llamadas al backend
  i18n/         Catálogos de textos y formatos por idioma
  menubar.ts    Barra de menús
  viewer.ts     Visor, controles orbitales, pincel, regla
  main.ts       Estados, arrastrar y soltar, ajustes, paneles
```

Blender solo extrae (evalúa modificadores y nodos de material); todo el cálculo
ocurre en Rust en paralelo (rayon). Con el modelo de ejemplo (326 756 triángulos,
9 texturas) la paleta, la pintura y la estimación tardan unos 170 ms; la extracción
con Blender unos 2,5 s.

### Por qué cada optimización acelera la impresión

- **Cambios de filamento**: cada capa con un color extra obliga a purgar y recargar.
  Limpiar islas y bajar el detalle de bordes quita colores sueltos de capas enteras.
  La estimación usa la altura de capa del perfil y la purga de cada par de colores; sirve
  para comparar ajustes, no como cifra exacta de Bambu Studio.
- **Simplificar**: menos triángulos laminan más rápido y el 3MF pesa menos; los colores
  se transfieren desde la malla original.
- **Reducir colores**: es la palanca más fuerte. Con el modelo de ejemplo, pasar de 10 colores
  detectados a 5 bajó los cambios estimados de 1 472 a 641.
- **Aplanar base**: corta la base en un plano (la malla sigue cerrada) para dar más
  contacto con la placa y evitar soportes o despegues.

### Separar piezas (#36, primera etapa y propuestas)

- **Piezas desconectadas.** Dos triángulos son de la misma pieza si comparten un vértice después
  de unir los vértices a menos de la tolerancia elegida (0,01 mm por defecto, de 0 a 5 mm).
  Las posiciones idénticas siempre se unen; piezas que sólo se tocan cara con cara sin compartir
  vértices siguen separadas. Cada pieza informa si su superficie es cerrada y coherente; una
  pieza abierta se puede separar, pero se marca para revisarla.
- **Separar** no cambia la geometría de ninguna pieza: sus triángulos, colores y pintura a mano
  pasan tal cual a su objeto nuevo, y todo se deshace con `Ctrl+Z` en un solo paso.
- **Mallas continuas.** Nunca se presentan como ya separadas. Las propuestas se leen de perfiles
  de sección a lo largo de X, Y y Z: un estrechamiento con secciones al menos el doble de anchas a
  ambos lados (sólo en superficies cerradas, donde el área tiene sentido) o un cambio del
  filamento dominante que se mantiene varias secciones. Cada propuesta dice qué señal la origina
  y se abre en Sección para ajustar el plano y confirmar; no hay porcentajes de confianza.
  El reconocimiento semántico (IA) queda para una etapa posterior.

### Cortar con conectores (#34, primera etapa)

- **Tipos.** *Pasador y alojamiento*: los pasadores salen de una mitad (A, bajo el plano, o B) y
  entran en alojamientos de la otra. *Espiga suelta*: alojamientos en las dos mitades y espigas
  impresas aparte, cada una como objeto propio, de pie junto al modelo.
- **Medidas.** Diámetro (redondo, polígono de 32 lados con los vértices sobre el círculo) o lado
  (cuadrado, con giro), profundidad en cada mitad y **holgura**: el alojamiento es la forma del
  conector crecida la holgura en cada lado y también en el fondo. El panel muestra siempre las
  medidas resultantes (p. ej. *Pasador Ø5 × 6 mm → alojamiento Ø5,4 × 6,2 mm*).
- **Colocar.** Clic sobre el plano para añadir, clic sobre uno para quitarlo; *Colocar
  automáticamente* pone uno o dos por sección donde caben con pared. Los conectores siguen al
  plano si se mueve o gira.
- **Validación** (en el backend, antes de ofrecer el corte): fuera de la sección, solapado con
  otro, pared demasiado fina (al borde de la sección o a la superficie alrededor del alojamiento,
  mínimo dos anchos de boquilla y 0,8 mm) o alojamiento que atraviesa el modelo. Después se
  hace el corte completo en una copia y se exige que todas las piezas queden cerradas.
- **Geometría.** Los alojamientos y pasadores se construyen como agujeros en la tapa del corte
  con su pared y su fondo, sin operaciones booleanas generales: las mitades quedan cerradas y
  coinciden al volver a su posición de ensamblaje. Las mitades se llaman `… A` y `… B` y las
  espigas `… espiga N`; cortar con conectores se deshace en un solo paso con `Ctrl+Z`.
- La unión de cola de milano queda para una etapa posterior.

### Dividir para caber en la impresora (#35)

- **Espacio útil por placa.** El rectángulo centrado en la placa que respeta el margen, las zonas
  que la impresora excluye y la reserva de la torre (con su separación), y la altura máxima de la
  impresora. Cada placa recibe sus piezas centradas, igual que un modelo entero.
- **Propuesta.** Por eje, el menor número de cortes iguales para que cada celda quepa de pie
  (X e Y pueden intercambiarse, porque las piezas se giran 90° en la placa). Cada corte se ve
  como un plano del color de su eje y se puede mover, añadir o quitar; *Proponer de nuevo*
  vuelve a la propuesta. **Nunca se reduce la escala**: sólo con *Prefiero reducir la escala*,
  que aplica *Ajustar a la placa*.
- **Comprobación.** Antes de aplicar se corta una copia y se informa de piezas, placas, cortes y
  espigas; las piezas que no caben (por ejemplo, tras mover un corte), las uniones sin sitio
  para una espiga y las piezas de menos de 3 mm se muestran y, si alguna no cabe, no se divide.
- **Orientación.** *Como está el modelo* (siempre cabe en la altura propuesta) o *Sobre un corte*:
  cada pieza se apoya en su mayor cara de corte cuando así sigue cabiendo.
- **Placas.** Las piezas se reparten en filas, con la separación elegida, en el menor número de
  placas. El 3MF lleva una placa de Bambu Studio por grupo, colocada en la rejilla que usa
  Bambu Studio (columnas ≈ √n, una quinta parte de placa entre placas) y una torre por placa.
- **Identificadores estables.** Cada pieza es un objeto llamado por su celda, `nombre X-Y-Z`
  (`dragón 2-1-1`), y las espigas `nombre espiga N`, para la exportación y una futura guía de
  armado (#11). Toda la división se deshace en un paso, con la pintura.
- **Espigas opcionales** (#34): en cada unión, donde caben con pared, alojamientos en las dos
  piezas y espigas sueltas que se reparten como una pieza más.
### Región: cortar, extraer o separar lo seleccionado (#37)

- **Seleccionar no pinta.** La selección es una máscara aparte sobre los triángulos de la vista
  previa; no cambia colores ni pintura y no es un paso de deshacer. El pincel usa el radio del
  pincel de color. **Caras visibles** sólo toma las caras que miran a la cámara y siguen a la que
  toca el puntero; **Atravesar** toma todas las del radio, también las de detrás. `Alt` borra
  mientras se mantiene.
- **Una selección de superficie no define un volumen,** así que el cierre se elige siempre:
  - **Carcasa:** la región se empuja hacia dentro el grosor elegido a lo largo de las normales y
    se cierra con paredes por su borde. El resto recibe la misma cara interior y las mismas paredes
    al revés: un hueco donde la carcasa encaja, sin solaparse con ella.
  - **Tapa:** cada borde se cierra con un abanico hasta su centro, hundido la profundidad elegida
    (negativa: hacia fuera). El resto recibe el mismo abanico al revés.
- **Validación antes de aplicar.** Se rechazan, diciendo por qué, la selección vacía, bordes que
  pasan por aristas con más de dos caras, bordes que se tocan en un vértice, tapas que se doblan o
  atraviesan la superficie, paredes más delgadas que la carcasa, carcasas que se doblan en curvas
  cerradas, piezas sin volumen y eliminar todo el modelo. Un agujero que el modelo ya tenía se
  conserva y se avisa; no se presenta como cerrado.
- **Vista previa:** la selección se resalta sobre la pintura, la superficie de cierre propuesta se
  ve en naranja a través del modelo y, con **Ver separadas**, las piezas se apartan en la dirección
  en que salen. Se indican los volúmenes de las piezas y del resto.
- **Aplicar** es un solo paso de `Ctrl+Z`. Las caras que quedan conservan colores y pintura a mano;
  la cara interior de una carcasa toma la pintura de la cara de la que sale, y paredes y tapas el
  color de la superficie donde la tocan. Varias regiones separadas son varias piezas; extraídas
  quedan en su sitio o sobre la placa junto al modelo, con la cara exterior hacia arriba.

### Separar por color para armar a mano

El reparto por vóxeles da a cada punto interior el color de la superficie más cercana; en un modelo
complejo eso deja uniones que se traban entre sí (piezas sin ningún lado por el que entrar). Este
método (`crates/bp-core/src/split/assemble.rs`) construye cada pieza con su camino de entrada:

- **Cortes planos.** Para cada mancha de color, cada borde casi plano (todos los bordes de la mancha
  en ese plano a la vez) propone un plano. El corte se acepta si, con booleanas exactas, la parte de
  ese lado es mayoritariamente de ese color, su cara de corte coincide con el borde pintado (no corta
  otra cosa) y sale en línea recta a lo largo de la normal sin tocar el resto. Antes de cualquier
  booleana, un filtro barato descarta los planos que cortan la superficie cerca del borde pero fuera
  de él (una mancha sobre un costado). La parte se divide otra vez con su color como cuerpo. Una parte
  se pega a lo que tiene al otro lado de su corte, el cuerpo u otra parte cortada (las piernas
  cortadas primero van bajo el cinturón cortado después), y va después de ella.
- **Incrustaciones.** Una mancha vista entera desde una dirección `d` (todas sus caras miran hacia `d`
  y nada del modelo la tapa: rayos desde el centro, las esquinas y el medio de las aristas de cada
  triángulo) es el modelo dentro de un prisma de paredes rectas a lo largo de `d`, tan hondo como se
  pide y nunca más de lo que deja el modelo (donde es fino, la atraviesa). Su hueco es el mismo prisma
  con el borde desplazado la holgura hacia fuera y el fondo hundido lo mismo. Una mancha que ninguna
  dirección ve entera se divide por la orientación de sus caras, cada vez más fino; lo que queda (un
  pliegue oculto, una franja más estrecha que la pared mínima) conserva el color del cuerpo y el
  resumen lo dice en mm².
- **Orden.** Donde dos prismas se cruzan, el planeado primero conserva el suyo entero y el siguiente
  se recorta para dejarle sitio; el recortado entra antes. Cada pieza se desliza dentro de su prisma,
  en el que no entra nada de lo ya colocado, así que el orden siempre funciona. Los trozos del cuerpo
  que una incrustación pasante deja sueltos (la punta de una oreja) buscan su dirección entre varias
  candidatas, comprobando con booleanas que nada se cruce.
- **Modelos abiertos o con cáscaras solapadas.** Las cáscaras se unen con una booleana. Si la
  superficie no encierra un volumen, se decide qué es interior con la votación por rayos del método
  por vóxeles (que ignora los agujeros), se arma un campo con signo y su superficie se malla con el
  `level_set` de manifold, que siempre da una variedad cerrada; el color pasa del punto más cercano.
- **Comprobación local** (`cargo run --release -p bp-core --example assemble_diag -- DIR MODELO.obj`):
  pinta modelos OBJ (bandas como ropa, manchas al azar o mitades), los divide y comprueba que cada
  pieza esté cerrada, que el volumen cuadre y que cada pieza entre en el orden del kit sin chocar,
  desplazándola por su camino con booleanas exactas. Con Armadillo, Lucy, Happy Buddha, el dragón
  XYZ, el caballo, el conejo de Stanford (abierto), el ogro (abierto), Spot, Nefertiti y Max Planck
  no queda ningún choque por encima del ruido de las booleanas (centésimas de mm³ donde se tocan
  caras; el mayor, 1,5 mm³ a lo largo del borde de una incrustación de 6 cm³ del conejo).

### Separar por color y volúmenes complementarios (#38)

- **Elegir por color.** Con **Por color**, un clic toma las caras del mismo **filamento**, del mismo
  **material original** o de un **color parecido** al de la cara tocada (ΔE CIE76 con tolerancia
  ajustable), en todo el modelo o **sólo unidas**. Ctrl o Mayús añaden y Alt quita. Al cambiar el
  criterio o la tolerancia se repite la última elección sobre la selección de la que partió, y el
  recuento de triángulos y regiones deja ver si la selección se fragmenta.
- **Bordes dentro de un triángulo.** La pintura subdivide los triángulos donde cruza un borde de
  color. **Seguir los bordes de color** convierte esas subdivisiones en triángulos reales: los
  triángulos vecinos se dividen igual y no quedan uniones en T, así que la malla sigue cerrada.
  Después, elegir por filamento sigue el borde tal como está pintado, también donde cruzaba un
  triángulo original, en vez de tomar cada triángulo por su color mayoritario. Las UV, los colores
  y la pintura a mano pasan a los triángulos nuevos. Es un paso de `Ctrl+Z`. Si la malla está
  simplificada, aplanada o reparada de forma que sus triángulos ya no son los del modelo, se avisa y
  no se hace.
- **Piezas separadas o agrupadas.** Cada región desconectada sale como un objeto propio, o con
  **Un solo objeto** todas juntas.
- **Volúmenes complementarios.** Con carcasa, la pieza ya no se superpone al modelo: el resto queda
  con el hueco que ocupaba. La **holgura** hace la pieza más pequeña que su hueco por el borde (se
  retira a lo largo de la superficie) y por debajo (es más fina), sin tocar el hueco. Se rechazan
  una holgura igual o mayor que el grosor, una holgura que dobla las caras del borde y unas piezas
  que sumen más volumen que el modelo, es decir, que se solapan. Se avisa de las piezas más
  estrechas que dos anchos de boquilla, además de lo que ya comprueba Región (paredes finas y
  carcasas que se doblan en curvas cerradas).
- Las piezas son objetos del 3MF como cualquier corte. La exportación por color en ZIP sigue oculta
  y se rehace en #1; cuando vuelva, los bordes ajustados también le sirven, porque usa el color
  mayoritario de cada triángulo.

### Diagnóstico local de viabilidad FDM (alcance inicial de #7)

En **Viabilidad de impresión**, pulsa **Analizar modelo** después de elegir el tamaño final,
la impresora, boquilla y altura de capa. El análisis usa la geometría de trabajo actual,
con su escala por eje, simplificación y base aplanada; no la escena sin transformar.
El informe registra dimensiones, impresora, boquilla, capa y todos los umbrales usados.
No hay una puntuación de éxito: cada comprobación distingue **comprobado**, **estimado**
y **no evaluado**. Cualquier cambio de documento, geometría, tamaño, perfil o umbral
invalida el informe; hay que ejecutarlo de nuevo. El idioma no lo invalida.

- **Comprobado:** bordes abiertos (no un conteo de agujeros), aristas con más de dos caras,
  continuidad del abanico de caras de cada vértice, caras duplicadas y degeneradas,
  orientación entre caras, signo del volumen por componente cerrado y límites de la
  impresora con margen y reserva de torre del panel Placa. La topología se comprueba
  por objeto después de soldar posiciones mediante una cuadrícula de tolerancia en mm;
  posiciones muy próximas a lados distintos de una celda pueden seguir separadas.
- **Estimado:** componentes separados o pequeños, detalle fino por la menor dimensión de
  cada componente, componentes que no tocan la placa ni otra pieza apoyada (por caja
  envolvente), voladizos y área de contacto.
  Las piezas separadas pueden ser intencionales; nunca se eliminan automáticamente por
  un hallazgo. Convención angular: **0° = pared vertical; 90° = cara inferior horizontal**.
  El contacto es el área de caras inferiores dentro de la tolerancia del mínimo Z.
- **Espesor muestreado:** rayos desde centroides hacia dentro de la malla, en mm finales;
  sólo se calcula con superficies cerradas, orientadas y sin los defectos topológicos
  detectados. El umbral efectivo es el mayor entre pared mínima y ancho de extrusión
  por perímetros objetivo. El mapa usa rojo para muestras finas, cian para muestras sobre
  el umbral y gris cuando el rayo no encuentra una pared. No constituye un mapa continuo:
  puede omitir paredes o detalles locales, acertar otra envolvente o ser engañoso ante
  intersecciones. Ausencia de muestras finas no significa aprobación de toda la superficie.

Los valores iniciales son editables y restaurables: ancho de extrusión = 1,1 veces la
boquilla, pared = dos anchos, ángulo = 45°, contacto = 4 mm² y componente = 2 mm de
**diagonal de caja**. Son puntos de partida para calibración FDM, no límites universales
ni umbrales de un proveedor externo. La tolerancia admite 0,00001–0,1 mm, la calidad
16–4096 muestras, el ancho 0,05–3 mm, pared/detalle 0,05–20 mm y 1–20 perímetros.
La tecnología inicial es FDM; el análisis no modela un material ni los ajustes del laminador.

Cada hallazgo ofrece **Localizar** con hasta 32 marcadores sobre el modelo. Las mediciones
usan las unidades indicadas en el título: aristas/caras/componentes, mm, mm² o grados.
En modelos grandes, las comprobaciones topológicas recorren vértices y caras y el BVH
cuesta aproximadamente O(T log T); los rayos se limitan por la calidad elegida. No hay
comparación de todos los pares de triángulos. Una referencia de 24.000 triángulos en los
tests comprueba que las muestras y marcadores siguen acotados; no es un benchmark de
rendimiento ni una garantía de memoria para modelos arbitrarios. El análisis se ejecuta
bajo demanda en un trabajador del backend; cada corrección conserva una copia
completa del proyecto y puede consumir memoria adicional en modelos grandes.

**Corregir** aparece junto a **Localizar** en los hallazgos que el núcleo sabe arreglar.
Cada corrección activa operaciones de malla deterministas y vuelve a analizar:

| Hallazgo | Corrección |
| --- | --- |
| Caras degeneradas o duplicadas, aristas no manifold | Limpieza a fondo: soldar vértices a 0,001 mm, eliminar caras degeneradas y duplicadas y quitar caras sueltas que cuelgan de una sola arista (grupos de hasta una décima parte de la superficie principal) |
| Orientación inconsistente, volumen invertido | Propagar la orientación entre caras vecinas y dar la vuelta a envolventes con volumen negativo |
| Bordes abiertos | Limpieza a fondo y cerrar cada agujero con un abanico plano desde su centro, del color de la cara vecina |
| Piezas pequeñas | Eliminar piezas sueltas bajo el umbral |
| Poco contacto con la placa | Aplanar la base (dos capas, mínimo 0,4 mm) |
| Vértices no manifold | Limpieza a fondo y dar a cada grupo de caras su propia copia del vértice, a 0,02 mm |
| Piezas sin contacto con la placa | Bajar hasta la placa las piezas que no se apoyan en nada |
| Caras en voladizo | Probar unas cincuenta orientaciones (ejes, aristas, esquinas y las caras más grandes) y girar a la de menor área en voladizo entre las que se sostienen solas: el centro de masa debe caer dentro de la huella de apoyo |
| No cabe en la placa | Reducir el tamaño sin deformar hasta que quepa con margen y torre |

Girar y ajustar el tamaño conservan la pintura manual; un giro descarta el estiramiento
por ejes que hubiera, porque los ejes cambian, y **Revertir** lo devuelve. Las piezas
separadas se informan sin aviso: son normales en modelos de varios objetos. Bajar piezas mueve solo la malla final: los
colores se siguen leyendo donde estaban.

Una vez aplicada, la tarjeta queda como **Corregido** con el conteo antes/ahora y el botón
pasa a **Revertir**, que devuelve esas operaciones a sus valores previos. Cada corrección o
reversión es un paso de **Deshacer** que restaura geometría, ajustes, materiales, paleta y
pintura. Si hay pintura manual, se pide confirmación, porque rehacer la malla la retira.
Las tapas de agujeros grandes o curvos son planas: revísalas antes de exportar.

**Pendiente / no evaluado:** autointersecciones robustas (incluidas caras coplanares),
puentes, inicios locales de capas sin apoyo, distancias entre piezas y fragilidad mecánica.
No se ofrecen engrosado local ni remallado; la orientación automática solo prueba un
conjunto fijo de direcciones.
El cierre de agujeros no reconstruye superficies curvas. El diagnóstico tampoco mide la desviación
respecto a la geometría anterior a simplificar: vuelve a revisar la geometría resultante,
pero no certifica que todos los detalles originales sobrevivan.

Pruebas de referencia cubren caja cerrada, agujero, cara invertida, volumen invertido,
caras degeneradas/duplicadas, aristas no manifold, vértice que une dos envolventes,
pared fina, componente pequeño/aislado, geometría elevada sin contacto y dos cajas
intersectadas. Este último caso comprueba expresamente que **autointersecciones** aparece
como **no evaluado**, nunca como aprobado. También se verifica la coherencia al cambiar
escala/boquilla/umbrales y la restauración del color al deshacer una corrección.

La comparación antes/después en Bambu Studio u otro laminador **no está automatizada ni
verificada en esta entrega**: exporta ambos 3MF, selecciona el mismo proceso/material y
compara continuidad de capas, detalles, soportes y adhesión en la vista laminada antes de
imprimir. La ausencia de hallazgos no garantiza que la pieza se imprima sin defectos.

El volumen y espesor de modelos con envolventes de signos mixtos quedan **no evaluados**:
una envolvente interior invertida puede ser una cavidad correcta y este alcance no
implementa una prueba robusta de anidamiento. Una envolvente aislada invertida sigue
siendo un error. Deshacer una corrección conserva la altura de capa activa; cambiar la
boquilla reconstruye la pintura e invalida ese historial, como los otros cambios de malla.
