"""Flow targets (spec 5.1, gate G1a): the Cellpose flow field from a label image, its gradient reading only each
instance's own heat. The reference is pure numpy, the batched version torch; the parity class (contact pixels left
out) needs Cellpose 4.2.1.1 in a scratch venv
(docs/superpowers/notes/cellpose-flows-verification.md) and skips without it."""
import importlib.util
import time
import unittest

import numpy as np
import torch

from segmodel.train import flows

CELLPOSE_PIN = "4.2.1.1"


def disc(h, w, cy, cx, r, label=1, into=None):
    lab = np.zeros((h, w), np.int32) if into is None else into
    yy, xx = np.mgrid[:h, :w]
    lab[(yy - cy) ** 2 + (xx - cx) ** 2 <= r * r] = label
    return lab


def plain_flows(lab, n_iter):
    """Test oracle: the spec 5.1 rule written out on whole 2-D arrays, independent of flows.py's indexing. `n_iter`
    Jacobi steps (+1 at every centre, then the mean of the same-instance 3x3), then the normalised central difference
    of the instance's own heat (a neighbour in another instance or the background reads 0)."""
    L = np.pad(lab, 1)
    T = np.zeros(L.shape)
    centres = [tuple(c + 1 for c in flows.mask_centre(*np.nonzero(lab == v))) for v in np.unique(lab) if v]
    for _ in range(n_iter):
        for c in centres:
            T[c] += 1
        S = sum(np.where(np.roll(L, (-dy, -dx), (0, 1)) == L, np.roll(T, (-dy, -dx), (0, 1)), 0)
                for dy in (-1, 0, 1) for dx in (-1, 0, 1))
        T = np.where(L != 0, S / 9, 0)
    own = lambda d, axis: np.where(np.roll(L, d, axis) == L, np.roll(T, d, axis), 0)
    gy, gx = own(-1, 0) - own(1, 0), own(-1, 1) - own(1, 1)
    n = 1e-60 + np.sqrt(gy ** 2 + gx ** 2)
    return (np.stack([gy / n, gx / n]) * (L != 0))[:, 1:-1, 1:-1]


def image_count(lab):
    """The image's diffusion count: the largest of its instances' own counts."""
    return max(flows.diffusion_iterations(*np.nonzero(lab == v)) for v in np.unique(lab) if v)


def contact_pixels(lab):
    """Instance pixels with a 4-neighbour (a gradient neighbour) in another instance."""
    P = np.pad(lab, 1)
    return (lab > 0) & np.any([(n > 0) & (n != lab) for n in (P[:-2, 1:-1], P[2:, 1:-1], P[1:-1, :-2], P[1:-1, 2:])], 0)


class FlowReference(unittest.TestCase):
    def test_disc_flows_point_to_centre_and_have_unit_norm(self):
        lab = disc(41, 41, 20, 20, 12)
        f = flows.masks_to_flows_ref(lab)
        self.assertEqual(f.shape, (2, 41, 41))
        self.assertEqual(f.dtype, np.float32)
        yy, xx = np.mgrid[:41, :41]
        inside = lab > 0
        r = np.hypot(yy - 20, xx - 20)
        sel = inside & (r >= 3)
        norm = np.hypot(f[0], f[1])
        self.assertTrue(np.all(np.abs(norm[sel] - 1) < 1e-3))
        toward = -((yy - 20) * f[0] + (xx - 20) * f[1]) / np.maximum(r, 1e-9)
        self.assertGreater(toward[sel].mean(), 0.97)
        self.assertTrue(np.all(f[:, ~inside] == 0))
        self.assertTrue(np.isfinite(f).all())

    def test_symmetric_instance_centre_is_exactly_zero(self):
        for r in range(2, 13):  # the gradient vanishes exactly; a float-rounding residue must not become a direction
            f = flows.masks_to_flows_ref(disc(41, 41, 20, 20, r))
            self.assertEqual(f[:, 20, 20].tolist(), [0.0, 0.0], r)

    def test_touching_discs_flow_apart_at_contact(self):
        lab = disc(30, 60, 15, 18, 10, 1)
        lab = disc(30, 60, 15, 40, 10, 2, into=lab)
        f = flows.masks_to_flows_ref(lab)
        # in cell 1 near the contact the flow points left (-x), in cell 2 right (+x)
        self.assertLess(f[1, 15, 27], 0)
        self.assertGreater(f[1, 15, 30], 0)

    def test_degenerate_instances_are_finite(self):
        lab = np.zeros((9, 9), np.int32)
        lab[4, 4] = 7                      # one pixel
        lab[0, :3] = 900001                # on the border, huge non-consecutive id
        f = flows.masks_to_flows_ref(lab)
        self.assertTrue(np.isfinite(f).all())
        self.assertEqual(float(np.abs(f[:, 4, 4]).sum()), 0.0)
        self.assertTrue(np.abs(f).max() <= 1.0 + 1e-6)

    def test_empty_labels(self):
        f = flows.masks_to_flows_ref(np.zeros((5, 5), np.int32))
        self.assertEqual(f.shape, (2, 5, 5))
        self.assertEqual(float(np.abs(f).sum()), 0.0)

    def test_centre_is_an_instance_pixel(self):
        ys = np.array([0, 0, 0, 1, 2, 2, 2]); xs = np.array([0, 1, 2, 0, 0, 1, 2])  # a "C" shape
        cy, cx = flows.mask_centre(ys, xs)
        self.assertIn((cy, cx), set(zip(ys.tolist(), xs.tolist())))

    def test_centre_and_iterations_follow_cellpose(self):
        # an "L": the rounded mean (1, 1) is outside; (0, 1) and (1, 0) tie, raster order takes (0, 1) (median: (0, 0))
        ys = np.array([0, 0, 0, 0, 0, 1, 2, 3, 4]); xs = np.array([0, 1, 2, 3, 4, 0, 0, 0, 0])
        self.assertEqual(flows.mask_centre(ys, xs), (0, 1))
        # the mean is rounded half-to-even in bounding-box coordinates: x 3.5 = 3 + 0.5 -> 3 + 0, not round(3.5) = 4
        self.assertEqual(flows.mask_centre(np.array([0, 0]), np.array([3, 4])), (0, 3))
        self.assertEqual(flows.diffusion_iterations(ys, xs), 2 * (5 + 5 + 2))
        self.assertEqual(flows.FLOW_TARGET_SCALE, 5.0)

    def test_iterations_do_not_overflow_small_coordinate_dtypes(self):
        c = np.array([0, 200], np.uint8)
        self.assertEqual(flows.diffusion_iterations(c, c), 2 * (201 + 201 + 2))


class CellposeRulesWithoutCellpose(unittest.TestCase):
    """The rules G1a settled, pinned in the kit venv too (AgainstCellpose skips without Cellpose), and the one rule
    that differs from Cellpose 4.2.1.1 on purpose: the gradient reads only the instance's own heat."""

    def test_one_iteration_count_per_image_from_its_largest_instance(self):
        lab = np.zeros((24, 40), np.int32)
        lab[2:12, 2:4] = lab[10:12, 2:10] = lab[2:12, 8:10] = 1  # a "U", own count 2 * (10 + 8 + 2) = 40
        lab[2:22, 16:38] = 2                                     # 20 x 22: the image's count 2 * (20 + 22 + 2) = 88
        f = flows.masks_to_flows_ref(lab)
        self.assertLess(np.abs(f - plain_flows(lab, 88)).max(), 1e-6)
        u = lab == 1
        alone = flows.masks_to_flows_ref(u.astype(np.int32))
        self.assertGreater(np.abs(f - alone)[:, u].max(), 1e-4)  # the U follows the large instance's count (1.0e-3)

    def test_contact_pixel_reads_only_its_own_heat(self):
        lab = np.zeros((11, 24), np.int32)
        lab[3:8, 2:8] = 1    # 5 x 6, touching instance 2 along its right column
        lab[2:9, 8:20] = 2   # 7 x 12: sets the image's count, 2 * (7 + 12 + 2) = 42
        f = flows.masks_to_flows_ref(lab)
        self.assertLess(np.abs(f - plain_flows(lab, 42)).max(), 1e-6)
        one = lab == 1       # instance 1 alone at the image's count: its neighbour changes none of its flows
        self.assertLess(np.abs(f - plain_flows(one.astype(np.int32), 42))[:, one].max(), 1e-6)
        # bit for bit when a third instance away from both fixes the count with or without the neighbour
        big = np.zeros((40, 40), np.int32)
        big[2:9, 2:8], big[2:9, 8:14], big[15:38, 2:38] = 1, 2, 3
        without = np.where(big == 2, 0, big)
        d = np.abs(flows.masks_to_flows_ref(big) - flows.masks_to_flows_ref(without))[:, big == 1]
        self.assertEqual(float(d.max()), 0.0)

    def test_matches_a_cellpose_golden_without_log(self):
        # cellpose 4.2.1.1 masks_to_flows_gpu(blob) at the blob's pixels in raster order (float64, 8 decimals);
        # log(1 + T) before the gradient would move them by up to 0.03
        blob = np.array([[0, 0, 0, 0, 0, 0, 0],
                         [0, 1, 1, 1, 0, 0, 0],
                         [0, 1, 1, 1, 1, 0, 0],
                         [0, 1, 1, 1, 1, 1, 0],
                         [0, 0, 1, 1, 0, 0, 0],
                         [0, 0, 0, 0, 0, 0, 0]], np.int32)
        dy = [0.46902670, 0.89366707, 0.81256791, 0.05373283, 0.17319697, 0.67030967, 0.57383269,
              -0.41871924, -0.73040835, -0.98230469, -0.71373790, 0.00000000, -0.92406437, -0.95040820]
        dx = [0.88318399, 0.44873062, -0.58286653, 0.99855535, 0.98488721, -0.74208150, -0.81897256,
              0.90811574, 0.68301072, -0.18728990, -0.70041289, -1.00000000, 0.38223689, -0.31100522]
        f = flows.masks_to_flows_ref(blob)
        ys, xs = np.nonzero(blob)
        self.assertLess(np.abs(f[0, ys, xs] - dy).max(), 1e-6)
        self.assertLess(np.abs(f[1, ys, xs] - dx).max(), 1e-6)

    def test_flows_stay_unit_where_the_heat_is_tiny(self):
        # along a 1-px line the heat falls ~8x per pixel, to ~1e-27 at this line's ends: a 1e-20 normaliser would shrink
        # the end flows, Cellpose's 1e-60 keeps them unit (4.2.1.1 gives exactly these)
        lab = np.zeros((3, 63), np.int32)
        lab[1, 1:62] = 1
        f = flows.masks_to_flows_ref(lab)
        self.assertEqual(f[:, 1, [1, 61]].tolist(), [[0.0, 0.0], [1.0, -1.0]])


def mixed_scenes():
    """Five 72 x 80 label images: four of 8 random discs each (overlaps, contacts, border cuts, the same ids in every
    image), and a 1-px line whose count (2 * (1 + 70 + 2)) exceeds theirs, so the other images must stop early."""
    rng = np.random.default_rng(11)
    labs = []
    for _ in range(4):
        lab = np.zeros((72, 80), np.int32)
        for k in range(1, 9):
            lab = disc(72, 80, int(rng.integers(0, 72)), int(rng.integers(0, 80)), int(rng.integers(1, 10)), k * 37, into=lab)
        labs.append(lab)
    line = np.zeros((72, 80), np.int32)
    line[30, 5:75] = 900001
    labs.append(line)
    return labs


class Batched(unittest.TestCase):
    """`flows_batch` computes the reference's rules in float64 in the reference's summation order: equal to it."""

    def test_batched_equals_reference(self):
        labs = mixed_scenes()
        got = flows.flows_batch(torch.from_numpy(np.stack(labs)))
        self.assertEqual((got.shape, got.dtype), ((5, 2, 72, 80), torch.float32))
        for b, lab in enumerate(labs):
            self.assertEqual(np.abs(got[b].numpy() - flows.masks_to_flows_ref(lab)).max(), 0.0, b)

    def test_batched_reads_only_own_heat_on_a_dense_colony(self):
        # rows of 5-px rods touching end to end and side by side: about 45 % of the pixels are contacts
        rng = np.random.default_rng(5)
        lab, k = np.zeros((60, 90), np.int32), 0
        for y in range(0, 60, 5):
            x = -int(rng.integers(0, 12))
            while x < 90:
                n, k = int(rng.integers(8, 24)), k + 1
                lab[y:y + 5, max(x, 0):x + n] = k
                x += n
        self.assertGreater(contact_pixels(lab).sum(), 0.4 * (lab > 0).sum())
        got = flows.flows_batch(torch.from_numpy(lab)[None])[0].numpy()
        self.assertEqual(np.abs(got - flows.masks_to_flows_ref(lab)).max(), 0.0)
        # the oracle sums the 3x3 unpaired, so at a symmetric rod's centre (0 here) it normalises a rounding residue
        centre = np.zeros(lab.shape, bool)
        for v in np.unique(lab)[1:]:
            centre[flows.mask_centre(*np.nonzero(lab == v))] = True
        keep = ~(centre & (got == 0).all(0))
        self.assertLess(np.abs(got - plain_flows(lab, image_count(lab)))[:, keep].max(), 1e-6)

    def test_cuda_equals_cpu_when_available(self):
        if not torch.cuda.is_available():
            self.skipTest("no CUDA device")
        batch = torch.from_numpy(np.stack(mixed_scenes()))
        got = flows.flows_batch(batch.cuda())
        self.assertEqual(got.device.type, "cuda")
        self.assertEqual(np.abs(got.cpu().numpy() - flows.flows_batch(batch).numpy()).max(), 0.0)

    def test_symmetric_instance_centre_is_exactly_zero(self):
        batch = torch.from_numpy(np.stack([disc(41, 41, 20, 20, r) for r in range(2, 13)]))
        self.assertEqual(flows.flows_batch(batch)[:, :, 20, 20].abs().max().item(), 0.0)

    def test_narrow_label_dtype(self):
        lab = np.zeros((3, 300), np.uint8)  # coordinates past 255 next to uint8 labels
        lab[1, 1:299] = 200
        got = flows.flows_batch(torch.from_numpy(lab)[None])[0].numpy()
        self.assertEqual(np.abs(got - flows.masks_to_flows_ref(lab)).max(), 0.0)

    def test_empty_batch_and_single_pixel(self):
        z = torch.zeros(2, 8, 8, dtype=torch.long)
        self.assertEqual(float(flows.flows_batch(z).abs().sum()), 0.0)
        z[0, 3, 3] = 5
        self.assertEqual(float(flows.flows_batch(z).abs().sum()), 0.0)  # one pixel: no gradient, exactly 0

    def test_speed_budget(self):
        if not torch.cuda.is_available():
            self.skipTest("no CUDA device")
        rng = np.random.default_rng(1)
        labs = []
        for _ in range(32):
            lab = np.zeros((256, 256), np.int32)
            for k in range(1, 120):
                lab = disc(256, 256, int(rng.integers(0, 256)), int(rng.integers(0, 256)), int(rng.integers(3, 8)), k, into=lab)
            labs.append(lab)
        batch = torch.from_numpy(np.stack(labs)).long().cuda()
        flows.flows_batch(batch); torch.cuda.synchronize()
        t = time.perf_counter(); flows.flows_batch(batch); torch.cuda.synchronize()
        self.assertLess(time.perf_counter() - t, 0.25, "flow targets must not dominate a training step (v1 runs ~12 steps/s)")


@unittest.skipUnless(importlib.util.find_spec("cellpose"),
                     f"cellpose not installed: uv pip install cellpose=={CELLPOSE_PIN} in a scratch venv "
                     "(docs/superpowers/notes/cellpose-flows-verification.md)")
class AgainstCellpose(unittest.TestCase):
    def test_matches_cellpose_masks_to_flows(self):
        import importlib.metadata
        import torch
        from cellpose import dynamics
        self.assertEqual(importlib.metadata.version("cellpose"), CELLPOSE_PIN, "G1a is pinned to this release")
        rng = np.random.default_rng(3)
        worst, at_contact, compared, contacts = 0.0, 0.0, 0, 0
        for _ in range(100):
            lab = np.zeros((64, 64), np.int32)
            for k in range(1, 6):
                lab = disc(64, 64, int(rng.integers(8, 56)), int(rng.integers(8, 56)), int(rng.integers(3, 9)), k, into=lab)
            # 4.2.1.1 has only masks_to_flows_gpu (any device; labels_to_flows calls it), and it needs consecutive ids:
            # labels_to_flows renumbers first, so does this test (a disc can be painted over completely)
            consecutive = np.unique(lab, return_inverse=True)[1].reshape(lab.shape)
            ref = dynamics.masks_to_flows_gpu(consecutive, device=torch.device("cpu"))[0]
            ours = flows.masks_to_flows_ref(lab)
            # an instance centre whose gradient vanishes exactly (a symmetric disc) is 0 here, while Cellpose normalises
            # its float-rounding residue to a unit vector in an arbitrary direction: that pixel alone is excused
            centre = np.zeros(lab.shape, bool)
            for v in np.unique(lab)[1:]:
                centre[flows.mask_centre(*np.nonzero(lab == v))] = True
            excused = centre & (ours == 0).all(axis=0)
            # a contact pixel's gradient reads only its own heat here, the touching instance's in 4.2.1.1 (spec 5.1)
            contact = contact_pixels(lab)
            keep = ~excused & ~contact
            d = np.abs(np.asarray(ref)[:2] - ours)
            worst = max(worst, float(d[:, keep].max()))
            at_contact = max(at_contact, float(d[:, contact].max(initial=0.0)))
            compared, contacts = compared + int(keep.sum()), contacts + int(contact.sum())
        print(f"\nG1a: max |difference| {worst:.3g} over {compared} compared pixels of 100 masks; {contacts} contact "
              f"pixels not compared (max difference there {at_contact:.2f}: the own-heat gradient)")
        self.assertLess(worst, 1e-4)
        self.assertGreater(at_contact, 0.1)   # the deliberate difference shows where it should, at contacts
