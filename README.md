# omarchy-force-lookup

A Mac-style force-press "Look Up" for Linux laptops with a pressure-sensing touchpad, as an [Omarchy](https://omarchy.org) shell plugin.
Press a word firmly: a card grows with the force and the word is marked in yellow; press deeper
and the card bounces open and shows the result. Nothing is clicked or selected for you.

What the card shows depends on what the pointer is on:

- **a word**: its dictionary entry, with a **Search** tab that opens a web search for it in the card
- **your own selection** (when you press on text you selected): its translation, plus the Search tab
- **a link**: a preview of the page

Built and tested on a Dell XPS 14 (DA14260) with the Sensel haptic touchpad, Hyprland and
the Omarchy shell. English words, with English definitions and Chinese translations from
[ECDICT](https://github.com/skywind3000/ECDICT).

## How it works

- `force-lookup.py` reads the touchpad's raw events (`ABS_PRESSURE`, `BTN_LEFT`) and compares
  the pressure against the pressure at the moment of the click.
  - above 1.25x the click pressure, from 0.2 s after the click: "force-touch mode". A strip of the screen around the pointer is
    grabbed, the text line under the pointer is read with `tesseract`, and the word is marked. This
    works in any app that draws text, whether or not it lets you select it.
  - above 2.2x (and at least 150 raw units more): commit, the card opens.
- The primary selection is used instead of the single word only when it contains the word under the
  pointer next to one of its neighbours on that line (a selection outlives its highlight, so "there
  is a selection" alone says nothing about where it is).
- A link is a URL in the text under the pointer or in the selection, or, in a browser, the address the
  browser shows in the bottom-left corner of its window while the pointer is on a link.
- Single words are looked up in a local sqlite database. Selections are translated online (Google
  Translate's public endpoint, to Chinese, or to English when the text is CJK): that text leaves the
  machine, and only when the press goes deep. The Search tab loads DuckDuckGo, only when you open it.
- `Service.qml` is the shell service plugin that starts the helper, draws the marker and the card.
  `web-pane.py` is the web page under the card: a separate WebKitGTK window, because
  the shell cannot host a web view. It keeps no cookies or history.

The languages, search engine and thresholds are constants at the top of `force-lookup.py` and
`Service.qml`.

## Requirements

- Omarchy 4.6+ on Hyprland with the Lua config (uses `hyprctl cursorpos`, `hyprctl eval`)
- `grim`, `wl-clipboard`, `tesseract` with `tesseract-data-eng`, `curl`, Python 3
- `webkit2gtk-4.1` and `python-gobject` for the Search tab and link preview
- read access to the touchpad's `/dev/input/event*` node
- a touchpad that reports `ABS_PRESSURE`

Other tesseract languages (`tesseract-data-chi_sim`, `chi_tra`, `jpn`, `kor`) are used when installed.

## Install

```sh
omarchy plugin add https://github.com/QuokeCola/omarchy-force-lookup.git --enable
~/.config/omarchy/plugins/quokecola.force-lookup/setup.sh    # downloads ECDICT, builds the 62 MB database
```

The database lives in `~/.local/share/omarchy-force-lookup/dict.sqlite`. Without it the card
opens but every lookup comes back empty.

`omarchy-shell quokecola.force-lookup demo` plays a scripted demo. Running
`python3 force-lookup.py --calibrate` by hand only logs each press (click pressure, peak, hold
time), which is how the thresholds at the top of the script were chosen.

## Limits

- The physical click still reaches the app, so a force press on a link also follows it in the app
  underneath, and a press on selected text may deselect it there.
- Words are read from pixels: very small text, unusual fonts and text over pictures can be misread.
- In a browser the link address is read from the status bar, so a long address the browser shortens
  with "…" is not previewed. This part has not been tried on a real browser yet.
- The dictionary is English only. Sentences need a network connection.
- The web page is an ordinary floating window: it does not show over a fullscreen app.
- The shell keeps this service loaded across plugin reloads; after updating, run `omarchy restart shell`.
- Thresholds were calibrated on one touchpad and one finger.

## The touchpad motor

There is no second "click" at the deep point: nothing found so far can fire this touchpad's haptic
motor safely, and the speaker sound that stood in for it (`thock.wav`) is no longer played. See [docs/sensel-touchpad-notes.md](docs/sensel-touchpad-notes.md).
The `Thunk` class and the udev rule are the leftover of one trick that does fire the motor but
leaves the button stuck; it is switched off (`THUNK_ENABLED = False`) and the rule is not needed.
