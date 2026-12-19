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

## 8. Added after the first headset try

- [ ] Nav bar: grab the thin strip under its buttons (trigger), move it, let go. Does it stay there relative to you? Stick up/down and left/right while holding change distance and size. `Reset bar` puts it back.
- [ ] Passthrough button (nav bar, or P): does it show your room? Press again to go back.
- [ ] Take-offs: click an item in the Take-offs window, then trigger on the drawing. Count items (EA) are one click each; lines (LF) and areas (SF) are points, then `Finish` in the drawing's top strip. Are the points easy to place accurately? Do the green measured totals update in the Take-offs window?
- [ ] Scale used for the sample sheets is fixed at 1/8" = 1'-0".

## 9. PC mouse and keyboard (the relay)

On the PC, open `https://localhost:8443/pad.html` (accept the certificate warning once), and keep that tab open and in front. Then open `/room.html` in the headset. The pad page should say "Headset connected", and the nav bar should say "PC mouse/keyboard: on".

- [ ] Click the big box on the PC page to capture the mouse. F8 releases it (Esc now goes to the headset: it stops a take-off). The page goes fullscreen while captured.
- [ ] Look at a window in the headset and move the mouse. Does the cursor jump to the window you are looking at, then move smoothly?
- [ ] Is the speed right? Too fast or too slow? (Tell me and I will change it.)
- [ ] Left click presses buttons. Does it feel as good as the controller trigger?
- [ ] Switch a window to Drawings (list). Click the search box, then type on the PC keyboard. Does the list filter? Backspace works? Enter or Esc stops typing?
- [ ] Can you hold the PC mouse button on a title bar and drag a window around with your head?
- [ ] Wheel over a window resizes it, or changes distance while dragging.
- [ ] Is it usable while you look at the headset and type on a keyboard you cannot see? Can you touch-type?

## 10. Real take-offs and the mouse model

Needs HammGrid linked (README). Open a real sheet in a drawing window.

- [ ] **Which thing is the mouse steering?** Over the drawing the cursor is a green crosshair, the window frame turns green and the strip chip says `MOUSE: DRAWING`. Over the title bar (the `MOVE` handle) it is the round cursor and the chip says `MOUSE: WINDOW`. Hold `Alt` to steer the window from anywhere. Is that obvious enough?
- [ ] Wheel over the drawing zooms it at the cursor. Middle or right button drag (or left button when nothing is armed) pans it. Wheel over the title bar or with `Alt` resizes the window.
- [ ] Controllers: with the ray on a drawing, left stick pans, right stick up/down zooms. Trigger places points when an item is armed, pans when nothing is.
- [ ] `Set scale` (strip) opens the scale list. Pick one, it saves to HammGrid.
- [ ] Take-offs window: `+ New item`, click the name box, type, pick a type, `Create and start`.
- [ ] Count: click each one. Linear: two clicks. Perimeter and area: click points, Enter or click the last point again to finish. `A` then two clicks makes an arc. `B` / `P` box or points for areas. `Shift` snaps to 45 degrees. `Backspace` steps back, `Esc` cancels, `Ctrl+Z` undoes the last placed take-off.
- [ ] Open the same sheet in HammGrid on the PC. Do the take-offs line up and show the same quantities?
- [ ] How sharp is the drawing when you zoom in? (It is the 4000 px preview, so it will soften when zoomed a lot.)

## 11. HammGrid-style bar, pane and tools

- [ ] Window: hold the left button on `MOVE` (title bar) and drag to move it. Wheel while holding = nearer/farther. Up/Down arrows while holding = bigger/smaller.
- [ ] Bottom bar under a drawing: Start/Stop, Hide, Edit, Remove, Delete, Point-to-point/Box, Arc, Undo, Finish, `Lock axes`, `Snap to points`. Remove and Delete ask you to confirm in the bar.
- [ ] Take-offs window: four tool buttons (each starts a new item), From Template, From Existing, Search, Hide all, rows with play/stop, edit and eye.
- [ ] New item: name, type, colour, marker shape (count), and Advanced options (output formula, label, properties). The pane shows the formula result with the raw take-off in brackets, like HammGrid.
- [ ] Click a shape on the drawing (no drag) to select it: Continue, Subtract (area), Delete shape. Ctrl+Z / Ctrl+Y undo and redo placements, edits and deletes.
- [ ] Count items: `Spaced line` with a spacing like `10'` or `1'-3"`, optional Continuous and Count both ends.
- [ ] Not built yet: see the list at the end of section 13.

## 12. Flags and floating panes

- [ ] `Pop out` under a drawing (or `P` with the mouse over the drawing): click two opposite corners. A new window appears showing just that box, with its own pan and zoom. `Reset view` returns to the box. You can take off in it.
- [ ] `Flag` under a drawing (or `F`): click two corners. The Flags window opens the flag so you can add a description, comment and tags, and make it Private or Published. Save writes to HammGrid.
- [ ] Flags window: This sheet / All sheets, search, click a row to jump the drawing to the flag, pencil to edit. Clicking a flag on the drawing opens it.
- [ ] Do flags placed in VR show up in HammGrid on the PC, and the other way round?

## 13. Sharp zoom

- [ ] Zoom well into a drawing and stop moving for about half a second. Text and thin lines should sharpen (a high-resolution render of just the visible part is fetched from the VR server). Panning a little keeps the sharp area; panning past its edge falls back to the soft preview until the next sharp render arrives.
- [ ] Take-off shapes and flags stay lined up with the sharpened drawing.
## 14. Folders and multi-select

- [ ] Take-offs window: `New folder` (name, and which folder it goes inside). Folders show as collapsible rows with a pencil; items sit under their folder, nested folders are indented. Only folders that have items on this drawing show.
- [ ] Item edit form (pencil on an item) has a `Folder` button; click to cycle through folders. Moves the item in HammGrid.
- [ ] Folder pencil: rename, or delete (items move up one level) / delete with everything in it (asks first).
- [ ] Click a shape, then Shift+click others to add them (Shift+click a selected one removes it). `Delete N shapes` in the bar or the Delete key removes them all; Ctrl+Z brings them back together.
## 15. Omit and box-select

- [ ] Play an area item. The bar shows `Omit` next to Box. It opens a list in the Take-offs window: `All area take-offs` or tick specific area items, then Done. While on, the button reads `Omit: on`.
- [ ] Trace a new area overlapping the chosen ones: the overlap becomes holes and the status line says how many SF were omitted. Uses HammGrid's own clipping code, so it should match the PC. Omit turns off when you play a different item.
- [ ] Select a shape, then hold Shift and drag a rectangle: every shape touching the box is added to the selection (blue dashed box while dragging).
## 16. Assemblies

- [ ] Take-offs window > `Assemblies...`: lists the project's assemblies (the same ones as on the PC). `New assembly` makes one: name, then click each slot (Area, Top, Bottom, Left, Right edge) to cycle through the matching items (area item for Area, linear items for edges). Pencil edits, Delete asks twice. Deleting an assembly never touches items or shapes.
- [ ] Play an assembly (or click its row), then click two opposite corners on the drawing. One box places the area and all four edges on their linked items. Stays armed for more boxes; `Stop` in the bar or Esc ends it. Ctrl+Z undoes a whole box.
- [ ] Not built yet: editing scale zones, middle-mouse precision cursor, , PC-window mirror window.

## 17. PC screen window

- [ ] On the PC open `https://localhost:8443/pad.html` and press `Share screen / window to the headset`. Pick the whole screen or just the Excel window.
- [ ] In the headset, nav bar > `PC screen` opens a window showing it (a second press just selects the existing one). Make it bigger with `+` or the Up arrow while holding MOVE. Move, resize and Follow like any window.
- [ ] To type into Excel: press `F8` on the pad page (releases the VR mouse), click into Excel and work normally. You see your real cursor in the window. To get the VR mouse back, click the pad page and then its box. Typing into the PC screen window from the headset is not possible (a web page cannot drive the OS).
- [ ] Reload the headset page: the screen reappears by itself while the PC page is still sharing. `Stop sharing` (or ending the share from the browser bar) blanks the window.
- [ ] If the window stays on "No PC screen yet" with sharing on, Windows Firewall is probably blocking the browser's UDP: allow the browser on Private networks.
- [ ] Not built yet: audio, clipboard sharing, editing scale zones, middle-mouse precision cursor, .

## 18. Precision cursor

- [ ] Arm a take-off item (or a box tool), put the cursor in the drawing and HOLD the middle mouse button: the green crosshair turns red and the cursor moves at 20% speed, like HammGrid's hold-middle precision. Release and it speeds back up, staying where you left it. Left-click places a point while the cursor is slow.
- [ ] With nothing armed, middle-drag still pans the drawing.
- [ ] Not built yet: audio and clipboard sharing, editing scale zones, .

## 19. Environment look

- [ ] Outside passthrough the room has the HammGrid login-screen look: a light-blue grid on a blue floor that fades darker with distance into a dark-blue gradient sky with a faint glow low on one side. Major lines every 2.5 m, minor every 0.5 m. Passthrough still hides all of it.
- [ ] Check the grid is not distracting while reading drawings, and that the floor and horizon seam looks right on the headset.

## 20. Magnifier lens

- [ ] Hold `M` with the cursor over a drawing: a round blue-ringed 3x lens appears at the cursor with a red crosshair, showing the drawing under it (sharp tile when you are zoomed in). Release `M` and it goes. Works with any tool or none. It does not show take-off shapes, same as HammGrid.
- [ ] Combine with the precision cursor: hold `M` and the middle button together to place a point exactly.
- [ ] The desktop gaze-warp toggle moved from `M` to `G` (M is the lens now). Do not press `G` in the headset unless you mean it.
- [ ] Not built yet: audio and clipboard sharing, editing scale zones, .

## 21. PC control (flip the mouse and keyboard between the room and the PC)

A web page cannot move the Windows cursor, so this uses a small helper you start yourself.

- [ ] On the PC, double-click `vr\pc-control.bat` (a console window opens; closing it or Ctrl+C stops it). It prints `Connected to the VR server`. Keep the pad page and screen share going as before. The PC screen window's title then reads `mouse: room (click the screen = PC)`.
- [ ] In the headset, click on the PC screen window where you want to work (say a cell in Excel). The mouse and keyboard go to the PC and the PC cursor lands where you clicked in the picture (when you shared the whole screen; sharing a single window only hands over the mouse). Click once more with the real mouse to focus the cell, then type as normal. The title reads `mouse: PC (Ctrl+Alt+P = back to room)`.
- [ ] Press `Ctrl+Alt+P` on the keyboard: the pad page comes to the front and the mouse and keyboard steer the room again. Pressing it again flips to the PC (releasing the mouse where it was). F8 on the pad page also releases the mouse.
- [ ] Safety: the helper never clicks or types for you (its only keypress is F24, sent to the pad page), only accepts connections from this PC, and does nothing unless you started it.
- [ ] If the pad page does not come forward on Ctrl+Alt+P, check its tab title still contains "PC mouse and keyboard" and the browser window is not minimized to the tray. If the cursor lands in the wrong place, you probably shared a second monitor; it assumes the main one.
- [ ] Not built yet: audio and clipboard sharing, editing scale zones, flags on documents.

## 22. Assembly labels and templates

- [ ] Take-offs > `Assemblies...` > `New assembly` (or the pencil on one): each slot now has an editable label box (Area, Head, Sill, Left Jamb, Right Jamb by default; click the box, type) next to its linked-item button. Save keeps both. The assembly list shows the labels of the linked slots.
- [ ] New assembly > `Start from template: none (click to change)` cycles your saved templates and fills in their labels.
- [ ] `Assemblies...` > `Templates...`: list of templates (the same global ones as on the PC). `New template` (name plus the five labels), pencil to edit, Delete asks twice. Deleting a template does not change assemblies made from it.
- [ ] Not built yet: audio and clipboard sharing for the PC screen, editing scale zones, flags on documents.

## 23. Markups and photo pins

- [ ] Markups made on the PC (line, arrow, rectangle, cloud, text, photo pins) now show on the drawing in the headset. Yours that are private look slightly faded; published ones are solid.
- [ ] Take-offs > `Markups`: tool buttons Line, Arrow, Rectangle, Cloud, Big cloud, Text, Photo pin, a color row, and a list of the markups on the current sheet. Pick a tool, then click two points (line, arrow, rectangle, clouds), or for Text type the words in the box first and pick Text, then click where it goes. Photo pin: click the spot, then click the way the camera faces. The tool stays armed for more; Esc or `Stop` ends it. New markups are private to you.
- [ ] Click a markup on the drawing (nothing armed) to select it, or pick it in the list. `Publish` / `Make private` and `Delete` (asks twice) are at the bottom of the panel; the Delete key also works. Viewers can only make private markups.
- [ ] Click a photo pin on the drawing, or its row in the list: a Photo window opens with the pin's photos (Prev / Next). Red pins have no photo yet.
- [ ] Select several: Take-offs > Markups > `Select several`, click markups to add or remove them, then `Publish all`, `Make private`, `Delete all`.
- [ ] Text box tool: type the words, pick `Text box`, click two corners. Select a markup and drag its square handles (corners, line ends, photo direction) to reshape, or drag the body to move it. Color, `Thinner`/`Thicker`, text `Set text`, `Smaller`/`Bigger` edit it live.
- [ ] Links: dashed teal boxes on a drawing are sheet links (purple if a pinned detail). Click one to open that sheet; the `Return to ...` button in the drawing's top bar goes back. `Link to sheet` tool: drag a box, then pick the target drawing in the Take-offs window. `Links...` (bottom of Markups) lists them and deletes manual links.
- [ ] Documents window now lists the real project documents (folders, search). Click one: it opens in your Drawings window (Prev pg / Next pg, Revision button if it has several versions, Close document). Zoom/pan are as sharp as drawings. Photos and PDFs both work.
- [ ] Markups and flags work on documents (page-specific). Flags on documents show in the Flags window (All sheets) and Go to opens the document at that page. Take-offs are drawings-only.
- [ ] Markup to document: select a markup, Take-offs > Markups > `Link document...`; click the selected markup again to open the document (`Return` comes back). Unlink / Change... also there.
- [ ] Pinned details: Markups > Links... > `Pin detail` jumps to the linked sheet; click two corners around the part to keep. Then `Peek` shows the saved image, clicking the link opens the sheet at that spot, `Confirm` after a revision, `Unpin`.
- [ ] Not built yet: pasting one pin onto several links, hover-peek on the drawing (use Peek), editing scale zones, audio and clipboard sharing for the PC screen.

## 24. Esc, right-click stop, performance

- [ ] While the PC mouse is captured, Esc now reaches the room: with a take-off armed it cancels the current trace, and pressed again stops the take-off. (The pad page goes fullscreen while captured; F8 or Ctrl+Alt+P releases.)
- [ ] Right-click without dragging on a drawing does the same as Esc (cancel the trace, then stop the tool). Right-drag still pans.
- [ ] Nav bar `Perf` button shows fps, worst frame time, texture count and heap size. On Quest you want ~72 fps. Tell me the numbers if it flickers.
- [ ] Layered surfaces (drawing, take-offs overlay, video) are spread apart and the near plane is 10 cm, to stop the flicker that shimmering depth can cause.
- [ ] Only the last 6 drawings' big textures are kept; older ones are dropped and reloaded on demand.
- [ ] Zoomed-in sharp tiles are now mipmapped, so they stay smooth in the headset instead of turning aliased after a second.
- [ ] Moving a window with the PC mouse: hold the left button on the MOVE bar and move the mouse; the window swings around you (right = right, up = up). The wheel moves it in/out, Up/Down arrows resize. (Controllers and desktop mouse still move it by pointing.)
- [ ] PC screen window now says whether the PC is sharing but the video hasn't arrived (with the connection state) and has a `Reconnect` button. The pad page re-offers by itself every 8 s until connected, and the share is capped at 2560x1440 so the Quest can decode it.
- [ ] While dragging a window by MOVE: wheel = nearer/farther, Shift + wheel = smaller/bigger (Up/Down arrows still resize).
- [ ] Cursor over a drawing is a red dashed crosshair across the whole drawing on both axes (solid at the centre). Amber while the middle-button precision mode is held.
- [ ] Pad page has a Quality menu (Sharp 1440p / Balanced 1080p / Light 720p, default Balanced). The stream prefers H.264 (hardware decode on the Quest). If head tracking gets glitchy while sharing, drop to Light and compare with the `Perf` readout.

## 25. Remote control of the PC from the headset

Needs the NEW pc-control.bat (close the old window and double-click it again). It prints a 6-digit pairing code.

- [ ] In the headset, PC screen window: the strip under the title asks for the pairing code. Click the box, type the 6 digits on the PC keyboard, click `Pair`. A wrong code says so; 5 wrong codes lock it until you restart pc-control.bat.
- [ ] Share the whole screen (not one window), then `Turn on remote control`. The pc-control window says REMOTE CONTROL ON and the PC's own cursor stops responding to the mouse: the helper now carries your mouse and keyboard to the headset.
- [ ] With the headset cursor over the PC screen picture, the real Windows cursor follows, clicks, the wheel and typing work on the PC (try Excel). Move off the picture and the mouse works the room again (typing there goes to the room, not the PC). Held keys and buttons are released properly if you leave the picture.
- [ ] Never applied to Windows: the Win keys, Alt+Tab, Alt+F4, Alt+Esc, Ctrl+Esc.
- [ ] Stopping: the same button, Ctrl+Alt+P, or the emergency stop Ctrl+Alt+K (all return the PC's mouse and keyboard at once). It also stops by itself 3 seconds after the headset disappears, and if pc-control closes everything returns. Ctrl+Alt+Del always works.
- [ ] While remote control is on the pad page is not needed for the mouse and keyboard (the helper does it); the pad page says so.
- [ ] If the mouse does not move the room cursor at all in remote mode, press Ctrl+Alt+K and tell me: the raw mouse input may not be arriving (a fallback exists but is untested).

## 26. P / B, button picking with Space, hide windows, named layouts

- [ ] P and B (while an AREA take-off is playing): P = point-to-point, B = box. The bar buttons now say `Point-to-point (P)` and `Box (B)`. (Lines and counts only have point-to-point.)
- [ ] Space (not typing in a box): a yellow outline appears on a bottom-bar button of the active drawing. Arrow keys move it (Left/Right along the row, Up/Down between rows; Down past the last row goes to the nav bar, Up comes back). Enter presses the button, Space or Esc leaves. Clicking with the mouse also leaves.
- [ ] `Min` in a window's title bar hides it. `Restore` on the nav bar brings back the last hidden one (the count shows in brackets), in the exact spot it was.
- [ ] New `Layouts` window (nav bar): type a name, click Save to keep your current windows as a named layout. Load swaps your windows for that layout (hidden windows come back hidden), Delete asks twice. Also lists hidden windows with Restore / Restore all.
- [ ] The nav bar `Save` still keeps the start-up layout (what opens next time). Layouts remember window kind, position, size, which sheet, popped-out boxes and hidden state. They do not remember zoom/pan or an open document.
- [ ] The nav bar no longer has Follow and Close (both are in each window's title bar).
