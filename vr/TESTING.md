# Home test checklist (Quest 2)

Everything here uses made-up sample sheets, so no HammGrid data is involved.
Pages: `/` (step 1, readability) and `/room.html` (the room prototype).
Setup is in `README.md`. Write down what you see, even small things.

What was checked on a desktop browser only: windows render, the nav bar drives the
selected window, the drawing list opens a sheet, dragging by the title bar moves a
window, take-off panes switch to the drawing you look at, Save/Load works, no
console errors. **Nothing below has been tried in a headset.**

## 0. Getting in

- [ ] Can the Quest browser open the page? (USB `adb reverse`, or HTTPS over WiFi)
- [ ] Does the "Enter VR" button appear and work?
- [ ] Do you start out sitting in the middle of the layout, facing it?

## 1. Readability (page `/`)

- [ ] At about 1.5 m, which lines of the text ladder can you read? (60, 44, 32, 24, 18, 14, 11, 9 px)
- [ ] Is the middle of the sheet clearly sharper than the edges?
- [ ] Right stick up/down and left/right: does distance and size change?
- [ ] Load a real sheet preview image: is real drawing text readable?

## 2. Pointing and clicking (page `/room.html`)

- [ ] Do the controller rays show, and do they hit windows where you point?
- [ ] Trigger on a nav bar button: does it respond?
- [ ] **Mouse in the headset:** with your real mouse paired to the Quest, does the cursor move at all? (This is the big unknown. If not, tell me.)
- [ ] Does the cursor jump to the window you're looking at when you move the mouse?
- [ ] Does your keyboard do anything? (H hides the nav bar, N opens a new window)

## 3. Windows

- [ ] Grab a title bar with trigger (or mouse), then move your head or hand: does the window come along and not snap its centre to your aim?
- [ ] Grip button on the window body: does it grab?
- [ ] While holding, stick up/down and left/right: distance and size?
- [ ] Title bar buttons: `-` `+` resize, `Face` turns it toward you, `Follow` makes it follow you, `x` closes
- [ ] Open several windows with New. Do they land in comfortable, non-overlapping places?

## 4. Nav bar

- [ ] Does it follow you around at a comfortable height and distance? Too low, too close, too big?
- [ ] Hide (button) and bring back (the `=` button): does it work, and is the button easy to find?
- [ ] Select a window, then Drawings / Take-offs / Documents / Flags: does that window change?
- [ ] Is it obvious which window the bar is driving (blue edge)?

## 5. Drawings and take-offs

- [ ] Drawings list: open a sheet, Prev / Next, Back to list
- [ ] Look at one sheet, then another: do the take-off panes switch after a short pause? (amber edge and "ACTIVE" mark the sheet you're on)
- [ ] Does it switch when you don't want it to, e.g. while glancing around? Too slow or too quick?
- [ ] Quest 2 has no eye tracking, so "looking at" means head direction. Is that precise enough for two sheets side by side?

## 6. Layouts

- [ ] Desk and Wall presets: do they appear around you, at a good size?
- [ ] Move things around, press Save, close the browser, come back: is your layout restored?

## 7. Comfort and speed

- [ ] Does it run smoothly with the Wall layout (4 sheets, 2 take-off panes)? Any stutter?
- [ ] After 20 to 30 minutes, any eye strain, neck strain or nausea?
- [ ] What did you wish you could do that you couldn't?
