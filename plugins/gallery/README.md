# Gallery

The owner's Library view at `/gallery`. It brings files together without creating another file store: the library owns finished files and their versions, workspace owns working files, Spaces owns interactive pages, and render owns image jobs.

## Use

Enabled by default; set `plugins.gallery: false` to remove its routes. Open Library in the shared client. Sections include all files, Spaces, Documents, Images, Videos, Podcasts and System files. Switch between Recent (up to 12 items) and All, search the current section, and choose grid or list. Browse folders, preview supported files, download, select multiple items, ask Zorro about a selection, or move files to trash. Trash and versions belong to the originating plugin.

## Optional integrations

- [Library](../library/README.md) supplies finished files, search, downloads and versions.
- [Workspace](../workspace/README.md) supplies working files and folder browsing; the listing is bounded.
- [Spaces](../spaces/README.md) supplies interactive pages.
- [Render](../render/README.md) supplies image creation and editing when a configured image service is ready. Without it, the composer explains setup or prepares an unsent chat draft.
- [Clips](../clips/README.md) supplies local MP4 clip jobs; New video prepares a chat draft, not generated video.
- [Podcasts](../podcasts/README.md) and [Speech](../speech/README.md) supply recordings. With speech ready, the owner's own script can be previewed and recorded privately. A topic-based podcast prepares a chat request rather than publishing anything.

Controls reflect the availability of the other plugins. The gallery has no model tools, data of its own, or background jobs. It uses same-origin routes and loads external scripts/styles from the same server under a restrictive Content Security Policy; media previews use blob URLs.

## Implementation and checks

`index.ts` serves the page and its four assets; `page.ts` defines the markup and policy; `app.js` handles the UI, `model.js` projects source records into gallery items, and `renders.js` handles image jobs. See [coverage](../../docs/coverage.md) for live limitations.

From the repository root run `node --test tests/gallery.test.ts tests/gallery-render.test.ts tests/gallery-podcast.test.ts tests/clip-gallery.test.ts`.
