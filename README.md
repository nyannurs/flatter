# Flatter

<img src=".github/panel.png" alt="The Flatter panel in InDesign" width="260" align="right">

**Beautiful ragged text in InDesign.**

Flatter is an InDesign plugin for ragged text (Flattersatz). It sets a strict long, short, long, short rhythm (**Aesthetic**) or a calm rag for reading (**Functional**), chooses every line break, hyphenates carefully, keeps phrases together and can put every line end exactly on its edge. You can keep editing afterwards: Flatter sets the paragraphs you typed in again. Left- and right-aligned text, German and English.

### [⬇ Download Flatter](https://github.com/nyannurs/flatter/releases/latest/download/Flatter.ccx)

Version 1.0.5 · tested on macOS English InDesign 2027 · 1.0.3 confirmed working on Windows

## AI Disclaimer

This plugin was built by iterating with Claude Code. I did not write a single line of code.

---

## Install

You need **InDesign 2027** and the **Creative Cloud app**, signed in.

1. Open InDesign once, then quit it.
2. Double-click the downloaded `Flatter.ccx`. The Creative Cloud app opens.
3. It says the plugin is not from the Adobe Marketplace. Click **Install**.
4. Open InDesign. Flatter is under **Plug-Ins → Flatter**.

To update, download the new version and double-click it again.

## Use

1. Click into a text frame.
2. Press **Preview**. Flatter sets up to five paragraphs (or your selection) in the text.
3. Adjust the settings. The preview follows every slider.
4. Press **Apply to whole story**. Long stories show a progress bar; **Cancel** stops it.
5. Keep editing. A paragraph you type in turns into plain text while you write; click outside the story or press **Esc** and Flatter sets it again.

Every action is one Cmd+Z. After typing, one Cmd+Z takes back the typing and the re-set together.

### Settings

- **Flatter styles**: save your settings under a name.
- **Aesthetic** or **Functional**: strict rhythm, or a calm rag without one.
- **Laufweite**: how far Flatter may move spacing to land a line. All limits at zero means breaks only.
  - **Letter tracking ±** in thousandths of an em (0–20).
  - **Word spaces minimum / maximum %** (85–115 %), as in InDesign's Justification settings.
  - **Glyph scaling ± %** (0–2, off by default). Used as a reserve: letters and word spaces move within their gentle limits first, scaling only finishes the lines they cannot, and the breaks are chosen to need it as rarely as possible.
  - **Calm spacing ↔ Exact edges**: Calm (default) breaks first, hyphenates rather than stretches, and moves spacing last. Exact pulls every line onto its edge within the limits.
- **Rag depth** (Aesthetic) or **Rag zone** (Functional) and **Line-end range**, in em of the type size. By default the depth follows the column width (a sixth of the measure); untick **Rag depth from column width** to set it yourself.
- **Rhythm starts** (Auto by default), **Strict / Soft**, **Rhythm across paragraphs**.
- **Flatter hyphenation settings** (panel menu ≡): **Safe** or **Normal** divisions, **Hyphens in a row** (1–3), **Letters before / after a hyphen** (3 and 4 by default; one letter fewer before only when nothing else fits), **Keep phrases together** with **Shape ↔ Sense**, **No repeated first words**, **No dash at line start**.

Flatter hyphenates each word by its InDesign dictionary language. Its own rules cover German and English; other languages use InDesign's hyphenation.

Your document gets no helper frames or layers. Flatter measures in a hidden document of its own and writes only line breaks, hyphens and spacing.

## After Apply to whole story

The story is **frozen**: its breaks are fixed in the text and look the same on every computer, with or without Flatter. Flatter never changes your words; its breaks carry the condition "Flatter frozen" and can always be taken out.

- Edit with the panel open and Flatter re-sets what you changed.
- Edited without the panel? Press **Preview** on those paragraphs, then **Apply to whole story** again.
- **Unfreeze** takes the fixed breaks out; the text flows as InDesign sets it.
- **Remove rag** takes Flatter off the story and restores every setting.

Both work after saving, reopening or editing the document.

## Something's not working?

**Nothing happens when I double-click the file.** Install the [Creative Cloud app](https://www.adobe.com/creativecloud/desktop-app.html), sign in, open InDesign once, try again.

**Creative Cloud says the installation failed.** Check that you have InDesign 2027. Otherwise click **Details**, copy the text and [send it to me](https://github.com/nyannurs/flatter/issues/new).

**I can't find Flatter.** Quit InDesign completely, reopen it, look under **Plug-Ins → Flatter**.

**A pink box appears in the panel.** InDesign did something Flatter did not expect. Press **Copy details** and [send it to me](https://github.com/nyannurs/flatter/issues/new).

**Some paragraphs are not changed.** Centred paragraphs are left alone on purpose.

**Apply to whole story is slow while I work in another app.** macOS slows InDesign in the background (App Nap). Keep InDesign in front, or switch App Nap off once in Terminal: `defaults write com.adobe.InDesign NSAppSleepDisabled -bool YES`, then restart InDesign. (`defaults delete com.adobe.InDesign NSAppSleepDisabled` switches it back on.)

**A paragraph is listed under Problems.** Either no arrangement within the current settings avoids the problem, or the paragraph holds a tab or right indent tab, which Flatter does not support yet.

**Something else is odd.** Press **Copy diagnostics** at the bottom of the panel (what Flatter did lately and facts about your InDesign, no text from your document) and paste it into [an issue](https://github.com/nyannurs/flatter/issues/new).

## Uninstall

Creative Cloud app → **Manage Plugins** → Flatter → **•••** → **Uninstall**.

## Good to know

- Handles left- and right-aligned text, text wrap, indents, drop caps, automatic bullets and numbering, columns, threaded frames and InDesign's special characters.
- Tested on Mac with English InDesign 2027 and confirmed working on Windows. InDesign 2026 and other InDesign languages are untested.
- Not on the Adobe Marketplace yet, which is why Creative Cloud warns you at install.
- Once a day Flatter asks GitHub for a newer version and shows **New version available** under its name. It sends nothing else and installs nothing by itself.
- Bugs and ideas: [open an issue](https://github.com/nyannurs/flatter/issues/new).

## Show me your work

If you use Flatter in a project, I'd love to see it: nyannurs [at] gmail [dot] com. A mention is welcome but not required.

## License

Flatter is free for any work, including paid client work, and may be passed on. You may not sell it or build a competing product with it. The legal text is the [PolyForm Shield License 1.0.0](LICENSE.md).

---

<details>
<summary>For developers</summary>

Requires Node 22.18 or newer and npm.

```bash
npm install
npm test                # unit, property and snapshot tests
npm run typecheck       # every package
npm run playground      # browser playground with the same solver
npm run panel           # dev build "Flatter (dev)", runs beside the installed release
npm run package         # release build → dist/Flatter-<version>.ccx and dist/Flatter.ccx
```

| Folder | Contents |
|---|---|
| `packages/core` | line-break solver (pure TypeScript) |
| `packages/hyphenation` | patterns, German analyser, Sinneinheiten |
| `packages/indesign-adapter` | plan, write the line breaks and spacing, read back; InDesign DOM |
| `packages/panel` | the UXP panel |
| `packages/simulator` | SVG simulator and playground |

License: [PolyForm Shield 1.0.0](LICENSE.md); third-party licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

</details>
