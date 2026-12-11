# omarchy-force-lookup

A Mac-style force-press "Look Up" for Linux laptops with a pressure-sensing touchpad.

It has two parts, split the way macOS does it:

- a **force-press service** (an [Omarchy](https://omarchy.org) shell plugin) that reads the touchpad's
  pressure and tells apps when a press goes deep. It never looks at the screen and does nothing on its own.
- a **Chrome extension** that uses the service: press firmly on a word, on text you selected, or on a
  link, and a card opens next to the pointer.

| Pressed on | The card shows |
| --- | --- |
| a word | its dictionary entry; **Search** tab with a web search |
| your selection | its translation; **Search** tab |
| a link | a **Preview** of the page; **Translate** and **Search** for the link's text |

The card follows your finger: it starts to grow out of the pointer as you press harder, pops open at
the force point, and shrinks away again if you let go before that.

A force press does not click: the link is not followed and the selection stays. Ordinary clicks are
untouched. The card opens beside the text and is joined to it: the text gets a box of the same dark
glass, and a thin stripe runs from that box into the card, the three drawn as one shape with a thin
light edge. Several lines of text get a box each, flowing together. Text that cannot be redrawn
faithfully (more than 12 lines or 300 words) keeps a yellow marker instead of the box. Drag the card by its title row (the small bar
at the top shows where); it follows the pointer with a little inertia and the stripe follows it. Click
anywhere else or press Escape to close it.

Built and tested on a Dell XPS 14 (DA14260) with the Sensel haptic touchpad, Hyprland and Chrome.
English words, with English definitions and Chinese translations from
[ECDICT](https://github.com/skywind3000/ECDICT).

## Install

```sh
omarchy plugin add https://github.com/QuokeCola/omarchy-force-lookup.git --enable
~/.config/omarchy/plugins/quokecola.force-lookup/setup.sh    # downloads ECDICT, builds the 62 MB database
```

Then, in Chrome (or another Chromium browser):

1. Open `chrome://extensions` and switch on **Developer mode**
2. **Load unpacked** and pick `~/.config/omarchy/plugins/quokecola.force-lookup/extension`
3. Reload the tabs that were already open

Requirements: Omarchy 4.6+, Python 3, read access to the touchpad's `/dev/input/event*` node, and a
touchpad that reports `ABS_PRESSURE`.

## The service

`force-service.py` (started by `ForceService.qml`) reads the touchpad's raw events and compares the
pressure with the pressure at the moment of the click. A press is a force press when, with the button
still down:

- the pressure reaches 2.2x the click pressure (and at least 150 raw units more),
- no sooner than 0.2 s after the click, and the press has lasted 0.3 s,
- the finger has not travelled (so pressing hard during a drag-select does not count),
- and only one finger is down.

It answers on `127.0.0.1:47613`, JSON in and out:

| Request | Answer |
| --- | --- |
| `POST /press` | held open until the press that just started is decided: `{"force": true}` or `{"force": false}` |
| `POST /press/stream` | the same press as JSON lines: `{"p": 0.0-1.0}` as the pressure climbs from 1.25x the click pressure (0) to the force point (1), then one `{"force": ...}` line and the end |
| `POST /define` with `{"word": "..."}` | the local dictionary entry, or `{"found": false}` |

`force: true` is only ever sent while the finger is still down, so the app can stop the click that follows.
A request more than 1 s after the press began, or one for a mouse click, is answered `false` at once.

Web pages cannot use the service: a request that carries an `Origin` is refused unless the origin is in
`ALLOWED_ORIGINS` at the top of the script (the extension's id). A program on this machine can ask
without one, which is how another app would add force press support.

Thresholds and the port are constants at the top of `force-service.py`.

## The extension

- On a left press the page looks at what is under the pointer: your selection if the pointer is on it,
  else a link, else the word. If there is nothing to look up, the service is not asked.
- It follows the press on `/press/stream`: the card grows with the pressure, and on `force: true` it
  pops open, the click is swallowed, and the selection is put back. Until then the card loads nothing
  from the network.
- Nothing about the page is sent to the service, only the question.
- Single words come from the service's local dictionary. Selections, and words the dictionary does not
  have, are translated with Google Translate's public endpoint (to Chinese, or to English when the text
  is mostly Chinese, Japanese or Korean): that text leaves the machine, only after a force press.
- **Search** loads Google and **Preview** loads the link in a frame inside the card, only when shown.
  Sites that forbid being framed are shown anyway: the extension removes those two response headers,
  only for pages its own card loads. The frame cannot navigate the tab or start downloads.

Languages, search engine and sizes are constants at the top of `background.js`, `card.js` and `content.js`.

## Limits

- Chrome only for now. Other apps get nothing until they have a client of their own.
- No lookup on pages extensions cannot run on: `chrome://` pages, the Web Store, the PDF viewer.
- A word inside a text box is only looked up if you select it first.
- Text drawn as SVG (Google Slides) is found word by word; a selection made there is not. Text drawn on
  a canvas (Google Docs) is not found at all.
- A press inside a small embedded frame opens the card inside that frame.
- Pages in the card are loaded as a third party, so you are usually not signed in there.
- The dictionary is English only. Translation needs a network connection.
- The shell keeps the service loaded across plugin reloads; after updating, run `omarchy restart shell`.
- Thresholds were calibrated on one touchpad and one finger.

## The touchpad motor

There is no second "click" at the deep point: nothing found so far can fire this touchpad's haptic
motor safely. See [docs/sensel-touchpad-notes.md](docs/sensel-touchpad-notes.md).
