# Flatter

<img src=".github/panel.png" alt="The Flatter panel in InDesign" width="260" align="right">

**Beautiful ragged text in InDesign.**

Flatter is a plugin for Adobe InDesign that gives ragged text (Flattersatz) an even, deliberate edge. Pick a strict long, short, long, short rhythm (**Aesthetic**) or a calm rag tuned for reading (**Functional**). Flatter chooses every line break for you, hyphenates carefully, keeps phrases together and can place every line end exactly on its edge. Keep editing afterwards: Flatter sets the paragraphs you typed in again when you are done. Left- and right-aligned text, German and English.

### [⬇ Download Flatter](https://github.com/nyannurs/flatter/releases/latest/download/Flatter.ccx)

Version 0.9.5 · Mac · tested on English InDesign 2027

## AI Disclaimer

This plugin was built by iterating with Claude Code. I did not write a single line of code.

---

## Install (2 minutes)

You need **InDesign 2027** (2026 may work but is not tested any more) and the **Creative Cloud app** (the app you installed InDesign with). Make sure you are signed in to it.

1. **Open InDesign once, then quit it.** (InDesign → Quit InDesign.)
2. **Double-click the file you downloaded** (`Flatter.ccx`, usually in your Downloads folder). The Creative Cloud app opens.
3. Creative Cloud says the plugin is not from the Adobe Marketplace. That is expected. **Click Install.**
4. **Open InDesign.** You find Flatter in the menu bar under **Plug-Ins → Flatter**.

That's it. To update later, download the new version and double-click it the same way.

## Use

Flatter works in two steps: try your settings on a few paragraphs, then set the whole story. After that you can keep editing the text and Flatter keeps up.

1. **Click into a text frame** (or put the cursor in the text).
2. Press **Preview**. Flatter sets up to five paragraphs (or the paragraphs you selected) right in your text.
3. **Adjust** the settings from top to bottom. The previewed paragraphs change each time you let go of a slider.
4. Press **Apply to whole story**. Flatter sets every paragraph with these settings. Long stories show a progress bar; you can keep working in InDesign or press **Cancel**.
5. **Keep editing.** While the Flatter panel is open, a paragraph you type in turns into plain text, so nothing jumps while you write. When you are done, click outside the story or press **Esc**: Flatter sets the paragraphs you typed in again. A Return, a paste or a deletion across paragraphs works too.

**Undo:** every action is a single Cmd+Z. After typing, one Cmd+Z takes back your typing and Flatter's re-set together.

### The settings

- **Flatter styles** (at the top): save your settings under a name and pick them again later.
- **Hyphenation**
  - **Safe** or **Normal**: Safe only divides words where the division is clearly right. Normal also allows divisions that are correct but less elegant.
  - **Hyphens in a row**: at most 1 to 3 hyphenated lines in a row.
  - **Keep phrases together**: no line ending on "the", "a", "der" or a number without its unit. **Shape ↔ Sense** decides how much the rag may give way for that.
  - **No repeated first words** and **No dash at line start** keep line starts clean.
- **Rag**
  - **Aesthetic**: a strict long, short, long, short rhythm. **Functional**: a calm rag tuned for reading, without a fixed rhythm.
  - **Align line ends exactly**: Flatter nudges letter and word spacing a tiny bit so every line ends exactly where it should. With the Functional style the checkbox reads **Rescue lines outside the zone**: spacing is only touched where a line would otherwise end outside the rag zone. Its limits:
    - **Letter tracking ±**: how much the letter spacing of a line may change, in thousandths of an em.
    - **Word spaces minimum %** and **maximum %**: how narrow and how wide a word space may get, like InDesign's Justification settings. Flatter keeps neighbouring lines' spacing similar, so the texture stays even.
    - **Glyph scaling ±%** (off by default): the letters may also get a few percent wider or narrower when spacing alone is not enough.
  - **Rag depth** (Aesthetic) or **Rag zone** (Functional), in em of the type size: how far short lines end from the edge (Functional: the zone every line ends in). **Line-end range**, in em: how precisely lines hit their position.
  - **Start long / short / Auto**, **Strict / Soft** and **Rhythm across paragraphs** fine-tune the Aesthetic rhythm.

**Language:** Flatter hyphenates each word by the dictionary language you assigned in InDesign (Character or Paragraph panel). Its own rules cover German and English; other languages use InDesign's hyphenation only.

**Nothing extra in your document:** Flatter measures in a hidden document of its own. Your document gets no helper frames or layers, only the line breaks, hyphens and spacing of the rag.

## After Apply to whole story

The whole story is **frozen**: its line breaks are fixed in the text, so it looks the same on every computer, in the PDF and for anyone who opens the file, with or without Flatter. Flatter never changes your words; its breaks and hyphens are marked (as the condition "Flatter frozen") and can always be taken out again.

- **Edit with the panel open** and Flatter re-sets what you changed (see step 5).
- **Edited without the panel** (or on a computer without Flatter)? Click into the story and press **Preview** on the paragraphs that need it, then **Apply to whole story** again.
- **Unfreeze** takes all of Flatter's fixed breaks out of the story; the text flows as InDesign sets it.
- **Remove rag** takes Flatter off a story and puts every setting back the way it was.

Unfreeze and Remove rag still work after saving, reopening or editing the document.

## Something's not working?

**Nothing happens when I double-click the file.**
Install the Creative Cloud app from [adobe.com](https://www.adobe.com/creativecloud/desktop-app.html), sign in, open InDesign once, and try again.

**Creative Cloud shows a red "installation failed" message.**
Check that you have InDesign 2027. Otherwise click **Details** on the message, copy the text, and [send it to me](https://github.com/nyannurs/flatter/issues/new).

**I can't find Flatter in InDesign.**
Quit InDesign completely and open it again. Then look under **Plug-Ins → Flatter**.

**A pink box appears at the top of the panel.**
Flatter found something unusual in your InDesign. Press **Copy details** and [send it to me](https://github.com/nyannurs/flatter/issues/new).

**Some paragraphs are not changed.**
Centred paragraphs, like headings, are left alone on purpose.

**Apply to whole story is very slow while I work in another app.**
macOS slows InDesign down when it is in the background (App Nap). Keep InDesign in front while Flatter works, or switch App Nap off for InDesign once: open the **Terminal** app, paste `defaults write com.adobe.InDesign NSAppSleepDisabled -bool YES`, press Return, then quit and reopen InDesign. (To switch it back on: `defaults delete com.adobe.InDesign NSAppSleepDisabled`.)

**A paragraph is not set exactly.**
Tabs and right indent tabs are not supported yet. Flatter lists the paragraph under Problems; its rag may be off.

**Something else is odd.**
Press **Copy diagnostics** at the bottom of the panel: it copies what Flatter did lately and a few facts about your InDesign (no text from your document), ready to paste into [an issue](https://github.com/nyannurs/flatter/issues/new).

## Uninstall

Open the Creative Cloud app → **Manage Plugins** (in the app's menu or under Stock & Marketplace) → Flatter → **•••** → **Uninstall**.

## Good to know

- Works with left- and right-aligned text, text wrap around images, indents, drop caps, columns, threaded frames and InDesign's special characters.
- Tested on Mac with English InDesign 2027. InDesign 2026, Windows and other InDesign languages should work but are untested.
- Not on the Adobe Marketplace yet, which is why Creative Cloud shows a warning when you install it.
- Once a day Flatter asks GitHub whether a newer version exists and then shows **New version available** under its name; click it for the download page. It sends nothing else and never installs anything by itself.
- Found a bug or have an idea? [Open an issue](https://github.com/nyannurs/flatter/issues/new).

## Show me your work

If you use Flatter in a project, I'd love to see it: nyannurs [at] gmail [dot] com. A mention is welcome but never required.

## Licence

Flatter is free. You may use it for any work, including paid client work, and pass it on to others. You may not sell it or use it to build a competing product. The legal text is the [PolyForm Shield License 1.0.0](LICENSE.md).

---

<details>
<summary>For developers</summary>

Requires Node 22.18 or newer (24 recommended) and npm.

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
| `packages/panel` | the UXP panel (watcher for live editing runs as an InDesign idle task) |
| `packages/simulator` | SVG simulator and playground |

Licence: [PolyForm Shield 1.0.0](LICENSE.md); third-party licences: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

</details>
