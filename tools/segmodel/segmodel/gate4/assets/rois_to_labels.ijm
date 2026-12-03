// Turns the cells in the ROI Manager into a label image: one integer per cell, 0 = background.
// 1. Open the field (for example F01.tif) and draw each cell with the polygon or freehand tool.
// 2. Press T after each cell to add it to the ROI Manager.
// 3. Run this macro with the field image still active.
// 4. Save the new image with File > Save As > Tiff, named like the field (F01.tif), in your own folder.
// Where two cells overlap, the one added later keeps the overlap.
title = getTitle();
w = getWidth();
h = getHeight();
n = roiManager("count");
if (n == 0) exit("The ROI Manager is empty: add the cells first.");
newImage("labels_" + title, "16-bit black", w, h, 1);
for (i = 0; i < n; i++) {
    roiManager("select", i);
    setColor(i + 1);
    fill();
}
run("Select None");
showMessage("Labels done", n + " cells drawn. Check: Analyze > Measure on the new image, Max must be " + n + ".");
