# Full Spectrum experimental

Abre un modelo con color y selecciona **Full Spectrum** en el panel derecho. En **Mis filamentos**, marca de dos a cuatro colores distintos de una misma familia de material. Si tienes más, BlendParser elige entre ellos. Ajusta el número de bobinas y pulsa **Sugerir combinación**.

Cada muestra virtual indica el porcentaje de sus dos bobinas. **Comparar combinaciones** muestra el mismo modelo con las mismas bobinas a ambos lados. El lado derecho añade las mezclas. El visor principal conserva la pintura del proyecto. El error medio ΔE76 se calcula sobre 4096 puntos de la superficie original, antes del laminado.

**Exportar Full Spectrum** genera una copia de todas las piezas con la paleta automática. Omite la pintura manual y las fusiones de colores en la copia. El documento abierto permanece intacto. Para conservar la pintura manual al exportar, vuelve a **Estándar**.

## Alcance

- La elección de bobinas es progresiva. Al añadir cada bobina considera sus mezclas al 50 %. Después prueba proporciones de 25, 50 y 75 % y retiene hasta 12 recetas que reduzcan el error. No garantiza el óptimo global.
- Se admiten PLA, PETG, ABS y ASA por separado. Comprueba que las bobinas elegidas sean compatibles entre sí. La estimación promedia luz lineal y carece de calibración de transmisión, espesor u orientación.
- El 3MF incluye las bobinas físicas en la configuración habitual y las recetas en `Metadata/mixed_filaments.json`, versión 1, según el [lector de Snapmaker Orca](https://github.com/Snapmaker/OrcaSlicer/blob/HEAD/src/libslic3r/MixedFilament/Serialization.cpp). Las ranuras virtuales siguen a las físicas en orden de receta. No se genera el formato heredado.
- Validación pendiente en Snapmaker Orca. Abre el archivo como proyecto, revisa que reconozca las recetas y la pintura, elige el perfil de impresora y material correcto y comprueba la altura de capa y las purgas. Lamina y verifica las capas en la vista previa. Si faltan las mezclas, descarta ese laminado.
