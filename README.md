<p align="center"><img src="readme-assets/icon-128.png" width="96" alt="Sakura Translator icon"></p>

# Sakura Translator

Translates manga, manhwa and manhua into English in place. Detection, OCR, erasing and lettering run on your device; only the text goes to the AI provider you choose. Reads Japanese, Korean, Chinese and Spanish.

![Original on the left, Sakura Translator's output on the right](readme-assets/hero.webp)

<sub>[Pepper&Carrot ep. 3](https://www.peppercarrot.com/ja/webcomic-sources/ep03_The-secret-ingredients.html) by David Revoy, Japanese translation by guruguru, contributors Hồ Nhựt Châu and Lynx3d, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).</sub>

## Features

- Long strips and paged readers, including right to left; pages ahead are translated before you reach them.
- Hold the **TL** button to translate the page again; **Original** shows the untouched page.
- Per-series names and context; optional glossary to fix names.
- Providers: OpenCode Go, ClinePass, Claude, OpenRouter (has a free option), Gemini, or any OpenAI-compatible server, local ones included. Optional fallback between them.
- Four free comic fonts, or import your own.

![Settings page](readme-assets/settings.webp)

## Install

### Firefox

Get the `.xpi` from [Releases](https://github.com/verusferro/sakura-translator/releases) (Firefox 142+).

- **Desktop:** `about:addons` → gear → *Install Add-on From File…*
- **Android:** Settings → *About Firefox* → tap the logo five times, then Settings → *Install extension from file*.

### Chrome

Needs Chrome 140+ on a computer. Not in the Chrome Web Store yet, so load it by hand:

1. Download [sakura-translator-chrome.zip](https://github.com/verusferro/sakura-translator/releases/latest/download/sakura-translator-chrome.zip) and unzip it into a folder you'll keep: Chrome runs the extension from there.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick that folder (the one with `manifest.json` in it).

It doesn't update itself. To update, replace the files in that folder with the new zip's, click the reload arrow on the extension's card and reload open comic pages.

### Set up

Open the extension's settings, pick a provider, add its key, and switch on the site you read. Chrome first asks you to agree to what is sent to the provider.

The **TL** button on the page: tap to pause or resume, hold to translate again, drag to move the buttons (kept per site). `TL ✓ 12(3)` means 12 pages done and 3 ahead ready, `TL …` working, `TL ⚠` an error (tap to read it).

For Ollama, start it with `OLLAMA_ORIGINS=moz-extension://*` (Chrome: `chrome-extension://*`); in LM Studio, turn on CORS.

## Privacy

Full policy: [PRIVACY.md](PRIVACY.md).

Page images never leave the device. The provider gets the page's recognised text, up to 40 earlier lines of the series and its name list. Free OpenRouter models and Gemini without billing may train on what they receive. Translated pages, glossaries and fonts stay in the extension's storage until you clear them in the settings; past 300 MB of translated pages, the ones you read longest ago are dropped first.

## Build

```
bun install
bun build.ts    # dist/ and sakura-translator.xpi
TARGET=chrome bun build.ts    # dist-chrome/ and sakura-translator-chrome.zip (desktop Chrome 140+)
bun test ./test/*.test.ts
```

Needs Bun 1.3 and network access: the build downloads the text detector (Hugging Face) and OCR models (RapidOCR's ModelScope release) and checks each against a pinned SHA-256. The Japanese and Korean OCR models, the Chinese and Japanese recognizer, the eraser, the balloon shape net and the lettering net are in `models/`.

## Credits

Detector by [ogkalu](https://huggingface.co/ogkalu/comic-text-and-bubble-detector), OCR by [RapidOCR](https://github.com/RapidAI/RapidOCR) (PP-OCRv5) with [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)'s PP-OCRv6 small recognizer for Chinese and Japanese (`models/rec-cjk.onnx`, 16-bit) and [CharSpot](https://huggingface.co/muscgab/manga-ocr-charspot) by muscgab (Apache-2.0), fine-tuned on slanted lettering (`models/charspot.onnx`, `licenses/CHARSPOT-NOTICE.txt`). Korean is read by our own net (`models/spotter.onnx`, `licenses/SPOTTER-NOTICE.txt`). The eraser (`models/eraser.onnx`) is [LaMa-manga](https://huggingface.co/dreMaz/AnimeMangaInpainting) by dreMaz (MIT), pruned for this extension. The balloon shape net (`models/bubble-net.onnx`) is trained on [mayocream/manga-layout](https://huggingface.co/datasets/mayocream/manga-layout) (annotations [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); images from [Pepper&Carrot](https://www.peppercarrot.com) and artworks by David Revoy, CC BY 4.0, and public-domain Golden Age comics) on a [timm](https://github.com/huggingface/pytorch-image-models) MobileNetV3 backbone (Apache-2.0). Fonts are SIL OFL. Model notices are in `licenses/`.

## Licence

GPL-3.0. See `LICENSE`.
