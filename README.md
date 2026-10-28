<p align="center"><img src="readme-assets/icon-128.png" width="96" alt="Sakura Translator icon"></p>

# Sakura Translator

A Firefox extension, Android first, that translates manga, manhwa and manhua images in place. Japanese, Korean, Chinese (simplified and traditional) and Spanish go to English. Text detection, OCR, erasing the original lettering and typesetting the English all run on your device. Only the recognised text goes to the translation provider you choose; the page images never leave the device.

![Original on the left, Sakura Translator's output on the right](readme-assets/hero.webp)

<sub>Sample page, copyright its publisher, shown for demonstration only. The English is the extension's machine translation.</sub>

## Features

- **Lettering in place.** The original text is erased and the English is set in the bubble with a comic font (Bubblegum Sans, Boogaloo, Patrick Hand or Comic Neue Bold, or a font you import: a .ttf, .otf, .woff or .woff2 file, or the .zip it came in, kept on the device), sized to the space the original lettering left.
- **Long strips and paged readers.** Tall manhwa strips are cut at gutters and translated in pieces; paged viewers, including right-to-left ones, are followed as you turn pages.
- **Translate ahead.** Upcoming pages are translated before you reach them (a slider, 0 to 10 pages, 3 by default).
- **Glossary per series.** Names are remembered across pages and chapters. An optional book button on translated pages lets you fix a name or wrong English.
- **Long-press to retranslate.** Hold the TL button to translate the page again with a different wording.
- **Your own provider.** ChatGPT (sign in with a Plus plan or higher; a free account can't be used), Claude (API key), OpenRouter (including a rate-limited free option), ClinePass, RunInfra and Google Gemini. With "Fall back to other providers" on, a failed request moves to the next provider in an order you can edit.
- **Optional downloads, off by default:** *Better Japanese OCR* (manga-ocr, 117 MB, with a Best mode) and *Better erase over art* (LaMa, up to about 155 MB). Switching one off deletes its files.

![Settings page, light and dark](readme-assets/settings.webp)

## Install

Release builds are signed by Mozilla but not listed on addons.mozilla.org, so you install the `.xpi` from this repository's [Releases](https://github.com/verusferro/translator/releases) (`sakura-translator-<version>.xpi`). Firefox 142 or newer is required.

- **Firefox for Android:** release Firefox only accepts add-ons from addons.mozilla.org. Use Firefox Nightly (or Beta) and install the downloaded `.xpi` with *Install extension from file* in its debug menu (Settings, About, tap the logo five times).
- **Desktop Firefox:** open `about:addons`, click the gear, choose *Install Add-on From File…* and pick the `.xpi`.

The package is about 56 MB because the detector and OCR models are inside it.

## Setup

1. Open the extension's settings (the toolbar icon on desktop, the add-on's entry in the menu on Android).
2. Pick a provider. For ChatGPT (needs Plus or higher) press *Continue with ChatGPT*; for the others paste an API key and press *Test*.
3. Open a chapter and switch on *This site*. The extension only runs on sites you enable.
4. A **TL** button appears on the page:
   - tap it to pause or resume translation on that tab;
   - hold it for half a second to translate the page you are looking at again;
   - `TL ✓ 12(3)` means idle, 12 pages translated since the address last changed, and 3 of the pages ahead already done; `TL …` means working; `TL ⚠` means an error (tap to read it); `TL off` means paused.

![Glossary panel](readme-assets/glossary.webp)

## Privacy

- **Stays on the device:** page images, detection, OCR, erasing and lettering. Translated pages and glossaries are cached in the extension's local storage; the settings page can clear them.
- **Sent to your chosen provider:** the OCR'd text of the part being translated, up to 40 earlier source lines for context, and the series glossary. Never image pixels. Each key is sent only to its own provider.
- **Free OpenRouter models** may keep or train on what they receive; the settings page says so.
- **Keys:** stored in the extension's local storage and read only by its background page. ChatGPT tokens live in the extension's IndexedDB, never in plain storage.
- **Permissions:** the manifest declares required collection of authentication info and website content, because page text and provider credentials are handled as above. Images are fetched only from public web addresses.
- **Optional models** are downloaded once from Hugging Face and checked against a pinned SHA-256.

## Build from source

Needs [Bun](https://bun.sh).

```
bun install
bun build.ts                      # dist/ and manhwa-translator.xpi
PERSONAL_BUILD=1 bun build.ts     # also bundles your own copies of the commercial fonts, if present in fonts/
bun test ./test/*.test.ts         # always pass explicit file paths
bunx tsc --noEmit -p .
```

`bun build.ts` downloads the detector model on first run. The inpainting model needs a one-time conversion first: download `aot.onnx` from `huggingface.co/ogkalu/aot-inpainting` and run `python3 tools/aot-fp16.py aot.onnx models/inpaint/aot_f16w.onnx` (needs `onnx` and `numpy`). The build checks its hash. `models/` is gitignored. A personal build must never be shared: it contains fonts you may not redistribute.

## Known limitations

- Paged viewers: only pages already drawn in the document are translated, so a viewer that draws the next page after a turn shows the original briefly. Pages set as CSS background images are not supported. Page-sized banners inside a viewer can be translated too.
- Titles and signs drawn over art, tilted or framed text, furigana, tiny glyphs and sound effects are the weak spots of reading; sound effects are left as drawn on purpose. Very short bold gasps the OCR cannot read are guessed as an interjection.
- Erasing over busy art can fail; the unit is then left in the original with an error. *Better erase* helps but is slower and uses more memory.
- A bubble split across two separate images is translated per half (not planned).
- Translations come from a fast model: expect wording slips and the occasional mistranslated name until the glossary has it.
- Verified mostly on desktop. Android paged-viewer page turns, long-press retranslate, a finished ChatGPT sign-in, live Claude calls and the memory use of the optional models on a phone are untested.

## Credits and licences

- **Detection:** [ogkalu/comic-text-and-bubble-detector](https://huggingface.co/ogkalu/comic-text-and-bubble-detector), int8 ONNX (Apache-2.0).
- **OCR:** PP-OCRv5 mobile models in [RapidOCR](https://github.com/RapidAI/RapidOCR)'s ONNX exports (Apache-2.0).
- **Better Japanese OCR (optional):** [manga-ocr](https://huggingface.co/kha-white/manga-ocr-base) by kha-white (Apache-2.0), in kimchireader's [8-bit ONNX conversion](https://huggingface.co/kimchireader/manga-ocr-onnx-q8).
- **Erasing:** the AOT inpainting model uses models provided by [zyddnys](https://github.com/zyddnys/manga-image-translator) under the author's modified-MIT grant; ONNX conversion by ogkalu. See `licenses/AOT-MODIFIED-MIT.txt`.
- **Better erase (optional):** LaMa-manga int8 (Apache-2.0, from big-lama and the MIT-licensed AnimeMangaInpainting fine-tune) and the comic-text-detector segmentation head. The latter is tagged Apache-2.0 on Hugging Face but its upstream repository is GPL-3.0; that is unresolved, so do not redistribute this build or its download. See `licenses/LAMA-CTD-NOTICE.txt`.
- **Fonts:** Bubblegum Sans, Boogaloo, Patrick Hand and Comic Neue under the SIL Open Font License (`licenses/`, `fonts/ComicNeue-OFL.txt`). Wild Words (Comicraft) and Anime Ace (Blambot) are commercial and are used only in personal builds from your own copy.
- **Icon:** the sakura was generated with GPT Image 2.
- The project's own code has no licence file yet.
