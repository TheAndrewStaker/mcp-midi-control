"""Named Remote Screen steps for checking a project on an MPC that stays in standalone mode.

The screen half of the on-device loop (the file half is scripts/mpc-device-loop.ts). Each step is a fixed set of
taps followed by a screenshot; the caller READS the screenshot before running the next step. Nothing here decides
anything from pixels, so a step never continues past a screen it did not expect.

    python scripts/mpc_screen_steps.py --client <dir holding mpc_screen.py> --out <folder> <step> [<step> ...]

Steps (coordinates are the upright 1280x800 screen, MPC One G2, MPC OS 3.10.1):

    shot        screenshot only
    drawer      drag in the left-edge drawer (works from any screen): Browser, Track Mixer, Pad Mixer, Sounds, XYFX
    browser     drawer, then Browser. It reopens on the last folder with the last file still selected
    load        tap LOAD in the browser. An open project with unsaved changes raises a CAUTION dialog
    dont-save   answer that dialog with DON'T SAVE (SAVE PROJECT would write the unit's copy over a pushed file)
    cancel      answer a dialog with CANCEL
    mixer       drawer, then Track Mixer (PAN & VOLUME tab shows level, pan, mute per track)
    mixer-next  drag the mixer one page left (tracks 9-16, then returns, submixes, outputs)
    bar         pull down the top bar: sequence name and tempo
    bar-close   push the top bar back up

Never tap the icon at the top right of the pulled-down bar: it is ENTER CONTROLLER MODE.

The client's address, port and password come from its own .env; set MPC_ADDRESS to override the address.
Loading a project discards the open project's unsaved work, so only run `load` when the owner has agreed.
"""
import argparse
import sys
import time
from pathlib import Path

DRAWER = ("drag", 3, 400, 400, 400)
STEPS = {
    "shot": [],
    "drawer": [DRAWER],
    "browser": [DRAWER, ("tap", 115, 65)],
    "load": [("tap", 1172, 770)],
    "dont-save": [("tap", 745, 770), ("wait", 6)],
    "cancel": [("tap", 532, 770)],
    "mixer": [DRAWER, ("tap", 115, 225)],
    "mixer-next": [("drag", 1200, 450, 80, 450)],
    "bar": [("drag", 640, 4, 640, 400)],
    "bar-close": [("drag", 640, 320, 640, 2)],
}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--client", required=True, help="folder that holds mpc_screen.py")
    ap.add_argument("--out", required=True, help="folder for the screenshots")
    ap.add_argument("steps", nargs="+", choices=sorted(STEPS))
    args = ap.parse_args()
    sys.path.insert(0, str(Path(args.client).resolve()))
    from mpc_screen import Screen  # noqa: E402  (the maintainer's own client, outside this repo)

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    with Screen() as s:
        s.settle()
        for n, step in enumerate(args.steps, 1):
            for action in STEPS[step]:
                if action[0] == "tap":
                    s.settle(after=s.tap(action[1], action[2]))
                elif action[0] == "drag":
                    s.settle(after=s.drag(*action[1:], ms=400))
                else:
                    s.pump(action[1])
                    s.settle()
            path = out / f"{time.strftime('%H%M%S')}-{n}-{step}.png"
            s.shot(str(path))
            print(path)


if __name__ == "__main__":
    main()
