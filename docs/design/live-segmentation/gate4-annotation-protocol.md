# Outlining bacterial cells in brightfield images

Annotation rules version: v1

You outline every bacterial cell in the brightfield images in your folder (normally two), so that a
segmentation program can be measured against people. Your outlines are the reference: please follow the
rules below and work alone.

## What you receive and what you return

You receive one folder with `F01.tif` and `F01.png` (the first image; the TIFF holds the original values, the
PNG is the same image with its contrast stretched, for looking only), `F02.tif` and `F02.png` (the second),
this file (`PROTOCOL.md`) and `rois_to_labels.ijm` (a Fiji macro).

You return one folder of your own, with one label image per image, named exactly like the image: `F01.tif`,
`F02.tif`. Each label image is 16-bit, has the same width and height as the image, and holds 0 for the
background and one whole number per cell (1, 2, 3, ...: one number for all pixels of a cell, a different
number for every cell).

## How to do it in Fiji

1. Open `F01.tif` (File > Open) and zoom in until single cells are easy to see.
2. Draw one cell with the polygon or the freehand selection tool, then press T. The cell is added to the
   ROI Manager. Repeat for every cell. To redo one, select its entry in the ROI Manager, click Delete and draw
   it again. Save the ROIs now and then (ROI Manager > More > Save) in case Fiji closes.
3. With `F01.tif` still the active image, run `rois_to_labels.ijm` (Plugins > Macros > Run, then pick the
   file). A new 16-bit image appears.
4. Click the new image, then File > Save As > Tiff and save it as `F01.tif` in your own folder, not in the
   folder you received.
5. Check before you go on. In the new image choose Analyze > Measure: Max must equal the number of entries in
   the ROI Manager (tick "Min & max gray value" in Analyze > Set Measurements if Max is missing). Then open the
   saved file again: its title bar must say 16-bit and the same width and height as `F01.tif`.
6. Do the first image completely, with the check, before the second. Clear the ROI Manager, then repeat the
   steps for `F02.tif`.

Any other tool is fine if it produces the same label image.

## The rules

- A dividing cell counts as two cells once the constriction cuts at least 80 % across the cell's width;
  before that it is one cell.
- Label every cell that touches the image edge if at least 30 px of it is visible.
- Do not label debris or specks that are not cells.
- Label out-of-focus cells when you can follow their outline.
- The smallest object to label is 30 px (0.42 square micrometres at 119 nm per pixel).
- Where two cells touch, draw the boundary between them, so that every pixel belongs to one cell.

## How to work

- Work alone. Do not use any automatic segmentation (watershed, Cellpose, Omnipose, thresholding) to pre-draw
  cells.
- Do not look at any other outlines of these images, and do not discuss the images with the other annotator
  until both of you have returned your folders.
- Take the images in the order F01, F02, ...
- Budget about 2 to 4 hours for both images. A break is fine. The saved label image is the only thing that
  counts.
