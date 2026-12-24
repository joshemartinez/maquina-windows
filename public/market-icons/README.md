# SVG de activos en Maquina

Los archivos se incluyen localmente: mostrar una cotización no envía datos de la conversación a un servicio de logos. `manifest.json` identifica cada SVG y su SHA-256; su copia en `src/data/marketIcons.json` permite resolverlos sin peticiones de descubrimiento.

- Criptomonedas: [Cryptocurrency Icons](https://github.com/spothq/cryptocurrency-icons), revisión `1a63530be6e374711a8554f31b17e4cb92c25fa5`, carpeta `svg/color/`. Licencia CC0, incluida en `LICENSE-crypto.txt`.
- Empresas: [Simple Icons 11.15.0](https://github.com/simple-icons/simple-icons/tree/11.15.0/icons). Licencia CC0, incluida en `LICENSE-stocks.txt`. Se conserva el trazado original; la interfaz invierte el color monocromo en tema oscuro.
- S&P 500: [archivo SVG y ficha de origen](https://commons.wikimedia.org/wiki/File:Standard_and_Poor%27s_500_logo.svg), identificado como logotipo de texto de dominio público. La ficha remite a [la página del índice](https://www.spglobal.com/spdji/en/indices/equity/sp-500/#overview). Los derechos sobre las marcas pertenecen a sus titulares.

Las correspondencias distinguen el tipo de activo: un ticker bursátil no hereda el icono de una criptomoneda con el mismo nombre. No se asigna la marca de una filial a su matriz por semejanza. Cuando no hay un SVG verificado, se muestra un símbolo de la clase de instrumento; no se inventa un logotipo. Oro y petróleo utilizan símbolos de materias primas, no marcas empresariales.
