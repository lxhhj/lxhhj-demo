# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`lxhhj-demo` is a Vue 3 + Vite demo playground for 3D/2D GIS and graphics experiments. It is not a product app: it is a collection of independent showcase pages grouped by rendering engine (Cesium, Mars3D, Three.js, ArcGIS, Leaflet, raw WebGL, WebGPU, UI-only). Most pages are self-contained demonstrations and share no business logic.

## Common Commands

The repo uses Yarn (`yarn.lock`), though the npm equivalents work.

- `yarn dev` — Vite dev server on port **60219**, auto-opens the browser
- `yarn build:prod` — production build (`--mode production`)
- `yarn build:staging` — staging build (`--mode staging`)
- `yarn preview` — serve the built output locally
- `npx vue-tsc --noEmit` — type-check (not wired to a script; `tsconfig.json` is non-strict, so expect pre-existing errors)

There are **no test scripts and no lint setup**. `eslint` is listed as a devDependency but there is no config file or script. Node 18+ is required (per README).

## Build & Vite Configuration

Config lives in `vite.config.ts`:

- `base: '/'`; output goes to `dist/`.
- Production builds run `rollup-plugin-terser` with `drop_console: true`, so debug logs disappear.
- A custom `transform-arcgis-core` plugin rewrites every `@arcgis/core/*` import to `${VITE_ARCGIS_API}/arcgis-core/<module>.js` and marks it external. ArcGIS JS is therefore loaded from a remote URL at runtime, not bundled; only its TypeScript types come from npm.
- `vite-plugin-cesium` copies Cesium assets; `vite-plugin-mars3d` is installed/imported but **commented out** of the plugin list. Mars3D is used only by the legacy `src/views/cesium` module via a direct `import * as mars3d from "mars3d"`, and its CSS is imported globally in `main.ts`.
- Workers are emitted as ES modules (`worker: { format: 'es' }`). Both patterns are used: `import W from './x?worker'` and `new Worker(new URL('./x.ts', import.meta.url), { type: 'module' })`.
- `optimizeDeps.include` pre-bundles `simplex-noise` and `@tweenjs/tween.js`.
- `vite-plugin-glsl` is configured for GLSL imports (no shader files exist yet).
- Aliases (also in `tsconfig.json`): `@/` → `src/`, `web/` → `public/hsfx/web/`, `shared/` → `public/hsfx/shared/`.

### Dev proxies

| Prefix | Target |
| --- | --- |
| `/dev-api` | `http://192.168.40.54:8081/slf` |
| `/gisdata-api` | `http://127.0.0.1:6060/gisdata` |
| `/geoserver-api` | `http://192.168.30.50:8089/geoserver` |
| `/modelview-api` | `http://127.0.0.1:6060/modelView` |
| `/modelData-api` | `http://127.0.0.1:6060/modelData` |
| `/arcgis-api` | `http://127.0.0.1:6060/arcgis` |

### Environment variables

All three env files define the same keys: `VITE_APP_TDT_KEY` (Tianditu), `VITE_APP_GISDATA`, `VITE_APP_GEOSERVE_URL`, `VITE_APP_MODELVIEW`, `VITE_APP_MODELDATA`, `VITE_ARCGIS_API` (ArcGIS external base), `VITE_APP_ACCESS_KEY` (Cesium Ion token, set at runtime in the map components). Treat the checked-in values as configuration, not source material for docs.

## Architecture

### Route → layout → demo nesting

Routes are static in `src/router/index.ts` and use hash history. The nesting is deeper than it first appears:

```
top-level route           → src/layout/index.vue        (navbar + appMain.vue router-view)
  engine group (e.g. blob) → src/views/<engine>/index.vue  (menu tree + engine canvas component)
    demo route             → src/views/<engine>/component/<category>/<demo>/index.vue
```

Key subtlety: for most engines the engine-level `index.vue` does **not** contain the demo `<router-view>`. It renders a shell plus the canvas component, and the router-view lives inside that canvas component:

- Cesium (new): `views/cesiumLast/cesiumMap/index.vue`
- Cesium (legacy/Mars3D): `views/cesium/cesiumMap/index.vue`
- ArcGIS: `views/arcgis/arcgisMap/index.vue`
- Three.js: `views/three/threeBox/index.vue`
- WebGL: `views/webgl/canvasBox/index.vue`

Those wrappers only mount demo children after the shared context is ready, gated by a store flag: `isActiveMap`, `isActiveRenderer`, or `isActiveGl`.

The left-hand menu is generated dynamically from `route.matched[0].children` (label = `meta.title`, hidden with `meta.noShow`) and navigates with `router.push({ name })`. Consequences when adding routes:

- `name` must be globally unique and is the navigation key, not the path.
- every route that should appear in the menu needs `meta.title`.
- All `keep-alive` usages are `include="[]"`, so nothing is cached; demo components fully unmount and remount on navigation. Put teardown in `onUnmounted`/`onBeforeUnmount`.

The router also contains pre-existing inconsistencies (two `main` records under `/webgl`; the ArcGIS `analysis` group redirects to `/arcgis/main/rangeSearch` instead of an analysis path). Do not copy these patterns when adding routes.

### Shared engine instances (Pinia stores)

Each engine creates its renderer/map once and stores it (wrapped in `markRaw`) so child demos can reuse it:

| Store | File | Getter |
| --- | --- | --- |
| Cesium new (`cesiumLast`) | `src/store/modules/cesiumLastMap.ts` | `usemapStore().getCesiumViewer()` |
| Cesium legacy | `src/store/modules/cesiumMap.ts` | `usemapStore().getCesiumViewer()` |
| Three.js | `src/store/modules/threeBox.ts` | `usethreeBoxStore()` (`renderer`, `camera`, CSS2D/3D renderers) |
| ArcGIS | `src/store/modules/arcgisMap.ts` | `usearcgisMapStore()` |
| Raw WebGL | `src/store/modules/webglGl.ts` | `usewebglGlStore()` |

Both Cesium stores export a store named `usemapStore`; import from the correct module path depending on whether the demo lives under `views/cesium` (Mars3D-based, older) or `views/cesiumLast` (raw Cesium). The stores also hold shared UI state such as `curSelectTool`, dual-screen mode, and playback state (`prolusion.ts`).

Pattern used by every child demo:

```typescript
import { usemapStore } from "@/store/modules/cesiumLastMap";
const viewer = usemapStore().getCesiumViewer();
```

Never create a second `Viewer`/`WebGLRenderer` inside a child demo.

### The `hsfx` static app

`public/hsfx/web` and `public/hsfx/shared` are a separate, prebuilt application's source tree exposed through the `web/` and `shared/` aliases. `views/arcgis/component/main/hsfx` imports directly from them (`web/arcgis/...`, `web/components/...`, `web/assets/...`). These files are outside `src` and are not covered by the normal `@/` conventions.

### Demo organization

Demos live at `src/views/<engine>/component/<category>/<demo-name>/index.vue` (Leaflet/WebGL/Ui demos are often flat `.vue` files instead). Categories are informal groupings such as `blob` (primitives/custom rendering), `effect` (panels, legends, geojson), `water` (hydrodynamic/particle/heightmap), `monomer` (building visualization), `analysis`, `past` (archived), `main`, `course`, `demo`, `stagDemo`.

## Adding a New Demo

1. Create `src/views/<engine>/component/<category>/<demo-name>/index.vue`.
2. Read the engine instance from its Pinia store; do not instantiate an engine.
3. Register the route in `src/router/index.ts` under the engine group's `children` (three levels deep for engine demos) with a unique `name` and a Chinese `meta.title`.
4. If the demo loads external data, use the existing `VITE_APP_*` endpoints/proxies rather than hardcoding hosts.

```typescript
{
  path: 'myDemo',
  component: () => import('@/views/cesiumLast/component/myCategory/myDemo/index.vue'),
  name: 'cesium@-MyCategory-MyDemo', // unique; menu navigates by this
  meta: { title: '我的演示', icon: '', affix: true },
}
```

## Other Conventions

- `main.ts` globally registers Element Plus (zh-CN locale) and all `@element-plus/icons-vue` components, imports global SCSS, Mars3D CSS, and the `@/utils/projection` side effect that installs proj4 definitions.
- Utility helpers live in `src/utils/` (`dictionary.ts` for common formatters/throttle, `mittBus.ts` for cross-component events); only one API module exists (`src/api/map.ts`).
- TypeScript is used loosely: many implicit `any` parameters, no strict mode. Match the surrounding style rather than tightening types in unrelated code.
