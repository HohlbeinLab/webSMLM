"""An RGB PNG encoder using only the standard library."""
import struct
import zlib


def encode(rgb):
    height, width = len(rgb), len(rgb[0])
    if not height or not width:
        raise ValueError("PNG requires a nonempty RGB image")
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = []
    for row in rgb:
        if len(row) != width or any(len(pixel) != 3 for pixel in row):
            raise ValueError("PNG requires rectangular RGB rows")
        rows.append(b"\0" + bytes(int(channel) for pixel in row for channel in pixel))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b""))
