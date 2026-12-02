# Segmentation models

Learned cell-segmentation models for webSMLM. Load one with **Load model** (or drop it on **Load data**) in the
single-particle-tracking section, then pick it under **Segmentation method**. A model is one checksummed `.safetensors`
file; the app runs it with its own code and never executes anything from the file.

| File | What it segments | Size | sha256 |
|---|---|---|---|
| [`rod-bf-unet16-2.0.0.safetensors`](rod-bf-unet16-2.0.0.safetensors) | Rod-shaped bacteria in brightfield, 65 to 160 nm per pixel; U-Net, 1.96 M parameters; MIT licence | 4,047,232 bytes | `62c90a571a35c2699b370f2d61846cfba375fbf0b1dbc51ebc905abd5900b3f4` |

The model's header carries its name (`Rod bacteria BF candidate`), version, licence and the citations of the real training
data (DeepBacs, CC BY 4.0). Measured results, limits and what the out-of-range warning does and does not catch are in
[`docs/design/live-segmentation/release-prep-2.0.0.md`](../docs/design/live-segmentation/release-prep-2.0.0.md); the model file
format is described in [`docs/DOCUMENTATION.md`](../docs/DOCUMENTATION.md) ("Segmentation model file (contract 1)"). The same
file can be attached to a GitHub release; this copy is the one the repository ships.
