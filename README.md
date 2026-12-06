# omarchy-force-lookup

A Mac-style force-press "Look Up" for Linux laptops with a pressure-sensing touchpad, as an [Omarchy](https://omarchy.org) shell plugin.
Press a word firmly: a card grows with the force and the word is marked in yellow; press deeper
and the card bounces open with a "thock", then shows the dictionary entry when you let go.

Built and tested on a Dell XPS 14 (DA14260) with the Sensel haptic touchpad, Hyprland and
the Omarchy shell. English words, with English definitions and Chinese translations from
[ECDICT](https://github.com/skywind3000/ECDICT).

## How it works

- `force-lookup.py` reads the touchpad's raw events (`ABS_PRESSURE`, `BTN_LEFT`) and compares
  the pressure against the pressure at the moment of the click.
  - above 1.25x the click pressure: "force-touch mode". The word under the pointer is found
    from a small screen grab (text-line and word-gap detection, no OCR) and marked.
  - above 2.2x (and at least 150 raw units more): commit. On release it double-clicks the word
    with `ydotool`, reads the primary selection and looks it up in a local sqlite database.
- `Service.qml` is the shell service plugin that starts the helper, draws the marker and the card and plays
  the sound.

## Requirements

- Omarchy 4.6+ on Hyprland (uses `hyprctl cursorpos`; the sound needs QtMultimedia)
- `grim`, `wl-clipboard`, `ydotool` (with `ydotoold` running), Python 3
- read access to the touchpad's `/dev/input/event*` node
- a touchpad that reports `ABS_PRESSURE`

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

- The definition appears after release; selecting text while the button is held does not work.
- The physical click still reaches the app, so a force press on a link follows it.
- English only. The word stays selected afterwards.
- Thresholds were calibrated on one touchpad and one finger.

## The touchpad motor

The second "click" at the deep point is a sound, because nothing found so far can fire this
touchpad's haptic motor safely. See [docs/sensel-touchpad-notes.md](docs/sensel-touchpad-notes.md).
The `Thunk` class and the udev rule are the leftover of one trick that does fire the motor but
leaves the button stuck; it is switched off (`THUNK_ENABLED = False`) and the rule is not needed.
