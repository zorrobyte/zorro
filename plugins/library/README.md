# Files

Zorro makes PDF, Word, Excel, PowerPoint and image files, and keeps them in one library with text, Markdown, web pages and anything the owner uploads. The page is at `/library/ui`, and `/files` serves the same page.

## Making files

Every file is made from text, which stays with it, so the owner or Zorro can edit the source and get a new version.

| Kind | Written as | Result |
| --- | --- | --- |
| `pdf`, `docx` | Markdown: headings, lists, tables, quotes, code, links | A document that opens with its title |
| `xlsx` | Markdown tables | One sheet per table, named by the heading above it. Numbers, percentages, currency and `YYYY-MM-DD` dates are real values, and `=SUM(B2:B9)` is a formula |
| `pptx` | Markdown | A title slide, then a slide for each `#` or `##` heading. Long content continues on further slides |
| `image` | One `<svg>` element with a `viewBox` | A PNG at least 1600 pixels on its longer side |

A line of its own such as `![Caption](library:0123456789ab)` places an image from the library in a document, deck or Markdown preview.

Slides show text without inline bold, italics or links. Formulas have no stored result until a spreadsheet program opens the file, so the preview shows the formula. Formulas that could fetch or start something, such as `WEBSERVICE` or `HYPERLINK`, are kept as text.

## Uploads and previews

An upload can be up to 50 MB and is recognised by its content, not its name. Uploaded files keep their exact bytes. Text up to 1 MiB, Markdown and HTML can be edited on the page. Other files change by uploading a new version.

- PDFs show as pictures of their pages, which also works on phones.
- Office previews show the content (text, tables and pictures), not the exact layout. Spreadsheets show the first 500 rows and 50 columns.
- Previews run no scripts and load nothing from the network.

Search covers titles and contents, including the text in uploaded PDF and Office files. Scanned pages have no text to find.

## History and trash

An artifact keeps up to 30 versions, within 4 MiB of text and 200 MB of files. Restoring an old version adds it as the latest. Deleted artifacts can be restored for 30 days with all their versions. After that, or when the owner chooses Delete forever, they are gone. Zorro can move files to the trash and restore them, but has no tool to delete them for good.

Records are in Zorro's database, and files are in the `library` folder of Zorro's home. Back up both together.

## For other plugins

`zorro.services.artifacts` reads an image and keeps a new one, for trusted plugins such as `render`; no route or tool reaches it. The contract is in `plugins/render/artifacts.ts`. Only whole PNG images of up to 50 MB and 60 megapixels are kept. Saving again with the same request id returns the image made the first time and changes nothing, also when it is in the trash. Once it is deleted forever, its request id is forgotten too.

`zorro.services.clips` reads uploaded narration (`wav`, `mp3` or `m4a`) and keeps finished MP4 videos of up to 50 MB, with the same rules for repeated requests. The contract is in `plugins/clips/service.ts`, and `readMp4` in `plugins/clips/mp4.ts` decides which videos are accepted: whole files with H.264 pictures and the index in front. Videos are ordinary files here: the gallery plays them under Videos, and the library page offers them as a download.

## Tools

`library_save`, `library_create`, `library_read`, `library_list`, `library_search`, `library_delete` and `library_restore`.

## Settings

```yaml
plugins:
  library:
    paper: a4 # or letter, the default
    pdfFont: /path/to/font.ttf
```

PDFs use DejaVu Sans, which covers Latin, Greek and Cyrillic, but not Chinese, Japanese, Korean or most emoji. Zorro says so when a PDF has characters the font lacks. `pdfFont` replaces it with another TrueType or OpenType font, used for all PDF text.

## Packages

`docx`, `exceljs`, `pdfkit`, `dejavu-fonts-ttf` and `pptxgenjs` write files. `mammoth` (1.11 or later), `pdfjs-dist` and `exceljs` read them, and `@napi-rs/canvas` draws images and PDF pages. Type checking needs `@types/pdfkit`. They load on first use, so text, Markdown and HTML work without them.
