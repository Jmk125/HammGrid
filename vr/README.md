# HammGrid VR (prototype)

A separate app for the VR take-off room idea. It lives in this folder only and does
not touch the HammGrid server, `src/`, `public/` or `data/`.

Design notes: see the "VR take-off room: design concept" doc.

## Run it

```
cd vr
npm install
npm start
```

Then open http://localhost:8443 in a desktop browser. Drag to look around, wheel for
distance, shift+wheel for size.

## Getting a headset onto it

Browsers only allow VR on a secure connection: https, or `http://localhost`. Options
(none of these have been tried yet; this is step 1's real test):

1. **USB reverse port (no certificate).** Turn on developer mode for the Quest, plug
   it into the PC, and run `adb reverse tcp:8443 tcp:8443`. Then open
   `http://localhost:8443` in the headset browser. To the headset, localhost is now
   your PC.
2. **HTTPS over WiFi.** Make a certificate for the PC's address (the repo's
   `mkcert.exe` can do it) and start with:

   ```
   $env:VR_TLS_KEY="path\to\key.pem"; $env:VR_TLS_CERT="path\to\cert.pem"; npm start
   ```

   Then open `https://<pc-address>:8443` in the headset. If the headset's browser
   won't accept the certificate, use option 1.

Do not commit `.pem` files (the repo's `.gitignore` already skips them).

## PC mouse and keyboard (input relay)

The Quest browser does not pass a mouse or keyboard through during an immersive
session, so the PC sends its own. Open `https://localhost:8443/pad.html` on the PC
and keep it in front: mouse, clicks, wheel and keys go through the server to the
headset page. Needs the `ws` package (`npm install`). Anyone on your network who
opens that page can drive the headset, so only run it on a network you trust.

## Linking real HammGrid sheets

HammGrid must be running (`https://localhost:3010`). Once, from this folder:

```
node setup-hammgrid.js
```

It asks for the HammGrid address, username and password (hidden) and saves them to
`hammgrid.local.json` (gitignored). Restart the VR server. The room then shows the
first project's real sheets, with thumbnails in the Drawings list and the real
preview image when you open one. Without that file it shows the sample data.
Take-offs are still sample-only (not connected yet).

## Pages

- `/` step 1: one sheet with a text-size test chart
- `/room.html` step 2: the room prototype. Windows you can place, a nav bar that
  follows you, take-off panes that follow the drawing you look at, Desk and Wall
  layouts, Save. Sample data only.

What to try at home, and what is verified so far: see `TESTING.md`.

## Picking this up in a new Claude session

Design concept and decisions so far (private doc, needs the owner's Claude login):
https://claude.ai/artifact/5cjMxZ7SPd5zVMuY8cu5sH

Status: steps 1 and 2 are written and were only checked in a desktop browser.
Nothing has been tried in a headset. Test results go through `TESTING.md`. The
sample data in `charts.js` stands in for real HammGrid sheets and take-offs;
connecting to the real server (and PDF.js rendering of sheets) is not built yet.
Rules from the repo's `CLAUDE.md` still apply: keep changes inside `vr/` unless
asked, never touch `data/`, `.env` or the certs.

## What is here so far

- Step 1: one sheet floating in front of you with a built-in text-size test chart.
  Load your own image (a sheet preview) with the button, by dropping it on the
  page, or with `?img=URL`.
- In the headset the right stick adjusts distance (up/down) and size (left/right).
