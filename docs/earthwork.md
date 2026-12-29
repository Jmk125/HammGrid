# Earthwork (cut/fill) - design draft

Status: phases 1 and 2 built (experimental). Phase 2 = holes, pads, removals, new
sections, calculation (cut / fill / net, shrink and swell, removal and section
quantities) and the colored cut/fill drawing. Breaklines were moved out of phase 2
(not built yet). Next: the +/- grid and PDF export (phase 3), then existing and
proposed on different sheets (phase 4). The math is in public/js/earthworkCalc.js
and was checked against hand-calculated volumes (sloped planes, pads, removals,
sections, holes).

## Goal

Cut/fill take-off inside HammGrid, next to the other take-offs, replacing Kubla Cubed
for our jobs. Two things it has to beat or match:

- **Match its speed of contour entry.** Finish one contour, start the next one 1 ft up
  or down, with no setup in between.
- **Beat its reporting.** A colored cut/fill drawing **and** a +/- grid.

A 3D model is not needed for v1.

## Where it lives

- A collapsible **Earthwork** section in the sheet viewer's right pane, reorderable
  like the others (`public/js/paneOrder.js`).
- Its own per-user switch, `users.can_earthwork`, off by default, set on the Users
  page. Admins always have it, the same rule as `can_takeoff`.
- Labeled "Experimental" in the pane.

## Workflow

One **earthwork job** per estimate (a project can have several: options, phases).

1. **Limit of work:** draw the boundary. Nothing outside it is counted. Holes can be
   cut out of it (existing building to remain, for example).
2. **Existing surface:** contours, spot elevations, breaklines.
3. **Removals:** areas with a thickness (topsoil, asphalt, concrete).
4. **Proposed surface:** contours, spots, breaklines, and flat pads (draw the building
   footprint, type the pad elevation).
5. **New sections:** areas with a thickness (heavy and light duty pavement, walks,
   building slab and stone, topsoil respread).
6. **Calculate**, then review the totals, colored drawing and grid.

```
stripped subgrade = existing surface - removal thickness
finished subgrade = proposed surface - new section thickness
depth             = finished subgrade - stripped subgrade   (+ fill, - cut)
```

Sections are entered in inches, elevations in feet.

## Contour entry (the part that has to be right)

- Set once per job: interval (default 1 ft). Set once per surface: starting elevation
  and direction (up or down).
- Click points along the contour; Enter or double-click finishes that line. The
  elevation does NOT change on its own: a site can have several 1230 lines, so the
  tool stays armed at the same elevation and you keep drawing.
- When done with an elevation, press **Next** (or N) and type the new value, or just
  press the up/down arrow at any time while a tool is armed to step by the interval.
- Right-click the drawing while tracing for Stop (saves a line that already has enough
  points), Undo last point, or Cancel trace.
- Selecting a drawn line (click it when no tool is armed): change its elevation (box or
  up/down arrow), drag its points, double-click the line to add a point, double-click a
  point to remove it, Delete to remove the whole line.
- Undo last point. Keys to be picked so they don't collide with existing viewer
  shortcuts.
- The current elevation is shown large beside the cursor, and each finished contour is
  labeled with its value.
- Click any contour or spot later to change its elevation or drag its points.
- Existing and proposed have different colors, and either can be hidden.

## Phases: reusing another job

A new job (or the gear on an existing one) can copy items from other jobs in the
project, across all sheets. You pick where this job's existing and its proposed
come from (either surface of another job, so Phase 1 proposed can become Phase 2
existing), and optionally the limit of work and holes. Copies are independent.
Going from proposed to existing, a pad becomes a closed contour at its elevation
and new sections are left out. Only the surface you are working on is listed and
drawn (a checkbox shows the other one on the drawing).

## Export

"Export drawing..." under the results draws the chosen layers (existing,
proposed, limit, removal / section areas, colors, +/- grid at any spacing) onto a
copy of this sheet's PDF, plus an optional calculations box that you drag and
resize on the drawing first. The same step sets the grid number size. The viewer decides what to draw
(`buildExport` in earthwork.js); `pyproc/earthwork_export.py` draws it.

## Calculation

- Each surface is a triangulation of its contour points, spots and breaklines
  (constrained Delaunay, run in the browser).
- Volumes are computed by sampling a fine grid (about 1 ft, coarser on very large
  sites). At each sample: both elevations, minus whichever removal and section areas
  cover it. This avoids polygon-on-polygon clipping.
- Where proposed contours stop short of the limit of work, the proposed surface ties
  into existing at the boundary. A warning shows where it does this.
- Area inside the limit that has no existing elevation is highlighted and reported,
  never silently counted as zero.

Known weak spot: triangulating contours can leave false flat spots on ridges and in
swales. Spot elevations and breaklines fix them, and the colored preview shows them.

## Results

- **Totals:** cut, fill, net (CY), disturbed area.
- **Removals and new materials:** SF and CY per area type, listed separately.
- **Factors:** shrink for fill and swell for haul, editable per job. In-place and
  adjusted numbers both shown.
- **Colored drawing:** red = cut, blue = fill, darker = deeper, with a depth legend.
- **+/- grid:** spacing of choice (10, 25, 50 ft). Depth at each intersection, cut and
  fill CY in each cell. Optional existing and proposed elevations at intersections.
- **Export:** PDF with the colored grid over the drawing, plus a summary page.

## Data

New tables only, so nothing existing changes:

- `earthwork_jobs`: project, name, interval, factors, grid spacing, created_by.
- `earthwork_shapes`: job, sheet, kind (`limit`, `hole`, `contour`, `spot`,
  `breakline`, `pad`, `removal`, `section`), surface (`existing` or `proposed`),
  elevation, thickness, label, points (JSON, same coordinate space as take-off
  geometry).

Scale comes from the sheet's existing scale and scale zones.

## Build phases

Each one ends with something you can try.

1. Permission switch, pane section, job, limit of work, contour and spot entry. **Goal:
   confirm tracing feels as fast as Kubla Cubed before building more.**
2. Breaklines, pads, removals, sections, calculation, totals, colored drawing.
3. +/- grid and PDF export.
4. Existing and proposed on different sheets: line them up by picking two common
   points (shift, scale and rotation; the current overlay has no rotation).

Later, only if wanted: LandXML surface import, click-to-trace on vector PDFs, sending
results into a take-off item, 3D view, trench spoils, rock layers.

## Proving it

- Automated checks of the math on shapes with known answers (flat pad, sloped plane).
- Run 2 or 3 past jobs through both this and Kubla Cubed. It stays experimental, and
  is not used to bid, until cut and fill agree within a few percent or the difference
  is explained.

## Not in v1

Offline editing on iPad, share-link access to earthwork, 3D view.

## Open questions

1. Are existing and proposed contours usually on the same sheet? If not, phase 4 moves
   up.
2. (Decided) The elevation never steps automatically; see Contour entry.
3. (Decided) Grid: you pick the grid size, and the drawing shows the cut/fill +/- value
   at each intersection of the grid.
