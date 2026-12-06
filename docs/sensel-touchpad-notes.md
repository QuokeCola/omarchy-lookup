# Sensel haptic touchpad on the Dell XPS 14 DA14260 (2C2F:0034)

Notes from trying to fire the haptic motor on demand from Linux. Short answer: not found.

## Identity

- HID `VEN_2C2F:00 2C2F:0034` on I2C, driver `hid-multitouch`. Vendor 2C2F is Sensel.
- Firmware signature `S3NS31`, register protocol 3, firmware 1.20, device id 0x34.
- Dell also ships this laptop with other touchpad suppliers (its firmware KB article for the
  model targets `VID_06CB`), so statements about "the DA14260 touchpad" may not apply.

## What the standard interface offers

The HID descriptor's haptics collection has only Intensity (feature report 11, 0-100).
There is no Auto Trigger, Manual Trigger or waveform list, so the kernel's `hid-haptic` does
not register force feedback and nothing can request a pulse through normal channels.

## Vendor register channel (report 9)

Same protocol as other Sensel laptop pads, documented by
[glutamatt/sensel-touchpad-linux](https://github.com/glutamatt/sensel-touchpad-linux) and
[ZH40s05/sensel-haptic-project](https://github.com/ZH40s05/sensel-haptic-project):

    report: [09, N, payload..., zero padding to 21 bytes]
    read:   [((reg & 0x3F00) >> 7) | 0x81, reg & 0xFF, size]
            -> [01, status, len_lo, len_hi, data..., sum(data) & 0xFF]
    write:  [((reg & 0x3F00) >> 7) | 0x01, reg & 0xFF, size, data..., sum(data) & 0xFF]
            -> [05, status]

| Register | Meaning | Value here |
|---|---|---|
| 0x0038 | click force, units of 2 g | 66 |
| 0x0090 | release force, units of 2 g | 47 |
| 0x006E | haptics enabled | 1 |
| 0x00AB | haptic intensity 0-100 | 50 |
| 0x0230 | save a register to flash (do not write casually) | |

A read-only sweep of 0x0000-0x3FFF found 265 populated registers, all below 0x0300
(unused addresses read 0x53). Only 0x0240 changes on its own. The first 512 bytes are in
`sensel-register-dump-2026-12-06.txt`. Reading registers quickly stops the pad from
reporting finger position while the reads run.

## Experiments during a held press

| Action | Result |
|---|---|
| raise click/release thresholds above the finger | no pulse, no button change |
| toggle haptics enable, change intensity | no pulse |
| start with a very high click threshold, lower it under the finger | one click, at that moment (moves the first click, gives no second) |
| switch HID input mode (feature report 4) to mouse and back | **motor clicks again**, but the firmware then holds the button for 2.5-5 s after release and drops its own release click. Not usable. |

Unknown registers were not written: the risk (bootloader entry, self-saving calibration,
actuator drive settings) was judged not worth it.
