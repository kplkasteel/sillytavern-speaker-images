# Speaker Sprites (SillyTavern extension)

Swaps the displayed character image when a reply contains speaker labels for several characters in **one freeform message** (not group chat turns).

```
Alice: Where have you been?
**Bob:** Out. [Alice]: ...
```

The **last** configured speaker label seen in the text so far is the active speaker, and that speaker's image is shown. It updates while the reply streams, and again when a message is received, edited or swiped. If a reply has no known label, the previous image stays.

## Install

You need SillyTavern 1.12.6 or newer (the `STREAM_TOKEN_RECEIVED` event was added in 1.12.6). It was checked against the 1.19.1 source.

**Option A - from a git URL**

1. In SillyTavern open **Extensions** (stacked-blocks icon) > **Install extension**.
2. Paste `https://github.com/kplkasteel/sillytavern-speaker-images` and install. It goes into `data/<your-user>/extensions/<repo-name>/` for your user (usually `data/default-user/extensions/`). Admins can instead install it for all users, which uses `public/scripts/extensions/third-party/<repo-name>/`.
3. Reload the SillyTavern page.

**Option B - clone with git**

```
cd SillyTavern/data/default-user/extensions
git clone https://github.com/kplkasteel/sillytavern-speaker-images
```

Or clone into `SillyTavern/public/scripts/extensions/third-party/` to install for all users. Then reload the SillyTavern page.

**Option C - copy the folder**

1. Copy the extension folder (the one containing `manifest.json`) to either:
   - `SillyTavern/data/<your-user>/extensions/speaker-sprites/` (only that user; usually `data/default-user/extensions/`), or
   - `SillyTavern/public/scripts/extensions/third-party/speaker-sprites/` (all users).
   Older versions (before user data folders) only used the second path.
2. Reload the SillyTavern page. Check **Extensions** has an extension called "Speaker Sprites" (extension list: Manage extensions).

The settings panel appears in the Extensions drawer under **Speaker Sprites**.

## Settings

- **Enable**, **Case-insensitive speaker matching**, **Streaming check interval** (how often streamed text is re-scanned, default 150 ms).
- **Image mode**
  - **Expression sprites**: runs the Character Expressions slash commands `/costume <folder>` then `/expression-set <expression>` for the active speaker.
  - **Overlay image**: shows a plain `<img>` with the speaker's **Image URL**, placed over the expression sprite (matching its position and size), or centred in Visual Novel mode. By default the original sprite is hidden while the overlay is shown.
- **Speakers table** (Add speaker / trash button to remove rows):
  - *Speaker name(s)*: the name as written in replies. Several names/aliases can be comma-separated (`Alice, Ali`). `{{char}}` / `{{user}}` style macros are resolved.
  - *Sprite folder / costume*: a sprite folder name (a folder under `data/<user>/characters/`), e.g. `Alice`. A value starting with `/` or `\` means a sub-folder of the current character's own sprite folder (this is how `/costume` works). Blank = leave the current folder alone.
  - *Expression*: an expression label such as `joy`. Leave blank to let the Character Expressions classifier choose. Start with `sprite:` to pick one exact sprite file (`sprite:joy-2`).
  - *Image URL*: used in overlay mode; any URL or site-relative path the browser can load.
- **Default**: used only when no speaker has been detected yet in the chat.
- **Test**: paste text to see which speaker would be detected.
- **Re-detect from last message**, **Clear costume override**.

Only names in the table are treated as speakers, so labels such as `Note:` or `Cost:` are ignored.

## Recognised label shapes (at the start of a line)

`Name:`  `**Name:**`  `**Name**:`  `*Name*:`  `__Name__:`  `[Name]:`  `[Name:]`  `(Name):`  `- Name:`  `> Name:`  `<b>Name:</b>`  `Name :`  and a full-width colon `：`.

## Things to know

- **`/costume` is persistent.** In expression mode the extension sets a sprite folder override for the current character (Character Expressions saves this in its own settings). Use **Clear costume override** to remove it.
- Expression mode only changes the sprite of the *current character's* slot. In a normal 1:1 chat, the sprite folder is switched, so every speaker needs a sprite folder (or an expression-only entry that reuses the same folder).
- The Character Expressions classifier can still run after a message and replace the expression. If you set an Expression for a speaker, it is applied again shortly after the message is rendered and after a folder switch; to avoid fighting the classifier, leave Expression blank or set the classifier to `[ None ]`.
- Visual Novel mode only shows several sprites in **group chats** (it needs a group). In that case the overlay is centred on the screen.
- Slash command arguments: `|`, `{` and `}` are stripped from folder and expression values.

## Files

`manifest.json`, `index.js`, `settings.html`, `style.css`, `package.json` (marks the folder as ES modules, so `node --check index.js` works), `README.md`.
