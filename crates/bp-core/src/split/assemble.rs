//! Splits a painted model into one-colour pieces that can always be put
//! together by hand: every piece has a straight way in and an order in which
//! nothing is in its way, so the kit is glued (or pinned) without forcing.
//!
//! The voxel split hands every inside point to its nearest colour, which on a
//! complex model gives joins that lock round each other: pieces that cannot
//! go in from any side. Here each colour becomes one of two things, both cut
//! from the model with exact booleans:
//!
//! - **A solid part cut off by a plane** where a colour's border is nearly
//!   flat (a leg, a head, a boot): the plane is the glue face, and the part
//!   goes on along its normal. The part is split again for the colours on it,
//!   with its own colour as the body.
//! - **An inlay**: a patch of colour seen whole from one direction `d` (every
//!   face turns towards `d` and nothing of the model hides it) is the model
//!   inside a prism with straight walls along `d`, as deep as asked and never
//!   deeper than the model allows. Its pocket in the body is the same prism
//!   grown by the clearance, so the inlay drops in along `-d`. Patches no
//!   direction sees whole are split by the way their faces turn until each
//!   part has one; what is left (a hidden fold) keeps the body's colour and is
//!   reported.
//!
//! Where two prisms meet, the one planned first keeps its whole prism and the
//! later one is cut back to clear it; the later one then goes in first. Every
//! piece slides within its own prism, which nothing put in before it enters,
//! so the order always works. The body is what is left.
//!
//! Needs a closed model; the caller solidifies an open one first.

use std::collections::{HashMap, HashSet};

use manifold_rust::linalg::Vec3 as MVec3;
use manifold_rust::manifold::Manifold;
use manifold_rust::types::{BooleanEngine, Error, MeshGL, OpType};
use rayon::prelude::*;

use super::shells::Painted;
use super::{Piece, PinJoin, Split};
use crate::bvh::{Bvh, TriSoup};
use crate::geom::{self, Vec3};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AssembleParams {
    /// How deep an inlay goes into the body, in mm.
    pub depth_mm: f32,
    /// Gap between an inlay and its pocket, all round and below, in mm.
    pub clearance_mm: f32,
    /// The thinnest wall left behind an inlay or round a socket, in mm.
    pub min_wall_mm: f32,
    /// Pieces smaller than this are left out (the body keeps a dent), in mm³.
    pub min_piece_mm3: f32,
    /// Colour of the body; `None` takes the colour with most area.
    pub core_slot: Option<u8>,
    /// Cut off whole parts at flat colour borders.
    pub plane_cuts: bool,
    /// Pins at the plane cuts; `None` leaves the joins to glue.
    pub pins: Option<super::PinParams>,
}

impl Default for AssembleParams {
    fn default() -> Self {
        Self {
            depth_mm: 2.5,
            clearance_mm: 0.15,
            min_wall_mm: 1.2,
            min_piece_mm3: 8.0,
            core_slot: None,
            plane_cuts: true,
            pins: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum AssembleError {
    /// The surface does not enclose a volume.
    Open,
    Empty,
}

/// What became of the painting, beyond the pieces themselves.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AssembleReport {
    /// Solid parts cut off at a flat colour border.
    pub plane_cuts: usize,
    pub inlays: usize,
    /// Painted area no direction could reach, left in the body's colour (slot, mm²).
    pub lost: Vec<(u8, f32)>,
    /// Pieces smaller than the least piece, left out, and their volume (mm³):
    /// mostly slivers where surfaces meet, but a large total means dents.
    pub crumbs: usize,
    pub crumbs_mm3: f32,
    /// The model was not closed: it was rebuilt from voxels this size (mm),
    /// so its outside follows the original to within about that.
    pub solidified: Option<f32>,
}

/// Faces of an inlay turned further than this from its direction are too
/// steep: their walls would be paper thin. cos 78°.
const MIN_COS: f32 = 0.2;
/// The prism's top stands this far out of the surface, so the boolean keeps
/// the model's own surface and never a sliver of the prism.
const LIFT: f32 = 0.6;
/// Shallowest inlay worth printing, in mm.
const MIN_DEPTH: f32 = 0.8;
/// How many plane cuts nest (part of a part of a part…), and how many one
/// solid takes.
const MAX_LEVELS: usize = 4;
const MAX_CUTS: usize = 24;

// ---------------------------------------------------------------------------- the surface

/// The model welded, with what every triangle is painted and what it touches.
struct Surface {
    pos: Vec<Vec3>,
    tris: Vec<[u32; 3]>,
    labels: Vec<u8>,
    normal: Vec<Vec3>,
    area: Vec<f32>,
    centroid: Vec<Vec3>,
    /// The triangle across each edge (k: from corner k to k+1).
    across: Vec<[u32; 3]>,
    soup: TriSoup,
    bvh: Bvh,
    /// Every edge between two colours.
    borders: Vec<(Vec3, Vec3)>,
}

const NONE: u32 = u32::MAX;

impl Surface {
    fn new(parts: &[Painted]) -> Self {
        let mut id: HashMap<[u32; 3], u32> = HashMap::new();
        let (mut pos, mut tris, mut labels) = (vec![], vec![], vec![]);
        for part in parts {
            let ids: Vec<u32> = part
                .positions
                .iter()
                .map(|p| {
                    *id.entry(p.map(f32::to_bits)).or_insert_with(|| {
                        pos.push(*p);
                        pos.len() as u32 - 1
                    })
                })
                .collect();
            for (t, &l) in part.tris.iter().zip(&part.labels) {
                let t = t.map(|v| ids[v as usize]);
                let c = t.map(|v| pos[v as usize]);
                if t[0] != t[1] && t[1] != t[2] && t[0] != t[2] && geom::area(&c) > 1e-9 {
                    tris.push(t);
                    labels.push(l);
                }
            }
        }
        let corners: Vec<[Vec3; 3]> = tris.iter().map(|t: &[u32; 3]| t.map(|v| pos[v as usize])).collect();
        let normal = corners
            .iter()
            .map(|c| geom::normalize(geom::cross(geom::sub(c[1], c[0]), geom::sub(c[2], c[0]))))
            .collect();
        let area = corners.iter().map(geom::area).collect();
        let centroid = corners.iter().map(|c| geom::scale(geom::add(geom::add(c[0], c[1]), c[2]), 1.0 / 3.0)).collect();
        let mut edge: HashMap<(u32, u32), u32> = HashMap::with_capacity(tris.len() * 3);
        for (i, t) in tris.iter().enumerate() {
            for k in 0..3 {
                edge.insert((t[k], t[(k + 1) % 3]), i as u32);
            }
        }
        let across: Vec<[u32; 3]> = tris
            .iter()
            .map(|t| std::array::from_fn(|k| edge.get(&(t[(k + 1) % 3], t[k])).copied().unwrap_or(NONE)))
            .collect();
        let mut soup = TriSoup::default();
        for (i, c) in corners.iter().enumerate() {
            soup.push(*c, 0, i as u32);
        }
        let bvh = Bvh::build(&soup);
        let mut borders = vec![];
        for (i, t) in tris.iter().enumerate() {
            for k in 0..3 {
                let u: u32 = across[i][k];
                if u != NONE && (u as usize) > i && labels[u as usize] != labels[i] {
                    borders.push((pos[t[k] as usize], pos[t[(k + 1) % 3] as usize]));
                }
            }
        }
        Self { pos, tris, labels, normal, area, centroid, across, soup, bvh, borders }
    }

    fn corners(&self, t: u32) -> [Vec3; 3] {
        self.tris[t as usize].map(|v| self.pos[v as usize])
    }

    /// Nothing of the model above `p` along `d`.
    fn open_above(&self, p: Vec3, d: Vec3) -> bool {
        let o = geom::add(p, geom::scale(d, 0.01));
        self.bvh.raycast(&self.soup, o, d).is_none_or(|h| h.t < 0.002)
    }

    /// How far the model goes below `p` along `-d`, until the first way out.
    fn thickness(&self, p: Vec3, d: Vec3) -> f32 {
        let down = geom::scale(d, -1.0);
        let o = geom::add(p, geom::scale(down, 0.01));
        self.bvh.raycast(&self.soup, o, down).map_or(f32::MAX, |h| h.t + 0.01)
    }
}

// ---------------------------------------------------------------------------- manifold glue

fn mv(p: Vec3) -> MVec3 {
    MVec3::new(p[0] as f64, p[1] as f64, p[2] as f64)
}

fn gl(pos: &[Vec3], tris: &[[u32; 3]], face_id: Vec<u32>) -> MeshGL {
    MeshGL {
        num_prop: 3,
        vert_properties: pos.iter().flatten().copied().collect(),
        tri_verts: tris.iter().flatten().copied().collect(),
        face_id,
        ..Default::default()
    }
}

fn solid(mesh: &MeshGL) -> Option<Manifold> {
    let m = Manifold::from_mesh_gl(mesh);
    if m.status() == Error::NoError && !m.is_empty() {
        return Some(m);
    }
    // Closed but not a manifold (an edge shared by four faces where the
    // surface pinches): the robust engine takes such a soup, and cutting it
    // to a box round itself gives a manifold back.
    let soup = Manifold::from_mesh_gl_robust(mesh);
    if soup.status() != Error::NoError || soup.is_empty() {
        return None;
    }
    let bb = soup.bounding_box();
    let pad = MVec3::new(1.0, 1.0, 1.0);
    let size = MVec3::new(bb.max.x - bb.min.x + 2.0, bb.max.y - bb.min.y + 2.0, bb.max.z - bb.min.z + 2.0);
    let cube = Manifold::cube(size, false).translate(MVec3::new(bb.min.x - pad.x, bb.min.y - pad.y, bb.min.z - pad.z));
    let m = soup.intersection_with_engine(&cube, BooleanEngine::Robust);
    // Only a true manifold will do for what follows.
    let m = Manifold::from_mesh_gl(&m.get_mesh_gl(0));
    (m.status() == Error::NoError && !m.is_empty() && m.volume() > 0.0).then_some(m)
}

fn ok(m: Manifold) -> Option<Manifold> {
    (m.status() == Error::NoError && !m.is_empty() && m.volume() > 1e-6).then_some(m)
}

/// A solid's mesh, each triangle with the model triangle it lies on, if any.
struct Mesh {
    pos: Vec<Vec3>,
    tris: Vec<[u32; 3]>,
    origin: Vec<u32>,
}

fn mesh_of(m: &Manifold, model_id: i32) -> Mesh {
    let g = m.get_mesh_gl(0);
    let stride = g.num_prop as usize;
    let pos = g.vert_properties.chunks_exact(stride).map(|v| [v[0], v[1], v[2]]).collect();
    let tris: Vec<[u32; 3]> = g.tri_verts.as_chunks::<3>().0.to_vec();
    let mut origin = vec![NONE; tris.len()];
    let runs = g.run_index.len().saturating_sub(1);
    for r in 0..runs {
        if g.run_original_id.get(r).copied() != Some(model_id as u32) {
            continue;
        }
        let (a, b) = (g.run_index[r] as usize / 3, g.run_index[r + 1] as usize / 3);
        for (t, o) in origin.iter_mut().enumerate().take(b).skip(a) {
            *o = g.face_id.get(t).copied().unwrap_or(NONE);
        }
    }
    Mesh { pos, tris, origin }
}

/// Unit vectors `u`, `w` across `d`.
fn across(d: Vec3) -> (Vec3, Vec3) {
    let a = if d[0].abs() < 0.9 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
    let u = geom::normalize(geom::cross(d, a));
    (u, geom::cross(d, u))
}

/// `m` grown by `c` across `d` (eight ways round) and below it: the pocket
/// round a prism along `d`, still a prism along `d`.
fn grown(m: &Manifold, d: Vec3, c: f32) -> Manifold {
    if c <= 0.0 {
        return m.clone();
    }
    let (u, w) = across(d);
    let mut copies = vec![m.clone(), m.translate(mv(geom::scale(d, -c)))];
    for k in 0..8 {
        let a = k as f32 * std::f32::consts::FRAC_PI_4;
        let off = geom::add(geom::scale(u, c * a.cos()), geom::scale(w, c * a.sin()));
        copies.push(m.translate(mv(off)));
    }
    Manifold::batch_boolean(&copies, OpType::Add)
}

/// A cylinder of radius `r` from `from` along unit `dir` for `len`.
fn rod(from: Vec3, dir: Vec3, len: f32, r: f32) -> Manifold {
    let theta = dir[2].clamp(-1.0, 1.0).acos().to_degrees() as f64;
    let phi = dir[1].atan2(dir[0]).to_degrees() as f64;
    Manifold::cylinder(len as f64, r as f64, r as f64, 32).rotate(0.0, theta, phi).translate(mv(from))
}

// ---------------------------------------------------------------------------- planning

/// Triangles joined across edges within `set`, and of one label.
fn components(s: &Surface, set: &HashSet<u32>, same_label: bool) -> Vec<Vec<u32>> {
    let mut seen: HashSet<u32> = HashSet::with_capacity(set.len());
    let mut out = vec![];
    let mut sorted: Vec<u32> = set.iter().copied().collect();
    sorted.sort_unstable();
    for &t0 in &sorted {
        if !seen.insert(t0) {
            continue;
        }
        let mut comp = vec![t0];
        let mut k = 0;
        while k < comp.len() {
            let t = comp[k];
            k += 1;
            for &u in &s.across[t as usize] {
                if u != NONE
                    && set.contains(&u)
                    && (!same_label || s.labels[u as usize] == s.labels[t as usize])
                    && seen.insert(u)
                {
                    comp.push(u);
                }
            }
        }
        out.push(comp);
    }
    out
}

/// Mean width of a patch, from its area and the length of its border
/// (exact for a long strip: area / length = width, and the border is twice the length).
fn width(s: &Surface, patch: &[u32]) -> f32 {
    let set: HashSet<u32> = patch.iter().copied().collect();
    let mut border = 0.0;
    for &t in patch {
        let tri = s.tris[t as usize];
        for k in 0..3 {
            let u = s.across[t as usize][k];
            if u == NONE || !set.contains(&u) {
                border += geom::len(geom::sub(s.pos[tri[(k + 1) % 3] as usize], s.pos[tri[k] as usize]));
            }
        }
    }
    2.0 * area_of(s, patch.iter().copied()) / border.max(1e-6)
}

/// A patch worth a piece of its own: wide enough to print as a wall and not a crumb.
fn printable(s: &Surface, patch: &[u32], p: &AssembleParams) -> bool {
    area_of(s, patch.iter().copied()) >= (2.0 * p.min_wall_mm).powi(2) && width(s, patch) >= p.min_wall_mm
}

/// Boundary loops of a patch: the vertices round each one, in order.
fn loops(s: &Surface, patch: &HashSet<u32>) -> Vec<Vec<u32>> {
    let mut next: HashMap<u32, u32> = HashMap::new();
    for &t in patch {
        let tri = s.tris[t as usize];
        for k in 0..3 {
            let u = s.across[t as usize][k];
            if u == NONE || !patch.contains(&u) {
                next.insert(tri[k], tri[(k + 1) % 3]);
            }
        }
    }
    let mut out = vec![];
    let mut done: HashSet<u32> = HashSet::new();
    let mut starts: Vec<u32> = next.keys().copied().collect();
    starts.sort_unstable();
    for s0 in starts {
        if done.contains(&s0) {
            continue;
        }
        let mut lp = vec![];
        let mut v = s0;
        while done.insert(v) {
            lp.push(v);
            match next.get(&v) {
                Some(&n) => v = n,
                None => break,
            }
        }
        if lp.len() >= 3 {
            out.push(lp);
        }
    }
    out
}

/// Normal of the best plane through `pts` and their centre, with the
/// farthest point's distance from it.
fn plane_fit(pts: &[Vec3]) -> (Vec3, Vec3, f32) {
    let n = pts.len().max(1) as f32;
    let c = pts.iter().fold([0.0; 3], |a, p| geom::add(a, *p)).map(|x| x / n);
    let mut m = [[0.0f64; 3]; 3];
    for p in pts {
        let d = geom::sub(*p, c);
        for i in 0..3 {
            for j in 0..3 {
                m[i][j] += (d[i] * d[j]) as f64;
            }
        }
    }
    // The smallest eigenvector: power iteration on (trace·I − M).
    let tr = m[0][0] + m[1][1] + m[2][2] + 1e-9;
    let mut v = [0.577f64, 0.577, 0.577];
    for it in 0..100 {
        let w: [f64; 3] = std::array::from_fn(|i| tr * v[i] - (0..3).map(|j| m[i][j] * v[j]).sum::<f64>());
        let l = (w[0] * w[0] + w[1] * w[1] + w[2] * w[2]).sqrt().max(1e-30);
        v = w.map(|x| x / l);
        if it == 0 {
            // A start too close to the answer's opposite is fine; nudge off a
            // perfectly symmetric start.
            v[0] += 1e-3;
        }
    }
    let nrm = geom::normalize([v[0] as f32, v[1] as f32, v[2] as f32]);
    let err = pts.iter().map(|p| geom::dot(geom::sub(*p, c), nrm).abs()).fold(0.0, f32::max);
    (nrm, c, err)
}

/// The direction that turns all of `tris` towards it best: start from their
/// mean normal and climb on the worst face.
fn best_direction(s: &Surface, tris: &[u32]) -> (Vec3, f32) {
    let mean = tris.iter().fold([0.0; 3], |a, &t| geom::add(a, geom::scale(s.normal[t as usize], s.area[t as usize])));
    let mut d = geom::normalize(mean);
    if !d.iter().all(|x| x.is_finite()) || geom::len(d) < 0.5 {
        d = s.normal[tris[0] as usize];
    }
    let worst = |d: Vec3| tris.iter().map(|&t| geom::dot(s.normal[t as usize], d)).fold(f32::MAX, f32::min);
    let mut best = worst(d);
    let mut step = 0.35f32;
    while step > 0.01 {
        let (u, w) = across(d);
        let mut moved = false;
        for k in 0..8 {
            let a = k as f32 * std::f32::consts::FRAC_PI_4;
            let c = geom::normalize(geom::add(
                d,
                geom::add(geom::scale(u, step * a.cos()), geom::scale(w, step * a.sin())),
            ));
            let v = worst(c);
            if v > best + 1e-5 {
                (best, d, moved) = (v, c, true);
            }
        }
        if !moved {
            step *= 0.5;
        }
    }
    (d, best)
}

/// Faces of `tris` that `d` does not reach: turned too far away, or hidden
/// behind the model.
fn unreached(s: &Surface, tris: &[u32], d: Vec3) -> Vec<u32> {
    tris.par_iter()
        .copied()
        .filter(|&t| {
            if geom::dot(s.normal[t as usize], d) < MIN_COS {
                return true;
            }
            let c = s.corners(t);
            let m = s.centroid[t as usize];
            // The centre, the corners and the middle of each edge: a border
            // tucked under a bulge (a leg over a belly) shows only there.
            let pull = |p: Vec3| geom::add(geom::scale(p, 0.99), geom::scale(m, 0.01));
            !std::iter::once(m)
                .chain(c.iter().map(|&p| pull(p)))
                .chain((0..3).map(|k| pull(geom::scale(geom::add(c[k], c[(k + 1) % 3]), 0.5))))
                .all(|p| s.open_above(p, d))
        })
        .collect()
}

/// Splits `tris` into patches whose faces turn within `theta` of each other.
fn cone_clusters(s: &Surface, tris: &[u32], cos_theta: f32) -> Vec<Vec<u32>> {
    let set: HashSet<u32> = tris.iter().copied().collect();
    let mut taken: HashSet<u32> = HashSet::with_capacity(tris.len());
    let mut by_area = tris.to_vec();
    by_area.sort_by(|&a, &b| s.area[b as usize].total_cmp(&s.area[a as usize]).then(a.cmp(&b)));
    let mut out = vec![];
    for &seed in &by_area {
        if taken.contains(&seed) {
            continue;
        }
        taken.insert(seed);
        let mut sum = geom::scale(s.normal[seed as usize], s.area[seed as usize]);
        let mut comp = vec![seed];
        let mut k = 0;
        while k < comp.len() {
            let t = comp[k];
            k += 1;
            let mean = geom::normalize(sum);
            for &u in &s.across[t as usize] {
                if u != NONE
                    && set.contains(&u)
                    && !taken.contains(&u)
                    && geom::dot(s.normal[u as usize], mean) >= cos_theta
                {
                    taken.insert(u);
                    sum = geom::add(sum, geom::scale(s.normal[u as usize], s.area[u as usize]));
                    comp.push(u);
                }
            }
        }
        out.push(comp);
    }
    out
}

/// Patches of `tris`, each with a direction that reaches all of it; the
/// faces no direction reaches go to `lost`. Patches that one direction does
/// not reach are split by the way their faces turn, more finely each time.
fn plan_patch(
    s: &Surface,
    tris: Vec<u32>,
    cos_theta: f32,
    level: usize,
    out: &mut Vec<(Vec<u32>, Vec3)>,
    lost: &mut Vec<u32>,
) {
    let (d, _) = best_direction(s, &tris);
    let bad = unreached(s, &tris, d);
    if bad.is_empty() {
        out.push((tris, d));
        return;
    }
    if level >= 6 || tris.len() == 1 {
        // As fine as it goes: keep what this direction reaches, if it holds together.
        let bad: HashSet<u32> = bad.into_iter().collect();
        let good: HashSet<u32> = tris.iter().copied().filter(|t| !bad.contains(t)).collect();
        for part in components(s, &good, false) {
            if unreached(s, &part, d).is_empty() {
                out.push((part, d));
            } else {
                lost.extend(part);
            }
        }
        lost.extend(bad);
        return;
    }
    let finer = (cos_theta.clamp(-1.0, 1.0).acos() * 0.7).cos();
    let clusters = cone_clusters(s, &tris, cos_theta);
    if clusters.len() == 1 {
        plan_patch(s, tris, finer, level + 1, out, lost);
    } else {
        for c in clusters {
            plan_patch(s, c, finer, level + 1, out, lost);
        }
    }
}

/// The prism of a patch along `d`, and its pocket. The prism is the patch
/// lifted by `LIFT` on top, the same surface sunk by the depth the model
/// allows at each corner below, and straight walls along `d` round its
/// border. The pocket is the same with its border pushed out by the
/// clearance across `d` and its floor sunk by it: still a prism along `d`, so
/// the inlay slides in.
fn prisms(s: &Surface, tris: &[u32], d: Vec3, p: &AssembleParams) -> Option<(Manifold, Manifold)> {
    let set: HashSet<u32> = tris.iter().copied().collect();
    let mut local: HashMap<u32, u32> = HashMap::new();
    let mut verts: Vec<u32> = vec![];
    for &t in tris {
        for v in s.tris[t as usize] {
            local.entry(v).or_insert_with(|| {
                verts.push(v);
                verts.len() as u32 - 1
            });
        }
    }
    let n = verts.len() as u32;
    let depth: Vec<f32> = verts
        .par_iter()
        .map(|&v| {
            let q = s.pos[v as usize];
            let thick = s.thickness(q, d);
            let room = thick - p.min_wall_mm;
            if room >= MIN_DEPTH {
                room.min(p.depth_mm)
            } else {
                // Too thin to leave a wall behind: the inlay goes right through.
                thick + LIFT
            }
        })
        .collect();
    let mut faces = Vec::with_capacity(tris.len() * 2 + 64);
    // Outward across `d` at each border corner, summed over its border edges,
    // and how many edges meet there.
    let mut out_dir = vec![[0.0f32; 3]; verts.len()];
    let mut meet = vec![0u8; verts.len()];
    for &t in tris {
        let l = s.tris[t as usize].map(|v| local[&v]);
        faces.push(l);
        faces.push([l[0] + n, l[2] + n, l[1] + n]);
        for k in 0..3 {
            let u = s.across[t as usize][k];
            if u == NONE || !set.contains(&u) {
                let (a, b) = (l[k], l[(k + 1) % 3]);
                faces.push([a, a + n, b + n]);
                faces.push([a, b + n, b]);
                let edge = geom::sub(s.pos[verts[b as usize] as usize], s.pos[verts[a as usize] as usize]);
                let o = geom::normalize(geom::cross(edge, d));
                for x in [a, b] {
                    out_dir[x as usize] = geom::add(out_dir[x as usize], o);
                    meet[x as usize] = meet[x as usize].saturating_add(1);
                }
            }
        }
    }
    let build = |grow: f32| -> Option<Manifold> {
        let mut pos = Vec::with_capacity(verts.len() * 2);
        let shift: Vec<Vec3> = out_dir
            .iter()
            .zip(&meet)
            .map(|(&o, &k)| {
                let l = geom::len(o);
                // A hairpin or a corner where the patch touches itself has no
                // clear outward way: it stays put rather than move inward.
                if grow <= 0.0 || k != 2 || l < 0.5 {
                    return [0.0; 3];
                }
                // Two edges meeting at an angle: a mitre, capped so sharp
                // corners do not shoot out.
                let unit = geom::scale(o, 1.0 / l);
                let mitre = (l * 0.5).clamp(0.35, 1.0);
                geom::scale(unit, grow / mitre)
            })
            .collect();
        for (k, &v) in verts.iter().enumerate() {
            pos.push(geom::add(geom::add(s.pos[v as usize], geom::scale(d, LIFT)), shift[k]));
        }
        for (k, &v) in verts.iter().enumerate() {
            pos.push(geom::add(geom::sub(s.pos[v as usize], geom::scale(d, depth[k] + grow)), shift[k]));
        }
        let m = Manifold::from_mesh_gl(&gl(&pos, &faces, vec![]));
        (m.status() == Error::NoError && !m.is_empty() && m.volume() > 0.0).then_some(m)
    };
    let prism = build(0.0)?;
    // Pushing the border out can fold it where it nearly touches itself;
    // the prism moved round its border then makes the pocket. Where a ragged
    // border's corner has edges facing every way, its push has no clear
    // direction and the pocket can fall short of the prism there: joined with
    // the prism, the pocket always holds it (with less clearance at that corner).
    let holds = |g: &Manifold| prism.difference(g).volume() < 1e-3;
    let pocket = build(p.clearance_mm)
        .and_then(|g| if holds(&g) { Some(g) } else { ok(g.union(&prism)) })
        .or_else(|| ok(grown(&prism, d, p.clearance_mm)))?;
    Some((prism, pocket))
}

/// The union of `all`, halving in parallel rather than one after another.
fn union_all(mut all: Vec<Manifold>) -> Manifold {
    match all.len() {
        0 => Manifold::empty(),
        1 => all.pop().unwrap_or_else(Manifold::empty),
        n => {
            let right = all.split_off(n / 2);
            let (a, b) = rayon::join(|| union_all(all), || union_all(right));
            a.union(&b)
        }
    }
}

// ---------------------------------------------------------------------------- building

struct Built {
    slot: u8,
    solid: Manifold,
    /// The way it moves to go in; `None` for the first piece.
    insert: Option<Vec3>,
    /// Pieces (by index in the output) that must be in place first.
    after: Vec<usize>,
    /// Pieces it is joined to, with the area, in mm².
    joins: Vec<(usize, f32)>,
}

struct Ctx<'a> {
    s: &'a Surface,
    p: AssembleParams,
    model_id: i32,
    built: Vec<Built>,
    pins: Vec<PinJoin>,
    report: AssembleReport,
}

/// The model triangles on `m`'s surface.
fn faces_on(m: &Manifold, model_id: i32) -> HashSet<u32> {
    mesh_of(m, model_id).origin.into_iter().filter(|&o| o != NONE).collect()
}

fn area_of(s: &Surface, tris: impl IntoIterator<Item = u32>) -> f32 {
    tris.into_iter().map(|t| s.area[t as usize]).sum()
}

/// The colour with most area on `faces`.
fn main_colour(s: &Surface, faces: &HashSet<u32>) -> u8 {
    let mut a = [0.0f32; 256];
    for &t in faces {
        a[s.labels[t as usize] as usize] += s.area[t as usize];
    }
    (0..256).max_by(|&x, &y| a[x].total_cmp(&a[y])).unwrap_or(0) as u8
}

/// A part of `m` on the far side of a flat border of `patch`, if there is a
/// clean one: (the part, what is left, the plane's normal pointing into the
/// part, a point on the plane).
fn cut_off(ctx: &Ctx, m: &Manifold, patch: &[u32], colour: u8) -> Option<(Manifold, Manifold, Vec3, Vec3)> {
    let s = ctx.s;
    let set: HashSet<u32> = patch.iter().copied().collect();
    let patch_area = area_of(s, patch.iter().copied());
    let borders: Vec<(Vec<u32>, Vec<Vec3>)> =
        loops(s, &set).into_iter().map(|lp| (lp.clone(), lp.iter().map(|&v| s.pos[v as usize]).collect())).collect();
    // Every border edge of the patch: loops traced through corners where the
    // patch touches itself can come out broken, the edges cannot.
    let mut edges: Vec<(Vec3, Vec3)> = vec![];
    for &t in patch {
        let tri = s.tris[t as usize];
        for k in 0..3 {
            let u = s.across[t as usize][k];
            if u == NONE || !set.contains(&u) {
                edges.push((s.pos[tri[k] as usize], s.pos[tri[(k + 1) % 3] as usize]));
            }
        }
    }
    let near_plane =
        |list: &[(Vec3, Vec3)], n: Vec3, c: Vec3, tol: f32, (u, w): (Vec3, Vec3)| -> Vec<([f32; 2], [f32; 2])> {
            let flat = |p: Vec3| [geom::dot(p, u), geom::dot(p, w)];
            list.iter()
                .filter(|(a, b)| {
                    geom::dot(geom::sub(*a, c), n).abs() <= tol && geom::dot(geom::sub(*b, c), n).abs() <= tol
                })
                .map(|&(a, b)| (flat(a), flat(b)))
                .collect()
        };
    let mut best: Option<(f32, Manifold, Manifold, Vec3, Vec3)> = None;
    let mut tried: Vec<(Vec3, f32)> = vec![];
    for (lp, pts) in &borders {
        let (mut n, c, err) = plane_fit(pts);
        let size = pts.iter().map(|p| geom::len(geom::sub(*p, c))).fold(0.0, f32::max) * 2.0;
        if size < 4.0 || err > (0.06 * size).clamp(0.4, 3.0) {
            continue;
        }
        let tol = (0.08 * size).max(1.0);
        // The patch's side of the plane, from its faces along this border:
        // a patch with several borders (a head and two hands) lies on both
        // sides of any one of them.
        // Faces right on a ragged border fall either side; those clear of
        // it and not far along the patch say which side it is on.
        let _ = lp;
        let side: f32 = patch
            .iter()
            .map(|&t| (s.centroid[t as usize], s.area[t as usize]))
            .filter(|(p, _)| geom::len(geom::sub(*p, c)) < size)
            .map(|(p, a)| {
                let h = geom::dot(geom::sub(p, c), n);
                if h.abs() < tol * 0.5 {
                    0.0
                } else {
                    h.signum() * a
                }
            })
            .sum();
        if side < 0.0 {
            n = geom::scale(n, -1.0);
        }
        // The same plane from another border of the group: done already.
        let off = geom::dot(n, c);
        if tried.iter().any(|&(m, o)| geom::dot(m, n) > 0.999 && (o - off).abs() < tol) {
            continue;
        }
        tried.push((n, off));
        // The patch's border on this plane: this loop and any other on it
        // (a band painted round a figure meets the neck and both arms at once).
        let (u, w) = across(n);
        let flat = |p: Vec3| [geom::dot(p, u), geom::dot(p, w)];
        let segs = near_plane(&edges, n, c, tol, (u, w));
        // Near the loop the plane may also cross other patches' borders (a
        // band at shoulder height meets the arms too): those are cuts along a
        // colour border as well.
        let any_border = near_plane(&s.borders, n, c, tol, (u, w));
        if !plane_hugs_loop(s, &any_border, (u, w), n, c, size * 0.5, tol) {
            continue;
        }
        let half = m.trim_by_plane(mv(n), off as f64);
        if half.status() != Error::NoError || half.is_empty() {
            continue;
        }
        for part in half.decompose() {
            let mesh = mesh_of(&part, ctx.model_id);
            let faces: HashSet<u32> = mesh.origin.iter().copied().filter(|&o| o != NONE).collect();
            // The part has to hold the patch along this border, not just
            // touch it (each hand of a head-and-hands patch is a part).
            let mine = area_of(s, faces.iter().copied().filter(|t| set.contains(t)));
            if mine < 0.05 * patch_area {
                continue;
            }
            // Mostly this colour, so the part is worth printing in it.
            let total = area_of(s, faces.iter().copied());
            let same = area_of(s, faces.iter().copied().filter(|&t| s.labels[t as usize] == colour));
            if same < 0.5 * total {
                continue;
            }
            // The new face must be bounded by this border, not a slice through
            // some other part: every edge round it lies on the patch's border.
            let clean = cap_edges(&mesh).iter().all(|&(a, b)| {
                let mid = geom::scale(geom::add(a, b), 0.5);
                segment_distance(&segs, flat(mid)) <= tol
            });
            if !clean {
                continue;
            }
            let rest = m.difference(&part);
            let Some(rest) = ok(rest) else { continue };
            // The part has to come off straight along the normal: nothing of
            // the rest (another leg, a tail curling under) in its way.
            if !comes_off(&part, &rest, n) {
                continue;
            }
            let score = same / total.max(1e-6);
            if best.as_ref().is_none_or(|b| score > b.0) {
                best = Some((score, part, rest, n, c));
            }
        }
    }
    best.map(|(_, a, b, n, c)| (a, b, n, c))
}

/// Whether the plane through `c` with normal `n` meets the model, close
/// round the borders `polys` (flattened with `u`, `w`), only along them: a
/// neck the plane cuts cleanly (a leg, a wrist; an arm further off is another
/// part and fine), not a spot on a flank, where the plane's cut runs on past
/// the spot's border. Cheap, so it runs before any boolean.
fn plane_hugs_loop(
    s: &Surface,
    segs: &[([f32; 2], [f32; 2])],
    (u, w): (Vec3, Vec3),
    n: Vec3,
    c: Vec3,
    radius: f32,
    tol: f32,
) -> bool {
    let band = 0.3 * radius + tol;
    let flat = |p: Vec3| [geom::dot(p, u), geom::dot(p, w)];
    let mut near = vec![];
    s.bvh.sphere(&s.soup, c, radius + 2.0 * band, &mut near);
    near.iter().all(|&t| {
        let q = s.corners(t);
        let h = q.map(|p| geom::dot(geom::sub(p, c), n));
        (0..3).all(|k| {
            let (a, b) = (h[k], h[(k + 1) % 3]);
            if (a > 0.0) == (b > 0.0) || (a - b).abs() < 1e-9 {
                return true;
            }
            let x = geom::add(q[k], geom::scale(geom::sub(q[(k + 1) % 3], q[k]), a / (a - b)));
            let d = segment_distance(segs, flat(x));
            d <= tol || d > band
        })
    })
}

/// Distance from `q` to the nearest of `segs`.
fn segment_distance(segs: &[([f32; 2], [f32; 2])], q: [f32; 2]) -> f32 {
    segs.iter()
        .map(|&(a, b)| {
            let ab = [b[0] - a[0], b[1] - a[1]];
            let l2 = (ab[0] * ab[0] + ab[1] * ab[1]).max(1e-12);
            let t = (((q[0] - a[0]) * ab[0] + (q[1] - a[1]) * ab[1]) / l2).clamp(0.0, 1.0);
            let (dx, dy) = (a[0] + ab[0] * t - q[0], a[1] + ab[1] * t - q[1]);
            (dx * dx + dy * dy).sqrt()
        })
        .fold(f32::MAX, f32::min)
}

/// The edges round the faces a boolean made (the cut faces), each once.
fn cap_edges(mesh: &Mesh) -> Vec<(Vec3, Vec3)> {
    /// An edge by its corners' bits, lower first.
    type EdgeKey = ([u32; 3], [u32; 3]);
    let key = |p: Vec3| p.map(f32::to_bits);
    let mut count: HashMap<EdgeKey, (Vec3, Vec3, u32)> = HashMap::new();
    for (t, &o) in mesh.tris.iter().zip(&mesh.origin) {
        if o != NONE {
            continue;
        }
        for k in 0..3 {
            let (a, b) = (mesh.pos[t[k] as usize], mesh.pos[t[(k + 1) % 3] as usize]);
            let e = if key(a) < key(b) { (key(a), key(b)) } else { (key(b), key(a)) };
            count.entry(e).or_insert((a, b, 0)).2 += 1;
        }
    }
    count.into_values().filter(|e| e.2 == 1).map(|e| (e.0, e.1)).collect()
}

/// Whether `part` slides away from `rest` along `n` without touching it,
/// tried in steps over the part's own length.
fn comes_off(part: &Manifold, rest: &Manifold, n: Vec3) -> bool {
    let bb = part.bounding_box();
    let corners = [bb.min, bb.max];
    let along = |p: &MVec3| p.x as f32 * n[0] + p.y as f32 * n[1] + p.z as f32 * n[2];
    let extent = (0..8)
        .map(|k| along(&MVec3::new(corners[k & 1].x, corners[(k >> 1) & 1].y, corners[(k >> 2) & 1].z)))
        .fold((f32::MAX, f32::MIN), |(lo, hi), x| (lo.min(x), hi.max(x)));
    let length = extent.1 - extent.0 + 1.0;
    let steps = ((length / 1.5).ceil() as usize).clamp(2, 24);
    let rest_bb = rest.bounding_box();
    (1..=steps).into_par_iter().all(|k| {
        let moved = part.translate(mv(geom::scale(n, k as f32 * length / steps as f32)));
        !overlaps(&moved.bounding_box(), &rest_bb) || moved.intersection(rest).volume() < 0.05
    })
}

/// Pins from `part` (on the `n` side of the cut through `c`) into `rest`.
/// Returns them with the solids changed, or the solids as they were.
fn pin_cut(
    ctx: &Ctx,
    part: Manifold,
    rest: Manifold,
    n: Vec3,
    c: Vec3,
    avoid: &[Manifold],
) -> (Manifold, Manifold, Vec<Vec3>) {
    let Some(pp) = ctx.p.pins else { return (part, rest, vec![]) };
    let r = pp.diameter_mm * 0.5;
    let wall = ctx.p.min_wall_mm;
    let reach = r + pp.clearance_mm + wall;
    // The cut faces of the part, on the plane.
    let mesh = mesh_of(&part, ctx.model_id);
    let cap: Vec<[Vec3; 3]> = mesh
        .tris
        .iter()
        .zip(&mesh.origin)
        .filter(|(_, &o)| o == NONE)
        .map(|(t, _)| t.map(|v| mesh.pos[v as usize]))
        .filter(|q| geom::dot(geom::sub(q[0], c), n).abs() < 0.05)
        .collect();
    if cap.is_empty() {
        return (part, rest, vec![]);
    }
    // Border edges of the cap: the edges round the cut faces, on the plane.
    let border: Vec<(Vec3, Vec3)> = cap_edges(&mesh)
        .into_iter()
        .filter(|(a, b)| geom::dot(geom::sub(*a, c), n).abs() < 0.05 && geom::dot(geom::sub(*b, c), n).abs() < 0.05)
        .collect();
    let dist = |q: Vec3| -> f32 {
        border
            .iter()
            .map(|&(a, b)| {
                let ab = geom::sub(b, a);
                let t = (geom::dot(geom::sub(q, a), ab) / geom::dot(ab, ab).max(1e-12)).clamp(0.0, 1.0);
                geom::len(geom::sub(geom::add(a, geom::scale(ab, t)), q))
            })
            .fold(f32::MAX, f32::min)
    };
    // Candidate sites on a grid over the cap, kept where a pin fits with its wall.
    let (u, w) = across(n);
    let (mut lo, mut hi) = ([f32::MAX; 2], [f32::MIN; 2]);
    for q in cap.iter().flatten() {
        let x = [geom::dot(*q, u), geom::dot(*q, w)];
        lo = [lo[0].min(x[0]), lo[1].min(x[1])];
        hi = [hi[0].max(x[0]), hi[1].max(x[1])];
    }
    let step = ((hi[0] - lo[0]).max(hi[1] - lo[1]) / 40.0).max(0.5);
    let base = geom::scale(n, geom::dot(c, n));
    let in_cap = |q: Vec3| {
        cap.iter().any(|t| {
            let b = geom::closest_on_triangle(q, t);
            geom::len(geom::sub(geom::at(t, b), q)) < 1e-3
        })
    };
    let mut sites: Vec<(f32, Vec3)> = vec![];
    let mut x = lo[0] + step * 0.5;
    while x < hi[0] {
        let mut y = lo[1] + step * 0.5;
        while y < hi[1] {
            let q = geom::add(base, geom::add(geom::scale(u, x), geom::scale(w, y)));
            if in_cap(q) {
                let dd = dist(q);
                let room_part = ctx.s.thickness(geom::add(q, geom::scale(n, -0.02)), geom::scale(n, -1.0));
                let room_rest = ctx.s.thickness(geom::add(q, geom::scale(n, 0.02)), n);
                let need = pp.depth_mm + pp.clearance_mm + wall;
                if dd >= reach && room_part >= need && room_rest >= need {
                    sites.push((dd, q));
                }
            }
            y += step;
        }
        x += step;
    }
    sites.sort_by(|a, b| b.0.total_cmp(&a.0));
    // A socket cutting into an inlay would leave the inlay in the pin's way.
    let socket_at = |q: Vec3| {
        rod(
            geom::add(q, geom::scale(n, 0.05)),
            geom::scale(n, -1.0),
            0.05 + pp.depth_mm + pp.clearance_mm,
            r + pp.clearance_mm,
        )
    };
    let clear = |q: Vec3| {
        let sock = socket_at(q).bounding_box();
        avoid.iter().all(|a| !overlaps(&a.bounding_box(), &sock) || a.intersection(&socket_at(q)).volume() < 1e-3)
    };
    let mut sites: Vec<(f32, Vec3)> = sites.into_iter().filter(|&(_, q)| clear(q)).take(64).collect();
    if sites.is_empty() {
        return (part, rest, vec![]);
    }
    sites.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut chosen: Vec<Vec3> = vec![sites[0].1];
    // A second pin, as far from the first as it can be, stops the part turning.
    if let Some(&(_, q)) = sites
        .iter()
        .filter(|(_, q)| geom::len(geom::sub(*q, chosen[0])) > 2.0 * reach + 2.0)
        .max_by(|a, b| geom::len(geom::sub(a.1, chosen[0])).total_cmp(&geom::len(geom::sub(b.1, chosen[0]))))
    {
        chosen.push(q);
    }
    let down = geom::scale(n, -1.0);
    let mut part2 = part.clone();
    let mut rest2 = rest.clone();
    for &q in &chosen {
        // The pin stands on the part (starting inside it) and reaches into the rest.
        let pin = rod(geom::add(q, geom::scale(n, 1.0)), down, 1.0 + pp.depth_mm, r);
        let socket = socket_at(q);
        part2 = part2.union(&pin);
        rest2 = rest2.difference(&socket);
    }
    match (ok(part2), ok(rest2)) {
        (Some(a), Some(b)) if a.decompose().len() == 1 => (a, b, chosen),
        _ => (part, rest, vec![]),
    }
}

/// Splits solid `m` (painted `colour` inside) into its pieces, appending them
/// to `ctx.built`; returns the index of its body (the first piece in it).
/// `skip`: model faces cut through by an earlier plane, which belong to no inlay.
fn carve(ctx: &mut Ctx, mut m: Manifold, colour: u8, level: usize, skip: &HashSet<u32>) -> Option<usize> {
    let s = ctx.s;
    // Parts cut off at flat borders first: each is a whole sub-assembly.
    let mut children: Vec<(Manifold, Vec3, Vec3, u8)> = vec![];
    if ctx.p.plane_cuts && level < MAX_LEVELS {
        let mut tried: HashSet<Vec<u32>> = HashSet::new();
        // Faces a cut at this level went through: they belong to no later
        // patch, or the sliver of them left behind would be cut again and again.
        let mut sliced: HashSet<u32> = HashSet::new();
        while children.len() < MAX_CUTS {
            let faces = faces_on(&m, ctx.model_id);
            let others: HashSet<u32> = faces
                .iter()
                .copied()
                .filter(|&t| s.labels[t as usize] != colour && !skip.contains(&t) && !sliced.contains(&t))
                .collect();
            let mut patches = components(s, &others, true);
            patches.sort_by(|a, b| area_of(s, b.iter().copied()).total_cmp(&area_of(s, a.iter().copied())));
            let mut cut = false;
            for patch in patches {
                if area_of(s, patch.iter().copied()) < 20.0 {
                    break;
                }
                let mut key = patch.clone();
                key.sort_unstable();
                if !tried.insert(key) {
                    continue;
                }
                let label = s.labels[patch[0] as usize];
                if let Some((part, rest, n, c)) = cut_off(ctx, &m, &patch, label) {
                    let on_part = faces_on(&part, ctx.model_id);
                    sliced.extend(faces_on(&rest, ctx.model_id).into_iter().filter(|t| on_part.contains(t)));
                    children.push((part, n, c, label));
                    m = rest;
                    cut = true;
                    // With that part gone another may come off cleanly now
                    // (a belt, once the legs below it are off).
                    tried.clear();
                    break;
                }
            }
            if !cut {
                break;
            }
        }
    }

    // Inlays for the colours left on this solid. A face the cut went through
    // lies partly on the part cut off: a prism on it would reach into that part.
    let faces = faces_on(&m, ctx.model_id);
    let mut skip = skip.clone();
    for (part, ..) in &children {
        skip.extend(faces_on(part, ctx.model_id).into_iter().filter(|t| faces.contains(t)));
    }
    let others: HashSet<u32> =
        faces.iter().copied().filter(|&t| s.labels[t as usize] != colour && !skip.contains(&t)).collect();
    let mut plans: Vec<(Vec<u32>, Vec3)> = vec![];
    let mut lost: Vec<u32> = vec![];
    for patch in components(s, &others, true) {
        if printable(s, &patch, &ctx.p) {
            plan_patch(s, patch, 0.5, 0, &mut plans, &mut lost);
        } else {
            lost.extend(patch);
        }
    }
    // Splitting a patch by direction can leave slivers too thin to print.
    let (keep, slivers): (Vec<_>, Vec<_>) = plans.into_iter().partition(|(tris, _)| printable(s, tris, &ctx.p));
    plans = keep;
    lost.extend(slivers.into_iter().flat_map(|(t, _)| t));
    for t in lost {
        add_lost(&mut ctx.report, s.labels[t as usize], s.area[t as usize]);
    }
    // Largest first: they keep their whole prism.
    plans.sort_by(|a, b| area_of(s, b.0.iter().copied()).total_cmp(&area_of(s, a.0.iter().copied())));
    let prisms: Vec<Option<(Manifold, Manifold)>> =
        plans.par_iter().map(|(tris, d)| prisms(s, tris, *d, &ctx.p)).collect();
    // Each inlay: the solid in its prism, clear of the pockets planned before it.
    // The solid in each prism, all at once: only the clearing below depends on order.
    let cut: Vec<Option<Manifold>> =
        prisms.par_iter().map(|pr| pr.as_ref().and_then(|(pr, _)| ok(m.intersection(pr)))).collect();
    let mut inlays: Vec<(usize, Manifold)> = vec![];
    let mut pockets: Vec<(usize, Manifold)> = vec![];
    for (i, pr) in prisms.iter().enumerate() {
        let (Some((pr, g)), Some(mut piece)) = (pr, cut[i].clone()) else {
            let (tris, _) = &plans[i];
            for &t in tris {
                add_lost(&mut ctx.report, s.labels[t as usize], s.area[t as usize]);
            }
            continue;
        };
        let bb = pr.bounding_box();
        for (_, earlier) in &pockets {
            if overlaps(&bb, &earlier.bounding_box()) {
                piece = piece.difference(earlier);
            }
        }
        match ok(piece) {
            Some(piece) if piece.volume() as f32 >= ctx.p.min_piece_mm3 => {
                inlays.push((i, piece));
                pockets.push((i, g.clone()));
            }
            _ => {
                let (tris, _) = &plans[i];
                for &t in tris {
                    add_lost(&mut ctx.report, s.labels[t as usize], s.area[t as usize]);
                }
            }
        }
    }
    let all_pockets: Vec<Manifold> = pockets.iter().map(|(_, g)| g.clone()).collect();
    let body = if all_pockets.is_empty() { m.clone() } else { m.difference(&union_all(all_pockets)) };
    let body = ok(body).unwrap_or_else(|| m.clone());
    // The body may fall apart where an inlay goes right through.
    let (mut bodies, crumbs): (Vec<Manifold>, Vec<Manifold>) =
        body.decompose().into_iter().partition(|b| b.volume() as f32 >= ctx.p.min_piece_mm3);
    ctx.report.crumbs += crumbs.len();
    ctx.report.crumbs_mm3 += crumbs.iter().map(|c| c.volume() as f32).sum::<f32>();
    bodies.sort_by(|a, b| b.volume().total_cmp(&a.volume()));
    if bodies.is_empty() {
        return None;
    }
    let first = ctx.built.len();
    // Only the largest is the body; the rest are bits an inlay cut right
    // through (an ear tip past a stripe), glued on afterwards.
    let mut fragments = bodies.split_off(1);
    let body_ids: Vec<usize> = vec![first];
    for b in bodies {
        ctx.built.push(Built { slot: colour, solid: b, insert: None, after: vec![], joins: vec![] });
    }
    // Inlays, later-planned ones first in the order: each after the bodies and
    // after every later-planned inlay it touches.
    // The pieces of each inlay, in the order planned.
    let mut inlay_ids: Vec<Vec<usize>> = vec![];
    for (i, piece) in inlays {
        let (tris, d) = &plans[i];
        let area = area_of(s, tris.iter().copied());
        let mut ids = vec![];
        for part in piece.decompose() {
            if (part.volume() as f32) < ctx.p.min_piece_mm3 {
                ctx.report.crumbs += 1;
                ctx.report.crumbs_mm3 += part.volume() as f32;
                continue;
            }
            let id = ctx.built.len();
            let home = nearest_body(&ctx.built, &body_ids, &part);
            ctx.built.push(Built {
                slot: s.labels[tris[0] as usize],
                solid: part,
                insert: Some(geom::scale(*d, -1.0)),
                after: body_ids.clone(),
                joins: vec![(home, area)],
            });
            ids.push(id);
            ctx.report.inlays += 1;
        }
        inlay_ids.push(ids);
    }
    // Each fragment goes onto the inlays that cut it off, across the faces it
    // was cut along.
    for frag in fragments.drain(..) {
        let mesh = mesh_of(&frag, ctx.model_id);
        let mut push = [0.0f32; 3];
        let mut cut_area = 0.0;
        for (t, &o) in mesh.tris.iter().zip(&mesh.origin) {
            if o == NONE {
                let q = t.map(|v| mesh.pos[v as usize]);
                let nrm = geom::cross(geom::sub(q[1], q[0]), geom::sub(q[2], q[0]));
                push = geom::add(push, nrm);
                cut_area += geom::len(nrm) * 0.5;
            }
        }
        let bb = frag.bounding_box();
        let touching: Vec<usize> = inlay_ids
            .iter()
            .flatten()
            .copied()
            .filter(|&i| overlaps(&ctx.built[i].solid.bounding_box(), &bb))
            .collect();
        // A way in that clears every piece already round it: the way its cut
        // faces look first, then the inlays' own ways, then the axes.
        let mut ways: Vec<Vec3> = vec![];
        if geom::len(push) > 1e-6 {
            ways.push(geom::normalize(push));
        }
        for &i in &touching {
            if let Some(d) = ctx.built[i].insert {
                ways.extend([d, geom::scale(d, -1.0)]);
            }
        }
        for a in 0..3 {
            let mut e = [0.0f32; 3];
            e[a] = 1.0;
            ways.extend([e, geom::scale(e, -1.0)]);
        }
        // Only what lies within reach matters: the body cut to a box round
        // the fragment, as far out as the fragment is long.
        let reach = ((bb.max.x - bb.min.x).max(bb.max.y - bb.min.y).max(bb.max.z - bb.min.z) + 2.0) as f32;
        let r = reach as f64;
        let size =
            MVec3::new(bb.max.x - bb.min.x + 2.0 * r, bb.max.y - bb.min.y + 2.0 * r, bb.max.z - bb.min.z + 2.0 * r);
        let boxed = Manifold::cube(size, false).translate(MVec3::new(bb.min.x - r, bb.min.y - r, bb.min.z - r));
        let near_body = ctx.built[first].solid.intersection(&boxed);
        let mut around: Vec<Manifold> = touching.iter().map(|&i| ctx.built[i].solid.clone()).collect();
        if let Some(b) = ok(near_body) {
            around.push(b);
        }
        let around = union_all(around);
        // The piece moves in along `w`: pulled back along -w it must clear them all.
        let insert = ways.iter().copied().find(|&w| comes_off(&frag, &around, geom::scale(w, -1.0)));
        let share = cut_area / touching.len().max(1) as f32;
        ctx.built.push(Built {
            slot: colour,
            solid: frag,
            insert: insert.or_else(|| ways.first().copied()),
            after: touching.iter().copied().chain(std::iter::once(first)).collect(),
            joins: touching.iter().map(|&i| (i, share)).collect(),
        });
    }
    for a in 0..inlay_ids.len() {
        let bb_a: Vec<_> = inlay_ids[a].iter().map(|&id| ctx.built[id].solid.bounding_box()).collect();
        for b in a + 1..inlay_ids.len() {
            for &ib in &inlay_ids[b] {
                let bb_b = ctx.built[ib].solid.bounding_box();
                if bb_a.iter().any(|x| overlaps(x, &bb_b)) {
                    for &ia in &inlay_ids[a] {
                        ctx.built[ia].after.push(ib);
                    }
                }
            }
        }
    }
    // The parts cut off, each a sub-assembly of its own. A part goes onto
    // whatever lies across its cut face: the body, or a part cut after it
    // (legs cut off first sit under the belt cut off next). That one has to
    // be in place first: the belt comes up from below, where the legs go.
    let own = first..ctx.built.len();
    let target: Vec<Option<usize>> = (0..children.len())
        .map(|i| {
            let (part, n, c, _) = &children[i];
            let q = geom::sub(cap_point(ctx, part, *n, *c)?, geom::scale(*n, 0.4));
            let probe = Manifold::cube(MVec3::new(0.3, 0.3, 0.3), true).translate(mv(q));
            (0..children.len()).find(|&j| j != i && children[j].0.intersection(&probe).volume() > 1e-6)
        })
        .collect();
    // The body's parts first, then the parts that go onto those, and so on.
    let mut order: Vec<usize> = vec![];
    while order.len() < children.len() {
        let before = order.len();
        for (i, t) in target.iter().enumerate() {
            if !order.contains(&i) && t.is_none_or(|j| order.contains(&j)) {
                order.push(i);
            }
        }
        if order.len() == before {
            // A loop (it cannot happen with flat cuts): the rest go onto the body.
            let left: Vec<usize> = (0..children.len()).filter(|i| !order.contains(i)).collect();
            order.extend(left);
        }
    }
    let mut children: Vec<Option<(Manifold, Vec3, Vec3, u8)>> = children.into_iter().map(Some).collect();
    let mut placed: Vec<Option<(usize, std::ops::Range<usize>)>> = vec![None; children.len()];
    for i in order {
        let Some((part, n, c, label)) = children[i].take() else { continue };
        let (onto, theirs) = match target[i].and_then(|j| placed[j].clone()) {
            Some((body, range)) => (body, range),
            None => (first, own.clone()),
        };
        // Sockets keep clear of the inlays round them.
        let avoid: Vec<Manifold> = theirs.filter(|&k| k != onto).map(|k| ctx.built[k].solid.clone()).collect();
        let (part, onto_solid, sites) = pin_cut(ctx, part, ctx.built[onto].solid.clone(), n, c, &avoid);
        ctx.built[onto].solid = onto_solid;
        let cap = part_cap_area(ctx, &part, n, c);
        let start = ctx.built.len();
        if let Some(child) = carve(ctx, part, label, level + 1, &skip) {
            ctx.report.plane_cuts += 1;
            ctx.built[child].insert = Some(geom::scale(n, -1.0));
            ctx.built[child].joins.push((onto, cap));
            ctx.built[child].after.push(onto);
            for _ in sites {
                ctx.pins.push(PinJoin { pin: child, socket: onto, axis: geom::scale(n, -1.0) });
            }
            placed[i] = Some((child, start..ctx.built.len()));
        }
    }
    Some(first)
}

/// A point on the cut face of `part` (its largest triangle's centre).
fn cap_point(ctx: &Ctx, part: &Manifold, n: Vec3, c: Vec3) -> Option<Vec3> {
    let mesh = mesh_of(part, ctx.model_id);
    mesh.tris
        .iter()
        .zip(&mesh.origin)
        .filter(|(_, &o)| o == NONE)
        .map(|(t, _)| t.map(|v| mesh.pos[v as usize]))
        .filter(|q| geom::dot(geom::sub(q[0], c), n).abs() < 0.05)
        .max_by(|a, b| geom::area(a).total_cmp(&geom::area(b)))
        .map(|q| geom::scale(geom::add(geom::add(q[0], q[1]), q[2]), 1.0 / 3.0))
}

fn part_cap_area(ctx: &Ctx, part: &Manifold, n: Vec3, c: Vec3) -> f32 {
    let mesh = mesh_of(part, ctx.model_id);
    mesh.tris
        .iter()
        .zip(&mesh.origin)
        .filter(|(_, &o)| o == NONE)
        .map(|(t, _)| t.map(|v| mesh.pos[v as usize]))
        .filter(|q| geom::dot(geom::sub(q[0], c), n).abs() < 0.05)
        .map(|q| geom::area(&q))
        .sum()
}

fn nearest_body(built: &[Built], bodies: &[usize], part: &Manifold) -> usize {
    let bb = part.bounding_box();
    bodies
        .iter()
        .copied()
        .max_by(|&a, &b| {
            let oa = overlap_volume(&bb, &built[a].solid.bounding_box());
            let ob = overlap_volume(&bb, &built[b].solid.bounding_box());
            oa.total_cmp(&ob)
        })
        .unwrap_or(bodies[0])
}

fn overlaps(a: &manifold_rust::types::Box, b: &manifold_rust::types::Box) -> bool {
    a.min.x <= b.max.x
        && b.min.x <= a.max.x
        && a.min.y <= b.max.y
        && b.min.y <= a.max.y
        && a.min.z <= b.max.z
        && b.min.z <= a.max.z
}

fn overlap_volume(a: &manifold_rust::types::Box, b: &manifold_rust::types::Box) -> f64 {
    let x = (a.max.x.min(b.max.x) - a.min.x.max(b.min.x)).max(0.0);
    let y = (a.max.y.min(b.max.y) - a.min.y.max(b.min.y)).max(0.0);
    let z = (a.max.z.min(b.max.z) - a.min.z.max(b.min.z)).max(0.0);
    x * y * z
}

fn add_lost(r: &mut AssembleReport, slot: u8, area: f32) {
    match r.lost.iter_mut().find(|l| l.0 == slot) {
        Some(l) => l.1 += area,
        None => r.lost.push((slot, area)),
    }
}

/// A closed copy of `parts` when they do not enclose a volume (holes,
/// overlapping shells, stray faces). Which points are inside comes from the
/// colour split's vote on a grid of `voxel_mm`, which outvotes holes; near
/// the surface the distance to it shapes a signed field, and the field's zero
/// is meshed by manifold's level set, which always gives a closed manifold.
/// Every new triangle takes the colour of the nearest point of the original.
pub fn solidify(parts: &[Painted], voxel_mm: f32) -> Option<Painted> {
    let s = Surface::new(parts);
    if s.tris.is_empty() {
        return None;
    }
    let (origin, h, n, inside) = super::inside_grid(&s.soup, &s.bvh, voxel_mm);
    let at = |x: usize, y: usize, z: usize| x + n[0] * (y + n[1] * z);
    // Signed distance where the inside changes, a flat value elsewhere.
    let cap = 2.0 * h;
    let field: Vec<f32> = (0..inside.len())
        .into_par_iter()
        .map(|i| {
            let (x, y, z) = (i % n[0], i / n[0] % n[1], i / (n[0] * n[1]));
            let sign = if inside[i] { 1.0 } else { -1.0 };
            let edge = x == 0 || y == 0 || z == 0 || x + 1 >= n[0] || y + 1 >= n[1] || z + 1 >= n[2];
            if edge {
                return -cap;
            }
            let mixed =
                [at(x - 1, y, z), at(x + 1, y, z), at(x, y - 1, z), at(x, y + 1, z), at(x, y, z - 1), at(x, y, z + 1)]
                    .iter()
                    .any(|&j| inside[j] != inside[i]);
            if !mixed {
                return sign * cap;
            }
            let q = [origin[0] + x as f32 * h, origin[1] + y as f32 * h, origin[2] + z as f32 * h];
            let d = s
                .bvh
                .nearest(&s.soup, q)
                .map_or(cap, |(t, b)| geom::len(geom::sub(geom::at(&s.soup.corners[t as usize], b), q)));
            sign * d.clamp(0.05 * h, cap)
        })
        .collect();
    let sample = |p: MVec3| -> f64 {
        let g = [(p.x as f32 - origin[0]) / h, (p.y as f32 - origin[1]) / h, (p.z as f32 - origin[2]) / h];
        let c: [usize; 3] = std::array::from_fn(|a| (g[a].floor().max(0.0) as usize).min(n[a] - 2));
        let f: [f32; 3] = std::array::from_fn(|a| (g[a] - c[a] as f32).clamp(0.0, 1.0));
        let mut v = 0.0;
        for k in 0..8 {
            let o = [k & 1, (k >> 1) & 1, (k >> 2) & 1];
            let w: f32 = (0..3).map(|a| if o[a] == 1 { f[a] } else { 1.0 - f[a] }).product();
            v += w * field[at(c[0] + o[0], c[1] + o[1], c[2] + o[2])];
        }
        v as f64
    };
    let lo = MVec3::new(origin[0] as f64, origin[1] as f64, origin[2] as f64);
    let hi = MVec3::new(
        (origin[0] + (n[0] - 1) as f32 * h) as f64,
        (origin[1] + (n[1] - 1) as f32 * h) as f64,
        (origin[2] + (n[2] - 1) as f32 * h) as f64,
    );
    let m = Manifold::level_set(sample, manifold_rust::types::Box { min: lo, max: hi }, h as f64);
    if m.status() != Error::NoError || m.is_empty() {
        return None;
    }
    let g = m.get_mesh_gl(0);
    let stride = g.num_prop as usize;
    let positions: Vec<Vec3> = g.vert_properties.chunks_exact(stride).map(|v| [v[0], v[1], v[2]]).collect();
    let tris: Vec<[u32; 3]> = g.tri_verts.as_chunks::<3>().0.to_vec();
    let labels = tris
        .par_iter()
        .map(|t| {
            let c = t.map(|v| positions[v as usize]);
            let mid = geom::scale(geom::add(geom::add(c[0], c[1]), c[2]), 1.0 / 3.0);
            s.bvh.nearest(&s.soup, mid).map_or(0, |(t, _)| s.labels[t as usize])
        })
        .collect();
    Some(Painted { positions, tris, labels })
}

/// The pieces of `parts` (painted surfaces in millimetres) that go together
/// by hand; see the module notes. A surface that is not closed is first
/// rebuilt closed with [`solidify`], and the report says so.
pub fn assemble(parts: &[Painted], params: AssembleParams) -> Result<(Split, AssembleReport), AssembleError> {
    match assemble_closed(parts, params) {
        Err(AssembleError::Open) => {
            let (lo, hi) =
                parts.iter().flat_map(|p| p.positions.iter()).fold(([f32::MAX; 3], [f32::MIN; 3]), |(lo, hi), v| {
                    (std::array::from_fn(|a| lo[a].min(v[a])), std::array::from_fn(|a| hi[a].max(v[a])))
                });
            // Fine enough for the detail a print holds, coarse enough to stay quick.
            let size = (0..3).map(|a| hi[a] - lo[a]).fold(0.0, f32::max);
            // About 200 voxels on the longest side: fine enough for the detail
            // a print holds, and the field and its mesh stay well within memory.
            let voxel = (size / 200.0).clamp(0.25, 1.5);
            // The voxel mesher can, rarely, pinch an edge where the surface
            // grazes a grid corner; a slightly different grid misses it.
            let mut last = Err(AssembleError::Open);
            for k in 0..4 {
                let v = voxel * (1.0 + 0.07 * k as f32);
                let Some(closed) = solidify(parts, v) else { break };
                last = assemble_closed(std::slice::from_ref(&closed), params).map(|(split, mut report)| {
                    report.solidified = Some(v);
                    (split, report)
                });
                if !matches!(last, Err(AssembleError::Open)) {
                    break;
                }
            }
            last
        }
        other => other,
    }
}

fn assemble_closed(parts: &[Painted], params: AssembleParams) -> Result<(Split, AssembleReport), AssembleError> {
    let s = Surface::new(parts);
    if s.tris.is_empty() {
        return Err(AssembleError::Empty);
    }
    let face_ids: Vec<u32> = (0..s.tris.len() as u32).collect();
    let model = solid(&gl(&s.pos, &s.tris, face_ids));
    let model = model.ok_or(AssembleError::Open)?;
    // The id manifold gave the model's triangles; `original_id` is only set
    // for meshes made with `as_original`, so read it off the mesh.
    let model_id = model.get_mesh_gl(0).run_original_id.first().map_or(-1, |&i| i as i32);
    let all: HashSet<u32> = (0..s.tris.len() as u32).collect();
    let core = params.core_slot.unwrap_or_else(|| main_colour(&s, &all));
    let mut ctx = Ctx { s: &s, p: params, model_id, built: vec![], pins: vec![], report: AssembleReport::default() };
    // Shells that overlap (a hat through a head, eyes sunk in their sockets)
    // are one solid: their union, with inner voids filled. Shells apart from
    // each other are separate solids, each carved on its own.
    let shells: Vec<Manifold> = model.decompose().into_iter().filter(|m| m.volume() > 0.0).collect();
    let model = if shells.len() > 1 { union_all(shells) } else { shells.into_iter().next().unwrap_or(model) };
    for body in model.decompose().into_iter().filter(|m| m.volume() > 1e-3) {
        let faces = faces_on(&body, model_id);
        let colour = if params.core_slot.is_some() { core } else { main_colour(&s, &faces) };
        carve(&mut ctx, body, colour, 0, &HashSet::new());
    }
    if ctx.built.is_empty() {
        return Err(AssembleError::Empty);
    }
    let Ctx { built, pins, mut report, .. } = ctx;
    report.lost.sort_by_key(|l| l.0);
    // Order by colour, then largest first, as the voxel split does.
    let mut order: Vec<usize> = (0..built.len()).collect();
    let volumes: Vec<f64> = built.iter().map(|b| b.solid.volume()).collect();
    order.sort_by(|&a, &b| built[a].slot.cmp(&built[b].slot).then(volumes[b].total_cmp(&volumes[a])));
    let mut new_id = vec![0usize; built.len()];
    for (k, &i) in order.iter().enumerate() {
        new_id[i] = k;
    }
    let meshes: Vec<(Vec<Vec3>, Vec<[u32; 3]>)> = order
        .par_iter()
        .map(|&i| {
            let g = built[i].solid.get_mesh_gl(0);
            let stride = g.num_prop as usize;
            let pos = g.vert_properties.chunks_exact(stride).map(|v| [v[0], v[1], v[2]]).collect();
            (pos, g.tri_verts.as_chunks::<3>().0.to_vec())
        })
        .collect();
    let mut pieces: Vec<Piece> = order
        .iter()
        .zip(meshes)
        .map(|(&i, (positions, tris))| Piece {
            slot: built[i].slot,
            positions,
            tris,
            volume_mm3: volumes[i] as f32,
            contacts: vec![],
            insert: built[i].insert,
            after: built[i].after.iter().map(|&a| new_id[a]).collect(),
        })
        .collect();
    for (i, b) in built.iter().enumerate() {
        for &(j, area) in &b.joins {
            let (a, c) = (new_id[i], new_id[j]);
            if a != c {
                pieces[a].contacts.push((c, area));
                pieces[c].contacts.push((a, area));
            }
        }
    }
    for p in &mut pieces {
        p.contacts.sort_by(|x, y| y.1.total_cmp(&x.1));
        p.after.sort_unstable();
        p.after.dedup();
    }
    let pins =
        pins.into_iter().map(|j| PinJoin { pin: new_id[j.pin], socket: new_id[j.socket], axis: j.axis }).collect();
    Ok((
        Split { pieces, voxel_mm: 0.0, merged: 0, dropped: report.crumbs, pins, unpinned: 0, exact_skin: None },
        report,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `size` cube from the origin, its faces split into `n` × `n` squares,
    /// each triangle painted by `paint` at its centre.
    fn cube(size: f32, n: usize, paint: impl Fn(Vec3) -> u8) -> Painted {
        let mut positions = vec![];
        let mut tris = vec![];
        let mut id: HashMap<[u32; 3], u32> = HashMap::new();
        let mut vertex = |p: Vec3, positions: &mut Vec<Vec3>| -> u32 {
            *id.entry(p.map(f32::to_bits)).or_insert_with(|| {
                positions.push(p);
                positions.len() as u32 - 1
            })
        };
        // Each face: an origin and two edges whose cross product points out.
        let s = size;
        let faces: [(Vec3, Vec3, Vec3); 6] = [
            ([0.0, 0.0, 0.0], [0.0, s, 0.0], [s, 0.0, 0.0]),
            ([0.0, 0.0, s], [s, 0.0, 0.0], [0.0, s, 0.0]),
            ([0.0, 0.0, 0.0], [s, 0.0, 0.0], [0.0, 0.0, s]),
            ([0.0, s, 0.0], [0.0, 0.0, s], [s, 0.0, 0.0]),
            ([0.0, 0.0, 0.0], [0.0, 0.0, s], [0.0, s, 0.0]),
            ([s, 0.0, 0.0], [0.0, s, 0.0], [0.0, 0.0, s]),
        ];
        for (o, u, w) in faces {
            for i in 0..n {
                for j in 0..n {
                    let at = |a: usize, b: usize| {
                        geom::add(
                            o,
                            geom::add(geom::scale(u, a as f32 / n as f32), geom::scale(w, b as f32 / n as f32)),
                        )
                    };
                    let q = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
                    let v = q.map(|p| vertex(p, &mut positions));
                    tris.push([v[0], v[1], v[2]]);
                    tris.push([v[0], v[2], v[3]]);
                }
            }
        }
        let labels = tris
            .iter()
            .map(|t: &[u32; 3]| {
                let c = t.map(|v| positions[v as usize]);
                paint(geom::scale(geom::add(geom::add(c[0], c[1]), c[2]), 1.0 / 3.0))
            })
            .collect();
        Painted { positions, tris, labels }
    }

    fn closed(p: &Piece) -> bool {
        super::super::watertight(&p.tris)
    }

    #[test]
    fn two_halves_come_apart_on_a_plane() {
        let model = cube(20.0, 10, |c| u8::from(c[0] > 10.0));
        let (split, report) = assemble(&[model], AssembleParams::default()).unwrap();
        assert_eq!(split.pieces.len(), 2, "{report:?}");
        assert_eq!(report.plane_cuts, 1);
        assert_eq!(report.inlays, 0);
        assert!(split.pieces.iter().all(closed));
        let total: f32 = split.pieces.iter().map(|p| p.volume_mm3).sum();
        assert!((total - 8000.0).abs() < 1.0, "{total}");
        // One stays, the other goes on along the cut's normal (x).
        let ways: Vec<_> = split.pieces.iter().filter_map(|p| p.insert).collect();
        assert_eq!(ways.len(), 1);
        assert!(ways[0][0].abs() > 0.999, "{ways:?}");
    }

    #[test]
    fn a_spot_on_top_is_an_inlay_that_drops_in() {
        let model =
            cube(20.0, 20, |c| u8::from(c[2] > 19.99 && (c[0] - 10.0).abs() < 4.0 && (c[1] - 10.0).abs() < 4.0));
        let params = AssembleParams { depth_mm: 2.0, clearance_mm: 0.2, ..Default::default() };
        let (split, report) = assemble(&[model], params).unwrap();
        assert_eq!(report.inlays, 1, "{report:?}");
        assert_eq!(split.pieces.len(), 2);
        assert!(split.pieces.iter().all(closed));
        let inlay = split.pieces.iter().find(|p| p.slot == 1).unwrap();
        let body = split.pieces.iter().find(|p| p.slot == 0).unwrap();
        // 8 × 8 mm, 2 mm deep, and it goes in from above.
        assert!((inlay.volume_mm3 - 128.0).abs() < 2.0, "{}", inlay.volume_mm3);
        assert!(inlay.insert.unwrap()[2] < -0.999);
        // Its pocket is wider and deeper by the clearance.
        let pocket = 8000.0 - body.volume_mm3;
        assert!((pocket - 8.4 * 8.4 * 2.2).abs() < 2.0, "{pocket}");
        let body_index = split.pieces.iter().position(|p| p.slot == 0).unwrap();
        assert!(inlay.after.contains(&body_index));
    }

    #[test]
    fn an_open_model_is_closed_first() {
        let mut model = cube(20.0, 8, |c| u8::from(c[0] > 10.0));
        // Take one face of the cube away: two triangles off its bottom.
        model.tris.drain(0..2);
        model.labels.drain(0..2);
        let (split, report) = assemble(&[model], AssembleParams::default()).unwrap();
        assert!(report.solidified.is_some());
        assert!(!split.pieces.is_empty());
        assert!(split.pieces.iter().all(closed));
    }

    #[test]
    fn a_prism_follows_its_patch_and_its_pocket_holds_it() {
        let model = cube(20.0, 10, |_| 0);
        let s = Surface::new(&[model]);
        let top: Vec<u32> = (0..s.tris.len() as u32).filter(|&t| s.normal[t as usize][2] > 0.99).collect();
        let p = AssembleParams::default();
        let (prism, pocket) = prisms(&s, &top, [0.0, 0.0, 1.0], &p).unwrap();
        // 20 × 20, from LIFT above down to the depth.
        assert!((prism.volume() as f32 - 400.0 * (LIFT + p.depth_mm)).abs() < 1.0);
        assert!(prism.difference(&pocket).volume() < 1e-3);
        assert!(pocket.volume() > prism.volume());
    }
}
