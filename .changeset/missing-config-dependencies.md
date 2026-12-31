---
"postcss-loader": patch
---

Register config paths that are checked while searching for a PostCSS config as missing dependencies, so adding or removing a closer config invalidates persistent caches such as webpack's filesystem cache.
