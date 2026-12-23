# Repository Guidelines

## Project Structure & Module Organization

This Vue 3 and Vite project groups GIS and graphics demos by rendering engine. The app starts in `src/main.ts`. Most demos live at `src/views/<engine>/component/<category>/<demo>/index.vue`. Follow the neighboring layout for engines that use standalone Vue files.

Keep reusable UI in `src/components/`, helpers in `src/utils/`, and imported images and datasets in `src/assets/`. Use `public/` for files served directly, including `public/models/`.

## Build, Test, and Development Commands

Use Node.js 20 and Yarn to match the GitHub Pages workflow.

- `yarn install --frozen-lockfile` installs dependencies from `yarn.lock`.
- `yarn dev` starts Vite on port 60219.
- `yarn build:staging` builds for GitHub Pages and runs `scripts/fix-cesium-copy.mjs` to correct Cesium asset paths.
- `yarn build:prod` builds with production settings.
- `yarn preview` serves the latest build from `dist/`.
- `yarn vue-tsc --noEmit` checks Vue and TypeScript files. Compare diagnostics with the original branch to identify new errors.

## Coding Style & Naming Conventions

Use two-space indentation in Vue templates, camelCase for variables and functions, and `@/` for imports from `src/`. Match surrounding formatting. ESLint is installed, but the repository has no lint configuration or formatting script.

Register demos in `src/router/index.ts`. Give each route a globally unique `name` for navigation and a Chinese `meta.title` for the menu. Reuse the engine's Pinia store in `src/store/modules/`. On unmount, remove only the demo's layers, listeners, and animation callbacks. Leave the shared viewer running.

## Testing Guidelines

There is no automated test suite, test naming convention, or coverage threshold. Run `yarn dev`, open the affected demo from the menu, and exercise its controls. Switch demos and return to check for duplicate layers or listeners. For asset changes, preview the staging build and check the browser's Network panel for missing files.

## Commit & Pull Request Guidelines

Recent commits use `feat:`, `fix:`, `refactor:`, `docs:`, or `chore:` with short English or Chinese summaries. For example, `fix: restore Cesium worker paths on GitHub Pages`.

In pull requests, describe the change, identify the affected route, link related issues, and list verification steps. Include screenshots or a short recording for visual changes.
