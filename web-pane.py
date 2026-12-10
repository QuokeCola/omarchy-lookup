#!/usr/bin/env python3
"""A bare web page in a floating window, for the card's Search tab and link preview.
Usage: web-pane.py MONITOR X Y WIDTH HEIGHT URL      (X, Y relative to that monitor, logical px)

The shell cannot host a web view itself (QtWebEngine crashes Quickshell), so the card leaves a hole
and this window is placed over it with a Hyprland window rule. Service.qml starts it and kills it.
"""
import ctypes, re, signal, subprocess, sys

APP_ID = "force-lookup-web"

def main():
    monitor = sys.argv[1]
    x, y, w, h = (int(float(v)) for v in sys.argv[2:6])
    url = sys.argv[6]
    if not re.fullmatch(r"[\w.:-]+", monitor):
        sys.exit("web-pane: odd monitor name: %r" % monitor)
    if not url.lower().startswith(("http://", "https://")):
        sys.exit("web-pane: not a web address: %r" % url)
    ctypes.CDLL(None).prctl(1, signal.SIGTERM)          # PR_SET_PDEATHSIG: go away with the shell
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    rule = ("hl.window_rule({ name = '%s', match = { class = '^%s$' }, float = true, monitor = '%s', move = '%d %d', size = '%d %d', "
            "pin = true, no_initial_focus = true, border_size = 0, no_shadow = true, rounding = 0, no_anim = true, "
            "opacity = '1 1', ['hyprbars:no_bar'] = true })" % (APP_ID, APP_ID, monitor, x, y, w, h))
    r = subprocess.run(["hyprctl", "eval", rule], capture_output=True, text=True, timeout=2)
    if r.stdout.strip() != "ok":
        print("web-pane: window rule not accepted:", r.stdout.strip(), r.stderr.strip(), file=sys.stderr)

    import gi
    gi.require_version("Gdk", "3.0")
    gi.require_version("Gtk", "3.0")
    gi.require_version("WebKit2", "4.1")
    from gi.repository import Gdk, GLib, Gtk, WebKit2
    GLib.set_prgname(APP_ID)                            # becomes the Wayland app id the rule matches

    win = Gtk.Window(title="Force Lookup")
    win.set_decorated(False)
    win.set_default_size(w, h)
    ctx = WebKit2.WebContext.new_ephemeral()            # no cookies, cache or history kept between previews
    ctx.connect("download-started", lambda c, d: d.cancel())
    view = WebKit2.WebView.new_with_context(ctx)
    dark = Gdk.RGBA(); dark.parse("#1a1d21")            # the card's colour until the page paints
    view.set_background_color(dark)
    win.override_background_color(Gtk.StateFlags.NORMAL, dark)
    def same_view(v, action):                           # links that want a new window open here instead
        v.load_request(action.get_request())
        return None
    view.connect("create", same_view)
    view.load_uri(url)
    win.add(view)
    win.connect("destroy", Gtk.main_quit)
    win.show_all()
    Gtk.main()

if __name__ == "__main__":
    main()
