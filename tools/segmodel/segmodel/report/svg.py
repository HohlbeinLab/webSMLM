"""Small inline SVG charts with escaped labels and theme-aware colours."""
import html
import math


def _svg(body, label):
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 260" role="img" aria-label="'
            + html.escape(str(label), quote=True) + '"><style>text{fill:currentColor;font:12px sans-serif}'
            '.axis{stroke:currentColor;fill:none}</style>' + body + '</svg>')


def _text(x, y, value, colour=None):
    style = '' if colour is None else f' style="fill:{colour}"'
    return f'<text x="{x}" y="{y}"{style}>{html.escape(str(value))}</text>'


def line(series, x_label, y_label):
    series = {name: [(float(x), float(y)) for x, y in points if x is not None and y is not None and math.isfinite(x) and math.isfinite(y)] for name, points in series.items()}
    points = [p for values in series.values() for p in values]
    if not points:
        return _svg(_text(40, 100, "not run: no finite points"), y_label)
    xs, ys = zip(*points)
    xmin, xmax, ymin, ymax = min(xs), max(xs), min(ys), max(ys)
    sx = lambda x: 55 + (x - xmin) / (xmax - xmin or 1) * 550
    sy = lambda y: 210 - (y - ymin) / (ymax - ymin or 1) * 160
    body = '<path class="axis" d="M55 40V210H610"/>' + _text(280, 250, x_label) + _text(5, 20, y_label)
    for index, (name, values) in enumerate(series.items()):
        colour = ("#149f79", "#dd7b26", "#9c70dc", "#258ac9")[index % 4]
        coords = " ".join(f"{sx(x):.2f},{sy(y):.2f}" for x, y in values)
        legend_x = 65 + index * 140
        body += f'<polyline points="{coords}" fill="none" stroke="{colour}" stroke-width="2"/>'
        body += f'<rect x="{legend_x}" y="25" width="12" height="12" fill="{colour}"/>' + _text(legend_x + 18, 35, name)
    for i in range(5):
        x, y = xmin + (xmax - xmin) * i / 4, ymin + (ymax - ymin) * i / 4
        body += _text(round(sx(x)), 228, f"{x:.3g}") + _text(0, round(sy(y)), f"{y:.3g}")
    return _svg(body, y_label)


def hist(values, bins, marks):
    values = [float(v) for v in values if v is not None and math.isfinite(v)]
    if not values:
        return _svg(_text(40, 100, "not run: no OOD scores"), "OOD scores")
    marked = [float(v) for v in marks.values() if v is not None and math.isfinite(v)]
    lo, hi = min(values + marked), max(values + marked)
    hi = hi if hi > lo else lo + 1
    counts = [0] * bins
    for value in values:
        counts[min(bins - 1, int((value - lo) / (hi - lo) * bins))] += 1
    body = '<path class="axis" d="M50 30V210H610"/>'
    for i, count in enumerate(counts):
        h = count / max(counts) * 170
        body += f'<rect x="{50 + i * 550 / bins:.2f}" y="{210 - h:.2f}" width="{550 / bins - 1:.2f}" height="{h:.2f}" fill="#258ac9"/>'
    for name, value in marks.items():
        if value is not None:
            x = 50 + (value - lo) / (hi - lo) * 550
            if 50 <= x <= 600:
                body += f'<path d="M{x:.2f} 30V210" stroke="#dd7b26" stroke-dasharray="4 3"/>' + _text(min(500, round(x)), 20, f"{name} {value:g}")
    body += _text(50, 240, f"{lo:.3g}") + _text(550, 240, f"{hi:.3g}")
    return _svg(body, "OOD scores and counts")


def heatmap(grid, xs, ys):
    body = _text(40, 20, "mAP (columns: foreground threshold; rows: h_min)")
    for j, row in enumerate(grid):
        body += _text(0, 60 + j * 160 / max(1, len(ys)), ys[j])
        for i, value in enumerate(row):
            x, y = 55 + i * 550 / max(1, len(xs)), 35 + j * 160 / max(1, len(ys))
            shade = 40 + round(150 * (value or 0))
            fill = "#808080" if value is None else f"rgb(25,{shade},120)"
            channels = (128, 128, 128) if value is None else (25, shade, 120)
            linear = [c / 255 / 12.92 if c / 255 <= .04045 else ((c / 255 + .055) / 1.055) ** 2.4 for c in channels]
            luminance = sum(w * c for w, c in zip((.2126, .7152, .0722), linear))
            colour = "#000000" if (luminance + .05) / .05 >= 1.05 / (luminance + .05) else "#ffffff"
            body += f'<rect x="{x}" y="{y}" width="{550 / max(1, len(xs))}" height="{160 / max(1, len(ys))}" fill="{fill}"/>'
            body += _text(x + 5, y + 20, "—" if value is None else f"{value:.3f}", colour)
    for i, value in enumerate(xs):
        body += _text(55 + i * 550 / max(1, len(xs)), 220, value)
    return _svg(body, "Post-processing validation grid")
