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

## What is here so far

- Step 1: one sheet floating in front of you with a built-in text-size test chart.
  Load your own image (a sheet preview) with the button, by dropping it on the
  page, or with `?img=URL`.
- In the headset the right stick adjusts distance (up/down) and size (left/right).
