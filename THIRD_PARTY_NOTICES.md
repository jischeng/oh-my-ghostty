# Third-Party Notices

OMG is based on Nex by Jason Lee and incorporates or supports the following third-party assets and components. All rights remain with their respective copyright holders.

## Rex Theme Palettes & Design Tokens

- **Files**: `src/state/rex-themes.json`
- **Source**: Rex (`SuperDesignTokens` `themes.json`), https://www.superlogical.com/rex
- **Copyright**: Copyright © Superlogical. All rights reserved.
- **Notice**: The built-in theme palettes and `--super-*` semantic design tokens are included for visual and theme-format compatibility with Rex. Nex is an independent open-source project and is not affiliated with, endorsed by, or supported by Superlogical or the authors of Rex.

## Ghostty (`libghostty-vt`)

- **Source**: https://ghostty.org
- **License**: MIT License

## OMG app icons

The four `assets/icon/omg*.png` images come from the OMG 0.x
`AgentStatusIcons` asset catalog at `e74d541d4800d96e361f69d3b6178b7daba0296d`.
See [the Ghostty MIT license](assets/icon/LICENSE.omg).

## OMG SSH session runtime

The build imports the session runtime and its matching VT library from OMG commit
`e74d541d4800d96e361f69d3b6178b7daba0296d`. The distributed bundle includes
`LICENSE.ghostty` (MIT), `LICENSE.herdr` (Apache-2.0), `LICENSE.termio` (MIT)
and `THIRD-PARTY-NOTICES` with attribution for the inline viewer and relay code.
See [the runtime build](scripts/build-omgd.py) for the pinned source and archive check.

## Lucide Icons

- **Source**: https://lucide.dev
- **License**: ISC License

## Symbols Nerd Font Mono

- **Files**: `assets/fonts/SymbolsNerdFontMono-Regular.ttf` (Nerd Fonts v3.5.1, Symbols Only)
- **Source**: https://github.com/ryanoasis/nerd-fonts
- **License**: MIT License; the icon sets inside keep their own licenses (MIT, CC BY 4.0, Apache 2.0, OFL 1.1), listed in `assets/fonts/SymbolsNerdFont-LICENSE.txt`

## earshot

The notification sounds in `assets/sounds` are rendered from the earshot catalogue
(https://github.com/Leonxlnx/earshot) by `scripts/gen-sounds.sh`.

MIT License — Copyright (c) 2026 Leon Lin
