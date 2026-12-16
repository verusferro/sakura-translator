<p align="center"><img src="readme-assets/icon-128.png" width="96" alt="Sakura Translator icon"></p>

# Sakura Translator

A Firefox extension for Android and desktop that translates manga, manhwa and manhua into English right on the page. It finds the text, reads it, erases it and letters the English into the same balloon. All of that runs on your device. Only the recognised text goes to the AI provider you pick, so you pay that provider directly, or nothing if you run a model yourself.

Reads Japanese, Korean, Chinese (simplified and traditional) and Spanish.

![Original on the left, Sakura Translator's output on the right](readme-assets/hero.webp)

<sub>[Pepper&Carrot episode 3, "The Secret Ingredients"](https://www.peppercarrot.com/ja/webcomic-sources/ep03_The-secret-ingredients.html), Japanese edition. Art and story: David Revoy. Japanese translation: guruguru. Contributors: Hồ Nhựt Châu, Lynx3d. [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The English on the right is the extension's machine translation, not part of the original.</sub>

## Features

- **Lettered in place.** The original text is erased and the English is set inside the balloon, sized to the space the original lettering used. Erasing over art uses an inpainting model, so captions on busy backgrounds come out clean.
- **Hold to retranslate.** Don't like a line? Hold the **TL** button for half a second and the page in view is translated again with new wording. This is not in the settings, so it's easy to miss.
- **Show the original.** The **Original** button next to TL switches between the English and the untouched page.
- **Long strips and paged readers.** Tall webtoon strips are translated top first, so the first English shows in a few seconds. Paged readers work too, including right-to-left ones.
- **Translates ahead.** The next pages (3 by default, up to 10) are ready before you reach them.
- **Series memory.** Each series keeps its character names and recent lines, so names stay consistent across pages and chapters. An optional glossary button lets you fix a name or a wrong word.
- **Cached for good.** A translated page is stored on your device. Extension updates and model changes don't translate it again, so they cost nothing.
- **Bring your own provider.** OpenCode Go, ClinePass, Claude, OpenRouter (including a free option), Google Gemini, or any **OpenAI-compatible server**: another hosted service, or a model running locally in Ollama, LM Studio, llama.cpp or vLLM. Turn on fallback and a failed request moves to the next provider in your order.
- **Your own fonts.** Four free comic fonts are built in. Import any other font (.ttf, .otf, .woff, .woff2 or a .zip) and it stays on the device through updates.

![Settings page, light and dark](readme-assets/settings.webp)

## Install

Download `sakura-translator-<version>.xpi` from [Releases](https://github.com/verusferro/sakura-translator/releases). The builds are signed by Mozilla. Firefox 142 or newer is required.

- **Desktop:** open `about:addons`, click the gear, choose *Install Add-on From File…* and pick the file.
- **Android:** open Settings, *About Firefox*, and tap the Firefox logo five times to turn on the debug menu. Then go back to Settings and choose *Install extension from file*.

## Setup

1. Open the extension's settings: the toolbar icon on desktop, or the add-on's entry in the menu on Android.
2. Pick a provider and paste its API key. For **Custom**, enter the server address (for example `http://localhost:11434/v1`) and a model name; the key is optional. Press **Test**.
3. Open a chapter, open the settings again and switch on *Translate* for that site at the top. The extension only runs on sites you switch on.
4. Read. The **TL** button on the page shows what's happening:
   - `TL ✓ 12(3)`: idle; 12 pages translated, 3 of the pages ahead are ready
   - `TL …`: working; `TL ⚠`: an error (tap to read it); `TL off`: paused
   - tap to pause or resume, hold to translate the page again

**Local models:** Ollama only accepts requests from a browser extension when it is started with `OLLAMA_ORIGINS=moz-extension://*`. In LM Studio, switch on CORS in the server settings.

![Glossary panel](readme-assets/glossary.webp)

## Privacy

- **Stays on your device:** the page images, text detection, OCR, erasing and lettering. Translated pages, glossaries and your fonts are kept in the extension's storage. The settings page can clear them.
- **Sent to your provider:** the recognised text of the page, up to 40 earlier lines of the same series for context, and the series' names. Never the images. Each key is sent only to its own provider.
- **Free models** on OpenRouter, and Gemini without billing, may keep or train on what they receive. The settings page says so.
- **Downloads:** the OCR and erase models are fetched once from Hugging Face and checked against a fixed SHA-256.

## Build from source

Needs [Bun](https://bun.sh).

```
bun install
bun build.ts                  # dist/ and sakura-translator.xpi
bun test ./test/*.test.ts
bunx tsc --noEmit -p .
```

The first build downloads the text detector. The inpainting model needs a one-time conversion: download `aot.onnx` from [ogkalu/aot-inpainting](https://huggingface.co/ogkalu/aot-inpainting) and run `python3 tools/aot-fp16.py aot.onnx models/inpaint/aot_f16w.onnx` (needs `onnx` and `numpy`).

## Known limitations

- Sound effects drawn into the art are left as they are, on purpose. Tilted text, text framed into the art and very small text are the weakest spots of reading.
- Erasing over very busy art can fail. That balloon then stays in the original language.
- A balloon split across two separate images is translated as two halves.
- A paged reader that only draws the next page after you turn to it shows the original for a moment.
- Translations come from fast models: expect the odd wording slip until the series' names are learned.

## Credits and licences

- **Text detection:** [ogkalu/comic-text-and-bubble-detector](https://huggingface.co/ogkalu/comic-text-and-bubble-detector) (Apache-2.0).
- **OCR:** PP-OCRv5 models in [RapidOCR](https://github.com/RapidAI/RapidOCR)'s ONNX export (Apache-2.0), and [manga-ocr](https://huggingface.co/kha-white/manga-ocr-base) by kha-white (Apache-2.0) in kimchireader's [8-bit ONNX conversion](https://huggingface.co/kimchireader/manga-ocr-onnx-q8).
- **Erasing:** AOT inpainting from [zyddnys/manga-image-translator](https://github.com/zyddnys/manga-image-translator) under the author's modified-MIT grant (ONNX by ogkalu, see `licenses/AOT-MODIFIED-MIT.txt`); LaMa-manga (Apache-2.0); the comic-text-detector segmentation head, which is tagged Apache-2.0 on Hugging Face while its upstream repository is GPL-3.0. That conflict is unresolved; see `licenses/LAMA-CTD-NOTICE.txt`.
- **Fonts:** Bubblegum Sans, Boogaloo, Patrick Hand, Comic Neue and Nunito, all SIL Open Font License (`licenses/`).
- **Sample page:** Pepper&Carrot episode 3 by David Revoy, Japanese translation by guruguru, CC BY 4.0 (credits under the image).
- **Icon:** the sakura was generated with GPT Image 2.
