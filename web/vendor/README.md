# Vendored libraries

Copied as they are from npm, so the app needs no build step for its web side.

| Folder | Package | Version | Licence |
| --- | --- | --- | --- |
| `pdfjs/` | `pdfjs-dist` (legacy build, with its cmaps, standard fonts, ICC profiles and WebAssembly decoders) | 6.5.438 | Apache-2.0, see `pdfjs/LICENSE` and `pdfjs/wasm/LICENSE_*` |
| `pdf-lib/` | `@cantoo/pdf-lib`, a pdf-lib fork that can also open PDFs locked with an owner password | 2.11.1 | MIT, see `pdf-lib/LICENSE.md` |
| `fontkit/` | `@pdf-lib/fontkit` | 1.1.1 | MIT |

`../fonts/Excalifont-*.ttf` are the three Excalifont subsets from `../fonts.css`,
turned from WOFF2 into TrueType (fontTools) so pdf-lib can embed them in a PDF.
