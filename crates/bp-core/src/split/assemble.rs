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
    /// Every bit of paint a piece of its colour, the painting kept whole:
    /// paint no straight way in reaches (in a crease) and patches too narrow
    /// for a piece of their own too, as pieces glued in place rather than
    /// slid in. Off, that paint keeps the body's colour and every piece
    /// slides in.
    pub exact_paint: bool,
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
            exact_paint: false,
            pins: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum AssembleError {
    /// The surface does not enclose a volume.
    Open,
    Empty,
    /// [`Watch::cancelled`] said to stop.
    Cancelled,
}

/// Where a long split has got, for a progress bar.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    /// An open model being rebuilt closed from voxels.
    Closing,
    /// Looking for flat colour borders to cut along; `cuts` made so far.
    Cutting { cuts: usize },
    /// Inlays of one solid: `done` of `total` steps.
    Inlays { done: usize, total: usize },
}

/// Who follows a split: told each [`Step`], and asked now and then whether to
/// stop. A boolean already running finishes first.
pub struct Watch<'a> {
    pub step: &'a (dyn Fn(Step) + Sync),
    pub cancelled: &'a (dyn Fn() -> bool + Sync),
}

impl Watch<'_> {
    /// Nobody watching.
    pub const NONE: Watch<'static> = Watch { step: &|_| {}, cancelled: &|| false };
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
    /// With no clearance, crumbs that no neighbour could take without being
    /// in someone's way: small pieces of their own, kept so nothing is lost.
    pub loose_crumbs: usize,
    /// With [`AssembleParams::exact_paint`], pieces glued in place: no
    /// straight way in reaches them.
    pub glued: usize,
    /// The model was not closed: it was rebuilt from voxels this size (mm),
    /// so its outside follows the original to within about that.
    pub solidified: Option<f32>,
    /// The model was not closed, but closed as it is: holes filled, faces
    /// turned the same way, repeats dropped. Its shape is kept.
    pub repaired: bool,
    /// Volume of the solid split (overlapping shells counted once), mm³: with
    /// no clearance the pieces add up to it.
    pub model_mm3: f32,
}

/// Faces of an inlay turned further than this from its direction are too
/// steep: their walls would be paper thin. cos 78°.
const MIN_COS: f32 = 0.2;
/// The prism's top stands this far out of the surface, so the boolean keeps
/// the model's own surface and never a sliver of the prism.
const LIFT: f32 = 0.6;
/// Shallowest inlay worth printing, in mm.
const MIN_DEPTH: f32 = 0.8;
/// A bit of the model smaller than this, in mm³, is no piece of its own.
const SPECK_MM3: f64 = 1.0;
/// Spacing of the points a face is seen from, on faces larger than this.
const SAMPLE_MM: f32 = 1.0;
/// How many plane cuts nest (part of a part of a part…), and how many one
/// solid takes.
const MAX_LEVELS: usize = 4;
const MAX_CUTS: usize = 24;
/// Relief cuts (parts taken off to reach paint they hide) per solid.
const MAX_RELIEFS: usize = 6;
/// How far across a piece of hidden paint a relief cut is sought for, in mm.
const RELIEF_MM: f32 = 6.0;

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
    /// Each triangle's index in the input, counting through the parts.
    source: Vec<u32>,
}

const NONE: u32 = u32::MAX;

impl Surface {
    fn new(parts: &[Painted]) -> Self {
        let mut id: HashMap<[u32; 3], u32> = HashMap::new();
        let (mut pos, mut tris, mut labels, mut source) = (vec![], vec![], vec![], vec![]);
        let mut next = 0u32;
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
                    source.push(next);
                }
                next += 1;
            }
        }
        turn_outwards(&pos, &mut tris);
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
        Self { pos, tris, labels, normal, area, centroid, across, soup, bvh, borders, source }
    }

    fn corners(&self, t: u32) -> [Vec3; 3] {
        self.tris[t as usize].map(|v| self.pos[v as usize])
    }

    /// Nothing of the model above `p` along `d`.
    /// Like [`Self::open_above`] from a corner of the surface itself: the
    /// faces that meet there and the way runs along stop nothing, one that
    /// leans over it does.
    fn open_from_edge(&self, look: &Look, p: Vec3, d: Vec3) -> bool {
        let (soup, bvh) = look.view.map_or((&self.soup, &self.bvh), |v| (&v.0, &v.1));
        let mut o = geom::add(p, geom::scale(d, 0.01));
        for _ in 0..16 {
            match bvh.raycast(soup, o, d) {
                None => return true,
                Some(h) if geom::dot(h.normal, d).abs() < 0.1 || (h.t < 0.002 && geom::dot(h.normal, d) > 0.0) => {
                    o = geom::add(h.point, geom::scale(d, 0.01))
                }
                Some(_) => return false,
            }
        }
        false
    }

    fn open_above(&self, look: &Look, p: Vec3, d: Vec3) -> bool {
        let (soup, bvh) = look.view.map_or((&self.soup, &self.bvh), |v| (&v.0, &v.1));
        let o = geom::add(p, geom::scale(d, 0.01));
        bvh.raycast(soup, o, d).is_none_or(|h| h.t < 0.002)
    }

    /// How far the model goes below `p` along `-d`, until the first way out.
    fn thickness(&self, p: Vec3, d: Vec3) -> f32 {
        let down = geom::scale(d, -1.0);
        let o = geom::add(p, geom::scale(down, 0.01));
        self.bvh.raycast(&self.soup, o, down).map_or(f32::MAX, |h| h.t + 0.01)
    }
}

/// Turns every shell (triangles joined through corners) that encloses a
/// negative volume the right way out: a model exported inside out would
/// otherwise look into itself from every face, and no inlay would reach it.
fn turn_outwards(pos: &[Vec3], tris: &mut [[u32; 3]]) {
    fn find(parent: &mut [u32], mut x: u32) -> u32 {
        while parent[x as usize] != x {
            parent[x as usize] = parent[parent[x as usize] as usize];
            x = parent[x as usize];
        }
        x
    }
    let mut parent: Vec<u32> = (0..pos.len() as u32).collect();
    for t in tris.iter() {
        for k in 1..3 {
            let (a, b) = (find(&mut parent, t[0]), find(&mut parent, t[k]));
            parent[b as usize] = a;
        }
    }
    // About each shell's first corner, to stay precise far from the origin.
    let mut volume: HashMap<u32, (Vec3, f64)> = HashMap::new();
    for t in tris.iter() {
        let root = find(&mut parent, t[0]);
        let e = volume.entry(root).or_insert((pos[t[0] as usize], 0.0));
        let [a, b, c] = t.map(|v| geom::sub(pos[v as usize], e.0));
        e.1 += geom::dot(a, geom::cross(b, c)) as f64;
    }
    for t in tris.iter_mut() {
        if volume[&find(&mut parent, t[0])].1 < 0.0 {
            t.swap(1, 2);
        }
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

/// The model as the union of its shells, each closed on its own: a game
/// model's pieces meet edge to edge (an edge with three or four faces), so the
/// surface as a whole is no manifold while every piece of it is. Shells are
/// the faces joined across edges with exactly two; each gets its own corners,
/// is turned one way and has its holes capped (as the mesh repair caps them),
/// and keeps the face ids of the model. Shells that still do not close, a
/// stray sheet, hold no volume and are left out. `None` when none closes.
fn shells_solid(s: &Surface) -> Option<Manifold> {
    use crate::mesh::{Mesh, MeshPart};
    let n = s.tris.len();
    let mut uses: HashMap<(u32, u32), Vec<u32>> = HashMap::new();
    for (i, t) in s.tris.iter().enumerate() {
        for k in 0..3 {
            let (a, b) = (t[k], t[(k + 1) % 3]);
            uses.entry((a.min(b), a.max(b))).or_default().push(i as u32);
        }
    }
    let mut shell = vec![u32::MAX; n];
    let mut count = 0;
    for start in 0..n {
        if shell[start] != u32::MAX {
            continue;
        }
        shell[start] = count;
        let mut stack = vec![start];
        while let Some(i) = stack.pop() {
            let t = s.tris[i];
            for k in 0..3 {
                let (a, b) = (t[k], t[(k + 1) % 3]);
                if let [x, y] = uses[&(a.min(b), a.max(b))][..] {
                    let o = if x as usize == i { y } else { x } as usize;
                    if shell[o] == u32::MAX {
                        shell[o] = count;
                        stack.push(o);
                    }
                }
            }
        }
        count += 1;
    }
    if count < 2 && uses.values().all(|f| f.len() == 2) {
        return None;
    }
    let mut parts: Vec<MeshPart> =
        (0..count).map(|_| MeshPart { origin: Some(vec![]), ..Default::default() }).collect();
    let mut corner: Vec<HashMap<u32, u32>> = vec![HashMap::new(); count as usize];
    let whole = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    for (i, t) in s.tris.iter().enumerate() {
        let k = shell[i] as usize;
        let part = &mut parts[k];
        let tri = t.map(|v| {
            *corner[k].entry(v).or_insert_with(|| {
                part.positions.push(s.pos[v as usize]);
                part.positions.len() as u32 - 1
            })
        });
        part.tris.push(tri);
        if let Some(o) = &mut part.origin {
            o.push((i as u32, whole));
        }
    }
    let mut mesh = Mesh { parts, ..Default::default() };
    mesh.orient();
    // Two holes touching at a corner are two holes, not one capped by a
    // single fan through that corner four times.
    mesh.split_vertices(0.0);
    mesh.fill_holes();
    mesh.orient();
    let id = Manifold::reserve_ids(1);
    let solids: Vec<Manifold> = mesh
        .parts
        .par_iter()
        .filter_map(|p| {
            let origin = p.origin.as_ref()?;
            // A cap takes the face id of the face it closes, so it is new to
            // nobody: a model face only where the shell had one.
            let face_id = origin.iter().map(|o| o.0).collect();
            let mut g = gl(&p.positions, &p.tris, face_id);
            g.run_index = vec![0, g.tri_verts.len() as u32];
            g.run_original_id = vec![id];
            let m = Manifold::from_mesh_gl(&g);
            if m.status() == Error::NoError && !m.is_empty() {
                // A game model's shell can be twisted through itself.
                return untangled(&g).or_else(|| (m.volume() > 1e-6).then_some(m));
            }
            // A twist the orienting cannot undo (two faces run an edge the same
            // way): those faces come out and the hole is capped again, the
            // right way round. A few faces, a few times at most.
            let mut part = p.clone();
            for _ in 0..3 {
                let mut runs: HashMap<(u32, u32), usize> = HashMap::new();
                for t in &part.tris {
                    for k in 0..3 {
                        *runs.entry((t[k], t[(k + 1) % 3])).or_default() += 1;
                    }
                }
                let keep: Vec<bool> =
                    part.tris.iter().map(|t| (0..3).all(|k| runs[&(t[k], t[(k + 1) % 3])] == 1)).collect();
                if keep.iter().all(|&k| k) {
                    break;
                }
                let origin = part.origin.take()?;
                part.origin = Some(origin.into_iter().zip(&keep).filter(|x| *x.1).map(|x| x.0).collect());
                part.tris = part.tris.iter().zip(&keep).filter(|x| *x.1).map(|x| *x.0).collect();
                let mut one = Mesh { parts: vec![part], ..Default::default() };
                one.orient();
                one.split_vertices(0.0);
                one.fill_holes();
                one.orient();
                part = one.parts.pop()?;
                let face_id = part.origin.as_ref()?.iter().map(|o| o.0).collect();
                let mut g = gl(&part.positions, &part.tris, face_id);
                g.run_index = vec![0, g.tri_verts.len() as u32];
                g.run_original_id = vec![id];
                let m = Manifold::from_mesh_gl(&g);
                if m.status() == Error::NoError && !m.is_empty() {
                    return untangled(&g).or_else(|| (m.volume() > 1e-6).then_some(m));
                }
            }
            // Still pinched somewhere: the robust engine, as for the whole model.
            solid(&g).filter(|m| m.volume() > 1e-6)
        })
        .collect();
    if solids.is_empty() {
        return None;
    }
    let model = ok(union_all(solids))?;
    // Shells that pass the import can still cross themselves, and every
    // boolean on such a solid comes out wrong: it would not even take
    // itself away to nothing. Then the whole is worked out again robustly.
    if model.difference(&model).volume() < 1e-3 {
        return Some(model);
    }
    let g = model.get_mesh_gl(0);
    untangled(&g).or(Some(model))
}

/// `m`'s separate solids, as [`Manifold::decompose`] gives them, in one pass:
/// that one walks every vertex once per solid, and a body that pockets broke
/// into thousands of crumbs takes it minutes. Runs and face ids are kept, so
/// each solid still says which model faces it lies on.
fn split_up(m: &Manifold) -> Vec<Manifold> {
    let g = m.get_mesh_gl(0);
    let stride = g.num_prop as usize;
    let verts = g.vert_properties.len() / stride.max(1);
    let mut parent: Vec<u32> = (0..verts as u32).collect();
    fn find(parent: &mut [u32], mut x: u32) -> u32 {
        while parent[x as usize] != x {
            parent[x as usize] = parent[parent[x as usize] as usize];
            x = parent[x as usize];
        }
        x
    }
    let mut join = |a: u32, b: u32| {
        let (a, b) = (find(&mut parent, a), find(&mut parent, b));
        if a != b {
            parent[b as usize] = a;
        }
    };
    for t in g.tri_verts.as_chunks::<3>().0 {
        join(t[0], t[1]);
        join(t[0], t[2]);
    }
    for (&a, &b) in g.merge_from_vert.iter().zip(&g.merge_to_vert) {
        join(a, b);
    }
    let tris = g.tri_verts.len() / 3;
    let mut which: HashMap<u32, usize> = HashMap::new();
    let mut of_tri = Vec::with_capacity(tris);
    for t in 0..tris {
        let root = find(&mut parent, g.tri_verts[3 * t]);
        let next = which.len();
        of_tri.push(*which.entry(root).or_insert(next));
    }
    if which.len() <= 1 {
        return if tris == 0 { vec![] } else { vec![m.clone()] };
    }
    let mut members: Vec<Vec<usize>> = vec![vec![]; which.len()];
    for (t, &c) in of_tri.iter().enumerate() {
        members[c].push(t);
    }
    let runs = g.run_index.len().saturating_sub(1);
    let run_of = |t: usize| (0..runs).find(|&r| (g.run_index[r + 1] as usize) > 3 * t).unwrap_or(0);
    let parts = members
        .par_iter()
        .filter_map(|ts| {
            let mut remap: HashMap<u32, u32> = HashMap::new();
            let mut out = MeshGL { num_prop: g.num_prop, tolerance: g.tolerance, ..Default::default() };
            let mut last_run = usize::MAX;
            for &t in ts {
                let r = if runs > 0 { run_of(t) } else { 0 };
                if runs > 0 && r != last_run {
                    out.run_index.push(out.tri_verts.len() as u32);
                    out.run_original_id.push(g.run_original_id[r]);
                    if g.run_transform.len() >= 12 * (r + 1) {
                        out.run_transform.extend_from_slice(&g.run_transform[12 * r..12 * r + 12]);
                    }
                    if let Some(&f) = g.run_flags.get(r) {
                        out.run_flags.push(f);
                    }
                    last_run = r;
                }
                for k in 0..3 {
                    let v = g.tri_verts[3 * t + k];
                    let n = *remap.entry(v).or_insert_with(|| {
                        out.vert_properties
                            .extend_from_slice(&g.vert_properties[v as usize * stride..(v as usize + 1) * stride]);
                        (out.vert_properties.len() / stride - 1) as u32
                    });
                    out.tri_verts.push(n);
                }
                if let Some(&f) = g.face_id.get(t) {
                    out.face_id.push(f);
                }
            }
            if runs > 0 {
                out.run_index.push(out.tri_verts.len() as u32);
            }
            for (&a, &b) in g.merge_from_vert.iter().zip(&g.merge_to_vert) {
                if let (Some(&a), Some(&b)) = (remap.get(&a), remap.get(&b)) {
                    out.merge_from_vert.push(a);
                    out.merge_to_vert.push(b);
                }
            }
            let piece = Manifold::from_mesh_gl(&out);
            (piece.status() == Error::NoError && !piece.is_empty()).then_some(piece)
        })
        .collect::<Vec<_>>();
    // Built again from their faces, the parts must hold what the whole did;
    // where they do not (a corner the export could not say was shared),
    // the library's own split, slow but sure.
    let whole = m.volume();
    let sum: f64 = parts.iter().map(|p| p.volume()).sum();
    if (sum - whole).abs() <= 1e-4 * whole.abs().max(1.0) {
        parts
    } else {
        m.decompose()
    }
}

/// `m` with any place where it crosses itself sorted out by the robust
/// engine: booleans on a solid that crosses itself do not add up (a part
/// and the rest come out with more room between them than the whole had).
fn untangled(g: &MeshGL) -> Option<Manifold> {
    let soup = Manifold::from_mesh_gl_robust(g);
    if soup.status() != Error::NoError || soup.is_empty() {
        return None;
    }
    // Cut to a box round itself: a real boolean, so the crossings are
    // worked out (a union with nothing would hand the soup straight back).
    let bb = soup.bounding_box();
    let size = MVec3::new(bb.max.x - bb.min.x + 2.0, bb.max.y - bb.min.y + 2.0, bb.max.z - bb.min.z + 2.0);
    let cube = Manifold::cube(size, false).translate(MVec3::new(bb.min.x - 1.0, bb.min.y - 1.0, bb.min.z - 1.0));
    let whole = soup.intersection_with_engine(&cube, BooleanEngine::Robust);
    let m = Manifold::from_mesh_gl(&whole.get_mesh_gl(0));
    (m.status() == Error::NoError && !m.is_empty() && m.volume() > 1e-6).then_some(m)
}

/// `solid` with `bits` joined on, and the bits that would not join it (they
/// only touch it at an edge or a corner, or not at all): those would print as
/// loose bits of the piece.
fn glue_on(solid: &Manifold, bits: Vec<Manifold>) -> (Manifold, Vec<Manifold>) {
    let parts = split_up(solid).len();
    let mut all = bits.clone();
    all.push(solid.clone());
    let whole = union_all(all);
    if split_up(&whole).len() <= parts {
        return (whole, vec![]);
    }
    let mut out = solid.clone();
    let mut left = vec![];
    for bit in bits {
        let joined = out.union(&bit);
        if split_up(&joined).len() <= parts {
            out = joined;
        } else {
            left.push(bit);
        }
    }
    (out, left)
}

/// `mesh` without the specks (under [`SPECK_MM3`]) that only touch the rest
/// of it at an edge or a corner: in the file, and on the plate, they would
/// be loose bits. Also the room they took (mm³).
fn without_specks(mesh: Mesh) -> (Mesh, f32) {
    let n = mesh.pos.len();
    let mut parent: Vec<u32> = (0..n as u32).collect();
    fn find(p: &mut [u32], mut x: u32) -> u32 {
        while p[x as usize] != x {
            p[x as usize] = p[p[x as usize] as usize];
            x = p[x as usize];
        }
        x
    }
    for t in &mesh.tris {
        for k in 1..3 {
            let (a, b) = (find(&mut parent, t[0]), find(&mut parent, t[k]));
            parent[b as usize] = a;
        }
    }
    let root: Vec<u32> = mesh.tris.iter().map(|t| find(&mut parent, t[0])).collect();
    let mut volume: HashMap<u32, f64> = HashMap::new();
    let o = mesh.pos.first().copied().unwrap_or([0.0; 3]);
    for (t, r) in mesh.tris.iter().zip(&root) {
        let [a, b, c] = t.map(|v| geom::sub(mesh.pos[v as usize], o));
        *volume.entry(*r).or_default() += geom::dot(a, geom::cross(b, c)) as f64 / 6.0;
    }
    if volume.len() < 2 || !volume.values().any(|&v| v >= SPECK_MM3) {
        return (mesh, 0.0);
    }
    let small: HashSet<u32> = volume.iter().filter(|(_, &v)| v < SPECK_MM3).map(|(&r, _)| r).collect();
    if small.is_empty() {
        return (mesh, 0.0);
    }
    let gone: f64 = small.iter().map(|r| volume[r]).sum();
    let keep: Vec<bool> = root.iter().map(|r| !small.contains(r)).collect();
    let tris = mesh.tris.iter().zip(&keep).filter(|x| *x.1).map(|x| *x.0).collect();
    let origin = mesh.origin.iter().zip(&keep).filter(|x| *x.1).map(|x| *x.0).collect();
    (Mesh { pos: mesh.pos, tris, origin }, gone as f32)
}

/// `m`'s surface for rays.
fn surface_of(m: &Manifold) -> (TriSoup, Bvh) {
    let g = m.get_mesh_gl(0);
    let stride = g.num_prop as usize;
    let at = |v: u32| {
        let v = v as usize * stride;
        [g.vert_properties[v], g.vert_properties[v + 1], g.vert_properties[v + 2]]
    };
    let mut soup = TriSoup::default();
    for (i, t) in g.tri_verts.as_chunks::<3>().0.iter().enumerate() {
        soup.push(t.map(at), 0, i as u32);
    }
    let bvh = Bvh::build(&soup);
    (soup, bvh)
}

/// Points of `m` to cast rays from: its corners, the middle of every edge
/// and of every face, so nothing the size of a face slips between them.
fn corners_of(m: &Manifold) -> Vec<Vec3> {
    let g = m.get_mesh_gl(0);
    let pos: Vec<Vec3> = g.vert_properties.chunks_exact(g.num_prop as usize).map(|v| [v[0], v[1], v[2]]).collect();
    let mut out = pos.clone();
    for t in g.tri_verts.as_chunks::<3>().0 {
        let c = t.map(|v| pos[v as usize]);
        out.push(geom::scale(geom::add(geom::add(c[0], c[1]), c[2]), 1.0 / 3.0));
        for k in 0..3 {
            out.push(geom::scale(geom::add(c[k], c[(k + 1) % 3]), 0.5));
        }
    }
    out
}

/// Whether going `d` from every one of `pts` (a hair off first) meets
/// nothing of `surface`. A face the way runs along, as walls shared with a
/// prism do, stops nothing sliding past it: the ray goes on beyond it.
fn clear_of(pts: &[Vec3], surface: &(TriSoup, Bvh), d: Vec3) -> bool {
    pts.iter().all(|&p| {
        let mut o = geom::add(p, geom::scale(d, 0.01));
        for _ in 0..16 {
            match surface.1.raycast(&surface.0, o, d) {
                None => return true,
                // A face it runs along stops nothing; one it leaves at its
                // very start (it lies on it) neither: on beyond either.
                Some(h) if geom::dot(h.normal, d).abs() < 0.1 || (h.t < 0.002 && geom::dot(h.normal, d) > 0.0) => {
                    o = geom::add(h.point, geom::scale(d, 0.01))
                }
                Some(_) => return false,
            }
        }
        false
    })
}

/// How many glued pieces made it into the kit.
/// Pieces that wait for one another round a ring (a crumb joined onto a
/// piece brings the pieces it waited for along) leave no order to build in.
/// In each ring the smallest piece is set in place by hand, after all the
/// others; how many that took.
fn unwait(built: &mut [Built]) -> usize {
    let n = built.len();
    let live: Vec<bool> = built.iter().map(|b| !b.solid.is_empty()).collect();
    let volume: Vec<f64> = built.iter().map(|b| if b.solid.is_empty() { 0.0 } else { b.solid.volume() }).collect();
    let mut by_hand = 0;
    // A ring through `i`, if any: the pieces on it.
    let ring = |built: &[Built], i: usize| -> Option<Vec<usize>> {
        let mut prev = vec![usize::MAX; n];
        let mut todo = std::collections::VecDeque::new();
        for &a in &built[i].after {
            if a < n && live[a] && prev[a] == usize::MAX {
                prev[a] = i;
                todo.push_back(a);
            }
        }
        while let Some(x) = todo.pop_front() {
            if x == i {
                let mut path = vec![i];
                let mut y = prev[i];
                while y != i {
                    path.push(y);
                    y = prev[y];
                }
                return Some(path);
            }
            for &a in &built[x].after {
                if a < n && live[a] && prev[a] == usize::MAX {
                    prev[a] = x;
                    todo.push_back(a);
                }
            }
        }
        None
    };
    for i in (0..n).filter(|&i| live[i]) {
        while let Some(path) = ring(built, i) {
            let Some(&least) = path.iter().min_by(|&&a, &&b| volume[a].total_cmp(&volume[b])) else { break };
            // Last, by hand: no one waits for it, and it waits for those round it.
            for b in built.iter_mut() {
                b.after.retain(|&a| a != least);
            }
            built[least].insert = None;
            for &p in &path {
                if p != least && !built[least].after.contains(&p) {
                    built[least].after.push(p);
                }
            }
            by_hand += 1;
        }
    }
    by_hand
}

fn report_glued(ctx: &mut Ctx) {
    ctx.report.glued = ctx.glued.iter().filter(|&&i| !ctx.built[i].solid.is_empty()).count();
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
/// The part of each model triangle that is on the solid's surface: where
/// shells overlap (a handle pushed into a frame) the rest of it lies inside.
type Exposed = HashMap<u32, Vec<[Vec3; 3]>>;

fn exposed(mesh: &Mesh) -> Exposed {
    let mut out: Exposed = HashMap::new();
    for (t, &o) in mesh.tris.iter().zip(&mesh.origin) {
        if o != NONE {
            out.entry(o).or_default().push(t.map(|v| mesh.pos[v as usize]));
        }
    }
    out
}

/// What a way in is checked against: the solid's own surface where shells
/// overlap (`ex`), and what is in place by then (`view`; the whole model
/// when `None`). Parts cut off at this level go on after its inlays, so
/// they are not in the view.
struct Look<'a> {
    ex: &'a Exposed,
    view: Option<&'a (TriSoup, Bvh)>,
}

fn unreached(s: &Surface, tris: &[u32], d: Vec3, look: &Look) -> Vec<u32> {
    let ex = look.ex;
    tris.par_iter()
        .copied()
        .filter(|&t| {
            if geom::dot(s.normal[t as usize], d) < MIN_COS {
                return true;
            }
            // Only what shows has to be seen: the face where it is on the
            // solid's surface, not where another shell covers it.
            let whole = [s.corners(t)];
            let parts = ex.get(&t).map_or(&whole[..], Vec::as_slice);
            !parts.iter().all(|c| {
                let m = geom::scale(geom::add(geom::add(c[0], c[1]), c[2]), 1.0 / 3.0);
                // The centre, the corners and the middle of each edge: a border
                // tucked under a bulge (a leg over a belly) shows only there.
                let pull = |p: Vec3| geom::add(geom::scale(p, 0.99), geom::scale(m, 0.01));
                let few = std::iter::once(m)
                    .chain(c.iter().map(|&p| pull(p)))
                    .chain((0..3).map(|k| pull(geom::scale(geom::add(c[k], c[(k + 1) % 3]), 0.5))))
                    .all(|p| s.open_above(look, p, d))
                    // Right on the edge too: something leaning over the
                    // border by less than the pull would slip past those.
                    && c.iter()
                        .copied()
                        .chain((0..3).map(|k| geom::scale(geom::add(c[k], c[(k + 1) % 3]), 0.5)))
                        .all(|p| s.open_from_edge(look, p, d));
                // A large face (a low-poly model's) gets a point about every
                // millimetre too, or an overhang could slip between those.
                let n = (geom::longest_edge(c) / SAMPLE_MM).ceil().min(24.0) as usize;
                few && (n <= 2
                    || (0..=n).all(|i| {
                        (0..=n - i).all(|j| {
                            let (a, b) = (i as f32 / n as f32, j as f32 / n as f32);
                            let q = geom::at(c, [1.0 - a - b, a, b]);
                            s.open_above(look, pull(q), d)
                        })
                    }))
            })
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
    look: &Look,
    tris: Vec<u32>,
    cos_theta: f32,
    level: usize,
    out: &mut Vec<(Vec<u32>, Vec3)>,
    lost: &mut Vec<u32>,
) {
    let (d, _) = best_direction(s, &tris);
    let bad = unreached(s, &tris, d, look);
    if bad.is_empty() {
        out.push((tris, d));
        return;
    }
    // The way that faces the patch best can be blocked (a gear tooth's flank
    // looks straight at the next tooth) where one leaning away is clear.
    let (d, bad) = {
        let (u, w) = across(d);
        // Ranked by what they do for the hidden faces alone (a few, mostly);
        // only the winner is checked over the whole patch.
        let mut best = (area_of(s, bad.iter().copied()), d);
        for tilt in [0.5f32, 0.9, 1.15] {
            for k in 0..8 {
                let a = k as f32 * std::f32::consts::FRAC_PI_4;
                let c = geom::normalize(geom::add(
                    geom::scale(d, tilt.cos()),
                    geom::scale(geom::add(geom::scale(u, a.cos()), geom::scale(w, a.sin())), tilt.sin()),
                ));
                // Only ways that still see every face of the patch.
                if tris.iter().any(|&t| geom::dot(s.normal[t as usize], c) < MIN_COS) {
                    continue;
                }
                let hidden = area_of(s, unreached(s, &bad, c, look));
                if hidden < best.0 {
                    best = (hidden, c);
                }
            }
            if best.0 == 0.0 {
                break;
            }
        }
        let mut chosen = (d, bad);
        if best.1 != d {
            let now = unreached(s, &tris, best.1, look);
            // Leaning may hide faces the first way saw: keep it only if it hides less.
            if area_of(s, now.iter().copied()) < area_of(s, chosen.1.iter().copied()) {
                chosen = (best.1, now);
            }
        }
        chosen
    };
    if bad.is_empty() {
        out.push((tris, d));
        return;
    }
    if level >= 6 || tris.len() == 1 {
        // As fine as it goes: keep what this direction reaches, if it holds together.
        let bad: HashSet<u32> = bad.into_iter().collect();
        let good: HashSet<u32> = tris.iter().copied().filter(|t| !bad.contains(t)).collect();
        for part in components(s, &good, false) {
            if unreached(s, &part, d, look).is_empty() {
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
        plan_patch(s, look, tris, finer, level + 1, out, lost);
    } else {
        for c in clusters {
            plan_patch(s, look, c, finer, level + 1, out, lost);
        }
    }
}

/// The prism of a patch along `d`, and its pocket. The prism is the patch
/// lifted by `LIFT` on top, the same surface sunk by the depth the model
/// allows at each corner below, and straight walls along `d` round its
/// border. The pocket is the same with its border pushed out by the
/// clearance across `d` and its floor sunk by it: still a prism along `d`, so
/// the inlay slides in.
/// The solid's surface triangles on each model triangle (see [`Exposed`]), by index into `mesh`.
type OnSurface = HashMap<u32, Vec<u32>>;

fn on_surface(mesh: &Mesh) -> OnSurface {
    let mut out: OnSurface = HashMap::new();
    for (i, &o) in mesh.origin.iter().enumerate() {
        if o != NONE {
            out.entry(o).or_default().push(i as u32);
        }
    }
    out
}

/// The prism of the patch `tris` along `d`, and its pocket. Where another
/// shell covers part of the patch, it is built on what of the patch is on the
/// solid's surface (`mesh`), so that shell stays out of it, as the way in was
/// checked only from there; otherwise on the model's own triangles, whose
/// prism is cleaner than one on the slivers the booleans leave.
fn prisms(
    s: &Surface,
    mesh: &Mesh,
    on: &OnSurface,
    tris: &[u32],
    d: Vec3,
    p: &AssembleParams,
) -> Option<(Manifold, Manifold)> {
    let shown = |t: u32| -> f32 {
        on.get(&t).map_or(0.0, |sub| {
            sub.iter().map(|&i| geom::area(&mesh.tris[i as usize].map(|v| mesh.pos[v as usize]))).sum()
        })
    };
    let covered = tris.iter().any(|&t| shown(t) < 0.999 * s.area[t as usize]);
    let (src, faces_in): (&[Vec3], Vec<[u32; 3]>) = if covered {
        (&mesh.pos, tris.iter().filter_map(|t| on.get(t)).flatten().map(|&i| mesh.tris[i as usize]).collect())
    } else {
        (&s.pos, tris.iter().map(|&t| s.tris[t as usize]).collect())
    };
    if faces_in.is_empty() {
        return None;
    }
    let mut local: HashMap<u32, u32> = HashMap::new();
    let mut verts: Vec<u32> = vec![];
    for x in &faces_in {
        for &v in x {
            local.entry(v).or_insert_with(|| {
                verts.push(v);
                verts.len() as u32 - 1
            });
        }
    }
    let at = |v: u32| src[v as usize];
    let inside: HashSet<(u32, u32)> =
        faces_in.iter().flat_map(|x| (0..3).map(move |k| (x[k], x[(k + 1) % 3]))).collect();
    let n = verts.len() as u32;
    let depth: Vec<f32> = verts
        .par_iter()
        .map(|&v| {
            let q = at(v);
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
    for &x in &faces_in {
        let l = x.map(|v| local[&v]);
        faces.push(l);
        faces.push([l[0] + n, l[2] + n, l[1] + n]);
        for k in 0..3 {
            if !inside.contains(&(x[(k + 1) % 3], x[k])) {
                let (a, b) = (l[k], l[(k + 1) % 3]);
                faces.push([a, a + n, b + n]);
                faces.push([a, b + n, b]);
                let edge = geom::sub(at(verts[b as usize]), at(verts[a as usize]));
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
            pos.push(geom::add(geom::add(at(v), geom::scale(d, LIFT)), shift[k]));
        }
        for (k, &v) in verts.iter().enumerate() {
            pos.push(geom::add(geom::sub(at(v), geom::scale(d, depth[k] + grow)), shift[k]));
        }
        // Slivers the booleans left on the surface can fold the prism onto
        // itself, and a solid that crosses itself does not cut the model into
        // two halves that fit: the robust engine sorts the crossings out.
        let g = gl(&pos, &faces, vec![]);
        let m = Manifold::from_mesh_gl(&g);
        if m.status() != Error::NoError || m.is_empty() || m.volume() <= 0.0 {
            return None;
        }
        // A solid that crosses itself does not even take itself away to nothing.
        if m.difference(&m).volume() < 1e-4 {
            return Some(m);
        }
        untangled(&g).or(Some(m))
    };
    let prism = build(0.0)?;
    // No clearance: the pocket is the prism itself, the very same solid.
    if p.clearance_mm <= 0.0 {
        return Some((prism.clone(), prism));
    }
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
    w: &'a Watch<'a>,
    model_id: i32,
    built: Vec<Built>,
    pins: Vec<PinJoin>,
    report: AssembleReport,
    /// Pieces glued in place (see [`AssembleParams::exact_paint`]).
    glued: HashSet<usize>,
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
/// A part cut off at a plane, what is left, and the plane (normal, point).
type Cut = (Manifold, Manifold, Vec3, Vec3);

/// A part of `m` that hides paint (`hidden`, faces no way in reaches) cut
/// off at a plane so the paint shows: the plane lies between the paint and
/// what the rays from it run into, and the part has to come off straight.
/// The paint must then show (mostly) from the way it faces.
fn relief(ctx: &Ctx, m: &Manifold, hidden: &[u32], look: &Look) -> Option<Cut> {
    let s = ctx.s;
    let set: HashSet<u32> = hidden.iter().copied().collect();
    // In pieces a few millimetres across: a large patch curls round what
    // covers it, a small one has a plane between them.
    let mut groups: Vec<Vec<u32>> = vec![];
    for comp in components(s, &set, false) {
        let mut left: HashSet<u32> = comp.iter().copied().collect();
        let mut order = comp;
        order.sort_by(|&a, &b| s.area[b as usize].total_cmp(&s.area[a as usize]).then(a.cmp(&b)));
        for seed in order {
            if !left.remove(&seed) {
                continue;
            }
            let c0 = s.centroid[seed as usize];
            let mut chunk = vec![seed];
            let mut k = 0;
            while k < chunk.len() {
                let t = chunk[k];
                k += 1;
                for &u in &s.across[t as usize] {
                    if u != NONE && geom::len(geom::sub(s.centroid[u as usize], c0)) < RELIEF_MM && left.remove(&u) {
                        chunk.push(u);
                    }
                }
            }
            groups.push(chunk);
        }
    }
    groups.sort_by(|a, b| area_of(s, b.iter().copied()).total_cmp(&area_of(s, a.iter().copied())));
    let (soup, bvh) = look.view.map_or((&s.soup, &s.bvh), |v| (&v.0, &v.1));
    for patch in groups.into_iter().take(8) {
        if area_of(s, patch.iter().copied()) < 8.0 {
            break;
        }
        let (d, _) = best_direction(s, &patch);
        // What the paint looks out on: the points the rays run into.
        let paint: Vec<Vec3> = patch.iter().map(|&t| s.centroid[t as usize]).collect();
        let over: Vec<Vec3> = paint
            .iter()
            .filter_map(|&p| bvh.raycast(soup, geom::add(p, geom::scale(d, 0.01)), d))
            .filter(|h| h.t > 0.002)
            .map(|h| h.point)
            .collect();
        if over.len() < 3 {
            continue;
        }
        let mean = |v: &[Vec3]| geom::scale(v.iter().fold([0.0; 3], |a, &p| geom::add(a, p)), 1.0 / v.len() as f32);
        let towards = geom::normalize(geom::sub(mean(&over), mean(&paint)));
        for n in [towards, d] {
            let top = paint.iter().map(|&p| geom::dot(p, n)).fold(f32::MIN, f32::max);
            let low = over.iter().map(|&p| geom::dot(p, n)).fold(f32::MAX, f32::min);
            if low <= top + 0.5 {
                continue;
            }
            let off = 0.5 * (top + low);
            let half = m.trim_by_plane(mv(n), off as f64);
            if half.status() != Error::NoError || half.is_empty() {
                continue;
            }
            // The part holding most of what was in the way.
            let inside = |b: &manifold_rust::types::Box, p: Vec3| {
                (p[0] as f64) >= b.min.x - 0.01
                    && (p[0] as f64) <= b.max.x + 0.01
                    && (p[1] as f64) >= b.min.y - 0.01
                    && (p[1] as f64) <= b.max.y + 0.01
                    && (p[2] as f64) >= b.min.z - 0.01
                    && (p[2] as f64) <= b.max.z + 0.01
            };
            let Some(part) = split_up(&half).into_iter().max_by_key(|part| {
                let b = part.bounding_box();
                over.iter().filter(|&&q| inside(&b, q)).count()
            }) else {
                continue;
            };
            if part.volume() > 0.5 * m.volume() {
                continue;
            }
            let Some(rest) = ok(m.difference(&part)) else { continue };
            if !comes_off(&part, &rest, n) {
                continue;
            }
            // With it off, the paint has to show.
            let gone: HashSet<u32> = faces_on(&part, ctx.model_id);
            let mut view = TriSoup::default();
            for (t, c) in soup.corners.iter().enumerate().take(s.tris.len()) {
                if !gone.contains(&(t as u32)) {
                    view.push(*c, 0, t as u32);
                }
            }
            let bvh2 = Bvh::build(&view);
            let pair = (view, bvh2);
            let then = Look { ex: look.ex, view: Some(&pair) };
            let still = area_of(s, unreached(s, &patch, d, &then));
            if still > 0.5 * area_of(s, patch.iter().copied()) {
                continue;
            }
            let c = geom::sub(mean(&paint), geom::scale(n, geom::dot(mean(&paint), n) - off));
            return Some((part, rest, n, c));
        }
    }
    None
}

fn cut_off(ctx: &Ctx, m: &Manifold, on_m: &HashSet<u32>, patch: &[u32], colour: u8) -> Option<Cut> {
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
        // The cut's face is where the plane crosses the solid; round this
        // border it has to be the border itself. Material the plane slices
        // through there (a hollow inside, the next leg) makes no clean part:
        // seen on the surface in a moment, before booleans on the whole solid.
        let reach = size * 0.5 + tol;
        let stray = on_m.par_iter().any(|&t| {
            let p = s.corners(t);
            let d = p.map(|q| geom::dot(geom::sub(q, c), n));
            if d.iter().all(|&x| x >= 0.0) || d.iter().all(|&x| x <= 0.0) {
                return false;
            }
            let mut cross = [0.0f32; 3];
            let mut k = 0.0;
            for i in 0..3 {
                let j = (i + 1) % 3;
                if (d[i] < 0.0) != (d[j] < 0.0) {
                    let f = d[i] / (d[i] - d[j]);
                    cross = geom::add(cross, geom::add(p[i], geom::scale(geom::sub(p[j], p[i]), f)));
                    k += 1.0;
                }
            }
            let mid = geom::scale(cross, 1.0 / k);
            geom::len(geom::sub(mid, c)) <= reach && segment_distance(&any_border, flat(mid)) > tol
        });
        if stray {
            continue;
        }
        let half = m.trim_by_plane(mv(n), off as f64);
        if half.status() != Error::NoError || half.is_empty() {
            continue;
        }
        for part in split_up(&half) {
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
/// Whether `piece`'s separate parts, going in along `-d`, each stand in the
/// way of another one: no order puts them in.
fn interlocked(piece: &Manifold, d: Vec3) -> bool {
    let parts: Vec<Manifold> = split_up(piece).into_iter().filter(|p| p.volume() > 1e-3).collect();
    parts.len() > 1
        && (0..parts.len()).any(|a| {
            (a + 1..parts.len()).any(|b| !slides_past(&parts[a], &parts[b], d) && !slides_past(&parts[b], &parts[a], d))
        })
}

/// `m` cut into up to `n`×`n`×`n` cells on a grid round it: slabs first,
/// then each slab, then each column, so most cuts work on a small part.
fn cells_of(m: &Manifold, n: usize) -> Vec<Manifold> {
    let b = m.bounding_box();
    let (lo, hi) = ([b.min.x, b.min.y, b.min.z], [b.max.x, b.max.y, b.max.z]);
    let slice = |m: &Manifold, axis: usize| -> Vec<Manifold> {
        (0..n)
            .into_par_iter()
            .filter_map(|k| {
                let step = (hi[axis] - lo[axis]) / n as f64;
                let mut a = [lo[0] - 1.0, lo[1] - 1.0, lo[2] - 1.0];
                let mut z = [hi[0] + 1.0, hi[1] + 1.0, hi[2] + 1.0];
                a[axis] = if k == 0 { lo[axis] - 1.0 } else { lo[axis] + step * k as f64 };
                z[axis] = if k + 1 == n { hi[axis] + 1.0 } else { lo[axis] + step * (k + 1) as f64 };
                let cube = Manifold::cube(MVec3::new(z[0] - a[0], z[1] - a[1], z[2] - a[2]), false)
                    .translate(MVec3::new(a[0], a[1], a[2]));
                let part = m.intersection(&cube);
                (!part.is_empty() && part.volume() > 1e-9).then_some(part)
            })
            .collect()
    };
    let slabs = slice(m, 0);
    let columns: Vec<Manifold> = slabs.par_iter().flat_map(|s| slice(s, 1)).collect();
    columns.par_iter().flat_map(|c| slice(c, 2)).collect()
}

/// Whether `part` slides along `n` until it is past all of `other`
/// without meeting it (the whole way, not only its own length).
fn slides_past(part: &Manifold, other: &Manifold, n: Vec3) -> bool {
    let along = |b: &manifold_rust::types::Box| {
        (0..8)
            .map(|k| {
                let x = if k & 1 > 0 { b.max.x } else { b.min.x };
                let y = if k & 2 > 0 { b.max.y } else { b.min.y };
                let z = if k & 4 > 0 { b.max.z } else { b.min.z };
                x as f32 * n[0] + y as f32 * n[1] + z as f32 * n[2]
            })
            .fold((f32::MAX, f32::MIN), |(lo, hi), v| (lo.min(v), hi.max(v)))
    };
    let (a, b) = (along(&part.bounding_box()), along(&other.bounding_box()));
    // From where it is until its bottom is past the other's top.
    let length = (b.1 - a.0).max(0.0) + 0.5;
    // Steps no longer than a third of the piece across the way, so a graze
    // between two of them cannot slip by.
    let across = (a.1 - a.0).max(0.3);
    let steps = ((length / (across / 3.0).min(0.75)).ceil() as usize).clamp(2, 256);
    let other_bb = other.bounding_box();
    (1..=steps).into_par_iter().all(|k| {
        let moved = part.translate(mv(geom::scale(n, k as f32 * length / steps as f32)));
        !overlaps(&moved.bounding_box(), &other_bb) || moved.intersection(other).volume() < 0.05
    })
}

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
    if (ctx.w.cancelled)() {
        return None;
    }
    // Parts cut off at flat borders first: each is a whole sub-assembly.
    let mut children: Vec<(Manifold, Vec3, Vec3, u8)> = vec![];
    if ctx.p.plane_cuts && level < MAX_LEVELS {
        // Faces a cut at this level went through: they belong to no later
        // patch, or the sliver of them left behind would be cut again and again.
        let mut sliced: HashSet<u32> = HashSet::new();
        while children.len() < MAX_CUTS {
            if (ctx.w.cancelled)() {
                return None;
            }
            (ctx.w.step)(Step::Cutting { cuts: ctx.report.plane_cuts + children.len() });
            let faces = faces_on(&m, ctx.model_id);
            let others: HashSet<u32> = faces
                .iter()
                .copied()
                .filter(|&t| s.labels[t as usize] != colour && !skip.contains(&t) && !sliced.contains(&t))
                .collect();
            let mut patches = components(s, &others, true);
            patches.sort_by(|a, b| area_of(s, b.iter().copied()).total_cmp(&area_of(s, a.iter().copied())));
            patches.retain(|p| area_of(s, p.iter().copied()) >= 20.0);
            // Each try is a few booleans on the whole solid: try them all at
            // once. Every part that comes off clear of the larger ones taken
            // goes in this round (taking a part away only frees the others),
            // so many spots on a ball cost one round, not one each.
            let found: Vec<Option<(Cut, u8)>> = {
                let (ctx, m, faces) = (&*ctx, &m, &faces);
                patches
                    .par_iter()
                    .map(|patch| {
                        if (ctx.w.cancelled)() {
                            return None;
                        }
                        let label = s.labels[patch[0] as usize];
                        cut_off(ctx, m, faces, patch, label).map(|c| (c, label))
                    })
                    .collect()
            };
            let mut taken: Vec<(Cut, u8)> = vec![];
            for f in found.into_iter().flatten() {
                if children.len() + taken.len() >= MAX_CUTS {
                    break;
                }
                let bb = f.0 .0.bounding_box();
                let clear = taken.iter().all(|((other, ..), _)| {
                    !overlaps(&bb, &other.bounding_box()) || f.0 .0.intersection(other).volume() < 1e-6
                });
                if clear {
                    taken.push(f);
                }
            }
            let cut = !taken.is_empty();
            if taken.len() == 1 {
                m = taken[0].0 .1.clone();
            } else if cut {
                m = m.difference(&union_all(taken.iter().map(|((part, ..), _)| part.clone()).collect()));
            }
            let on_rest = faces_on(&m, ctx.model_id);
            for ((part, _, n, c), label) in taken {
                let on_part = faces_on(&part, ctx.model_id);
                sliced.extend(on_rest.iter().copied().filter(|t| on_part.contains(t)));
                children.push((part, n, c, label));
            }
            // With those parts gone another may come off cleanly now
            // (a belt, once the legs below it are off).
            if !cut {
                break;
            }
        }
    }

    // Inlays for the colours left on this solid. A face the cut went through
    // lies partly on the part cut off: a prism on it would reach into that part.
    // Paint hidden from every way in (under a leg, inside a fold) is reached
    // the way a slicer's cut tool would: what covers it comes off at a plane
    // as a part of its own, glued on after this level's inlays, and the
    // inlays are planned again. A few times per solid at most.
    let skip_in = skip;
    let mut reliefs = 0;
    let (surface, on, skip, mut plans, lost) = loop {
        let surface = mesh_of(&m, ctx.model_id);
        let ex = exposed(&surface);
        let on = on_surface(&surface);
        let faces: HashSet<u32> = ex.keys().copied().collect();
        let mut skip = skip_in.clone();
        let mut later: HashSet<u32> = HashSet::new();
        for (part, ..) in &children {
            let on_part = faces_on(part, ctx.model_id);
            skip.extend(on_part.iter().copied().filter(|t| faces.contains(t)));
            // Wholly on a part cut off here: that part goes on after this
            // level's inlays, so it is in nobody's way in yet.
            later.extend(on_part.into_iter().filter(|t| !faces.contains(t)));
        }
        let view: Option<(TriSoup, Bvh)> = (!later.is_empty()).then(|| {
            let mut soup = TriSoup::default();
            for t in 0..s.tris.len() as u32 {
                if !later.contains(&t) {
                    soup.push(s.corners(t), 0, t);
                }
            }
            let bvh = Bvh::build(&soup);
            (soup, bvh)
        });
        let look = Look { ex: &ex, view: view.as_ref() };
        let others: HashSet<u32> =
            faces.iter().copied().filter(|&t| s.labels[t as usize] != colour && !skip.contains(&t)).collect();
        let mut plans: Vec<(Vec<u32>, Vec3)> = vec![];
        let mut lost: Vec<u32> = vec![];
        let mut hidden: Vec<u32> = vec![];
        for patch in components(s, &others, true) {
            if printable(s, &patch, &ctx.p) {
                let before = lost.len();
                plan_patch(s, &look, patch, 0.5, 0, &mut plans, &mut lost);
                hidden.extend_from_slice(&lost[before..]);
            } else {
                lost.extend(patch);
            }
        }
        // Splitting a patch by direction can leave slivers too thin to print.
        let (keep, slivers): (Vec<_>, Vec<_>) = plans.into_iter().partition(|(tris, _)| printable(s, tris, &ctx.p));
        plans = keep;
        // A sliver beside a patch of its colour whose way also sees all of it
        // goes into that inlay instead (the band between two sides of a fold).
        let mut owner: HashMap<u32, usize> = HashMap::new();
        for (k, (tris, _)) in plans.iter().enumerate() {
            for &t in tris {
                owner.insert(t, k);
            }
        }
        for (tris, _) in slivers {
            let label = s.labels[tris[0] as usize];
            let mut beside: Vec<usize> = tris
                .iter()
                .flat_map(|&t| s.across[t as usize])
                .filter_map(|u| owner.get(&u).copied())
                .filter(|&k| s.labels[plans[k].0[0] as usize] == label)
                .collect();
            beside.sort_unstable();
            beside.dedup();
            match beside.into_iter().find(|&k| unreached(s, &tris, plans[k].1, &look).is_empty()) {
                Some(k) => {
                    for &t in &tris {
                        owner.insert(t, k);
                    }
                    plans[k].0.extend(tris);
                }
                None => lost.extend(tris),
            }
        }
        if reliefs < MAX_RELIEFS && !hidden.is_empty() {
            if let Some((part, rest, n, c)) = relief(ctx, &m, &hidden, &look) {
                let label = main_colour(s, &faces_on(&part, ctx.model_id));
                children.push((part, n, c, label));
                m = rest;
                reliefs += 1;
                continue;
            }
        }
        break (surface, on, skip, plans, lost);
    };
    // The painting kept whole: what no way in reaches is cut all the same, a
    // piece glued in place facing the way its paint does.
    let mut forced: HashSet<u32> = HashSet::new();
    let lost = if ctx.p.exact_paint && !lost.is_empty() {
        let mut left: Vec<u32> = lost;
        // By the way the faces turn, as inlays are planned: a face turned
        // away from its way would fold the prism over. The faces a way leaves
        // out are grouped again in narrower cones, each with a way of its own.
        for cone in [0.5f32, 0.8, 0.95, 0.99] {
            if left.is_empty() {
                break;
            }
            let set: HashSet<u32> = left.drain(..).collect();
            for patch in components(s, &set, true) {
                for cluster in cone_clusters(s, &patch, cone) {
                    let (d, _) = best_direction(s, &cluster);
                    let (facing, away): (Vec<u32>, Vec<u32>) =
                        cluster.into_iter().partition(|&t| geom::dot(s.normal[t as usize], d) >= MIN_COS);
                    left.extend(away);
                    for part in components(s, &facing.into_iter().collect(), true) {
                        forced.insert(part[0]);
                        plans.push((part, d));
                    }
                }
            }
        }
        left
    } else {
        lost
    };
    for t in lost {
        add_lost(&mut ctx.report, s.labels[t as usize], s.area[t as usize]);
    }
    // Largest first: they keep their whole prism.
    plans.sort_by(|a, b| area_of(s, b.0.iter().copied()).total_cmp(&area_of(s, a.0.iter().copied())));
    // Two steps per inlay: its prism and solid, then clearing it.
    let total = 2 * plans.len();
    let made = std::sync::atomic::AtomicUsize::new(0);
    (ctx.w.step)(Step::Inlays { done: 0, total });
    // Each inlay: the solid in its prism, clear of the pockets planned before it.
    // The solid in each prism, all at once: only the clearing below depends on order.
    type Prism = Option<(Manifold, Manifold)>;
    let (prisms, cut): (Vec<Prism>, Vec<Option<Manifold>>) = plans
        .par_iter()
        .map(|(tris, d)| {
            if (ctx.w.cancelled)() {
                return (None, None);
            }
            let pr = prisms(s, &surface, &on, tris, *d, &ctx.p);
            let mut cut = pr.as_ref().and_then(|(pr, _)| ok(m.intersection(pr)));
            // As deep as asked, a prism on a patch that wraps round a thin
            // part (a band round a tube) can cut it into pieces that lock
            // together: shallower, it comes out whole.
            let mut pr = pr;
            if cut.as_ref().is_some_and(|c| interlocked(c, *d)) {
                for f in [0.6, 0.35] {
                    let q = AssembleParams { depth_mm: ctx.p.depth_mm * f, ..ctx.p };
                    let shallow = prisms(s, &surface, &on, tris, *d, &q);
                    let c = shallow.as_ref().and_then(|(x, _)| ok(m.intersection(x)));
                    if c.as_ref().is_some_and(|c| !interlocked(c, *d)) {
                        (pr, cut) = (shallow, c);
                        break;
                    }
                }
            }
            let done = made.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            (ctx.w.step)(Step::Inlays { done, total });
            (pr, cut)
        })
        .unzip();
    if (ctx.w.cancelled)() {
        return None;
    }
    // Each inlay is cleared of the pockets of those planned before it that it
    // reaches. Worked out for all at once as if every earlier one were kept;
    // the few that come after one that was not are cleared again below.
    let clear = |piece: &Manifold, earlier: &[usize]| {
        earlier.iter().fold(piece.clone(), |p, &j| match &prisms[j] {
            Some((_, g)) => p.difference(g),
            None => p,
        })
    };
    let boxes: Vec<Option<_>> = prisms.iter().map(|p| p.as_ref().map(|(_, g)| g.bounding_box())).collect();
    let cleared: Vec<Option<(Manifold, Vec<usize>)>> = (0..plans.len())
        .into_par_iter()
        .map(|i| {
            let (Some(_), Some(piece)) = (&prisms[i], &cut[i]) else { return None };
            if (ctx.w.cancelled)() {
                return None;
            }
            let bb = piece.bounding_box();
            let earlier: Vec<usize> =
                (0..i).filter(|&j| cut[j].is_some() && boxes[j].as_ref().is_some_and(|b| overlaps(&bb, b))).collect();
            let done = made.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            (ctx.w.step)(Step::Inlays { done, total });
            Some((clear(piece, &earlier), earlier))
        })
        .collect();
    if (ctx.w.cancelled)() {
        return None;
    }
    let mut inlays: Vec<(usize, Manifold)> = vec![];
    let mut pockets: Vec<(usize, Manifold)> = vec![];
    let mut kept = vec![false; plans.len()];
    // Pairs (i, j) where `i` keeps the room of `j`'s pocket in its prism, and
    // `j`, cleared of `i`'s prism instead, goes in first.
    let mut gives_way: HashSet<(usize, usize)> = HashSet::new();
    // Parts of one inlay that each stand in the other's way going in.
    let locked = interlocked;
    for (i, c) in cleared.into_iter().enumerate() {
        let mut earlier_kept: Vec<usize> = vec![];
        let piece = c.and_then(|(piece, earlier)| {
            earlier_kept = earlier.iter().copied().filter(|&j| kept[j]).collect();
            if earlier.iter().all(|&j| kept[j]) {
                return Some(piece);
            }
            cut[i].as_ref().map(|p| clear(p, &earlier_kept))
        });
        match piece.and_then(ok) {
            Some(mut piece)
                if piece.volume() as f32
                    >= if forced.contains(&plans[i].0[0]) { SPECK_MM3 as f32 } else { ctx.p.min_piece_mm3 } =>
            {
                // A pocket planned before that crossed this inlay on a slant
                // and left it in parts locked together: that one gives way.
                if let (Some((pr, _)), Some(whole)) = (&prisms[i], &cut[i]) {
                    let d = plans[i].1;
                    if !earlier_kept.is_empty() && locked(&piece, d) {
                        for &j in &earlier_kept {
                            let others: Vec<usize> = earlier_kept.iter().copied().filter(|&k| k != j).collect();
                            let Some(alt) = ok(clear(whole, &others)) else { continue };
                            if locked(&alt, d) {
                                continue;
                            }
                            if let Some(at) = inlays.iter().position(|x| x.0 == j) {
                                match ok(inlays[at].1.difference(pr)) {
                                    Some(rest) => inlays[at].1 = rest,
                                    None => {
                                        inlays.remove(at);
                                    }
                                }
                            }
                            gives_way.insert((i, j));
                            piece = alt;
                            break;
                        }
                    }
                }
                kept[i] = true;
                inlays.push((i, piece));
                if let Some((_, g)) = &prisms[i] {
                    pockets.push((i, g.clone()));
                }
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
    // The body may fall apart where an inlay goes right through. With no
    // clearance the pieces rebuild the model exactly, so crumbs are not
    // dropped but go onto what they touch; with one, they float in the gap.
    let exact = ctx.p.clearance_mm <= 0.0;
    // A volume is a pass over the whole mesh: each one once, the body's included.
    let mut parts: Vec<(f32, Manifold)> = split_up(&body).into_par_iter().map(|b| (b.volume() as f32, b)).collect();
    parts.sort_by(|a, b| b.0.total_cmp(&a.0));
    let (bodies, body_crumbs): (Vec<_>, Vec<_>) = parts.into_iter().partition(|b| b.0 >= ctx.p.min_piece_mm3);
    let mut bodies: Vec<Manifold> = bodies.into_iter().map(|b| b.1).collect();
    let mut inlay_crumbs: Vec<Manifold> = vec![];
    // Parts of inlays locked with another part of theirs, with their colour.
    let mut tangled: Vec<(Manifold, u8)> = vec![];
    if !exact {
        ctx.report.crumbs += body_crumbs.len();
        ctx.report.crumbs_mm3 += body_crumbs.iter().map(|c| c.0).sum::<f32>();
    }
    let mut body_crumbs: Vec<Manifold> = body_crumbs.into_iter().map(|b| b.1).collect();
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
    let mut inlay_plan: Vec<usize> = vec![];
    for (i, piece) in inlays {
        inlay_plan.push(i);
        let (tris, d) = &plans[i];
        let area = area_of(s, tris.iter().copied());
        // How far along its way a solid reaches, from its box.
        let along = |m: &Manifold| {
            let bb = m.bounding_box();
            (0..8)
                .map(|k| {
                    let x = if k & 1 > 0 { bb.max.x } else { bb.min.x };
                    let y = if k & 2 > 0 { bb.max.y } else { bb.min.y };
                    let z = if k & 4 > 0 { bb.max.z } else { bb.min.z };
                    geom::dot([x as f32, y as f32, z as f32], *d)
                })
                .fold((f32::MAX, f32::MIN), |(lo, hi), v| (lo.min(v), hi.max(v)))
        };
        // A part with no room at all is a seam of the booleans, not a piece.
        let mut parts: Vec<(f32, Manifold)> =
            split_up(&piece).into_iter().map(|p| (p.volume() as f32, p)).filter(|p| p.0 > 1e-3).collect();
        parts.sort_by(|a, b| b.0.total_cmp(&a.0));
        let main_lo = parts.first().map_or(f32::MIN, |p| along(&p.1).0);
        let slot = s.labels[tris[0] as usize];
        let mut kept: Vec<(f32, Manifold)> = vec![];
        for (k, (volume, part)) in parts.into_iter().enumerate() {
            if k > 0 && volume < ctx.p.min_piece_mm3 {
                if !exact {
                    ctx.report.crumbs += 1;
                    ctx.report.crumbs_mm3 += volume;
                    continue;
                }
                // Wholly under the inlay along its way: the body keeps it and
                // the inlay comes to rest on it. Otherwise it rides in the
                // same prism as a part of its own, in turn by depth below.
                if along(&part).1 <= main_lo + 1e-3 {
                    inlay_crumbs.push(part);
                    continue;
                }
                ctx.report.loose_crumbs += 1;
            }
            kept.push((volume, part));
        }
        // An inlay a pocket broke into parts slides in along one way: a part
        // that would run into another going out is under it, and goes in
        // first. Two that each run into the other (a pocket crossed the inlay
        // on a slant) cannot both: the smaller is placed as a crumb is.
        // The parts of one inlay are small: slid out with real booleans.
        let mut blocked = vec![vec![false; kept.len()]; kept.len()];
        for a in 0..kept.len() {
            for b in 0..kept.len() {
                blocked[a][b] = a != b && !slides_past(&kept[a].1, &kept[b].1, *d);
            }
        }
        let under = |a: usize, b: usize| blocked[a][b];
        let mut out_of = vec![false; kept.len()];
        if exact {
            for a in 0..kept.len() {
                for b in a + 1..kept.len() {
                    if !out_of[a] && !out_of[b] && under(a, b) && under(b, a) {
                        out_of[b] = true;
                    }
                }
            }
        }
        let mut ids = vec![];
        let mut index = vec![usize::MAX; kept.len()];
        for (k, (_, part)) in kept.into_iter().enumerate() {
            if out_of[k] {
                tangled.push((part, slot));
                continue;
            }
            let id = ctx.built.len();
            let home = nearest_body(&ctx.built, &body_ids, &part);
            let glued = forced.contains(&tris[0]);
            if glued {
                ctx.glued.insert(id);
            }
            ctx.built.push(Built {
                slot,
                solid: part,
                // Glued in place: no straight way in to give.
                insert: (!glued).then(|| geom::scale(*d, -1.0)),
                after: body_ids.clone(),
                joins: vec![(home, area)],
            });
            index[k] = id;
            ids.push(id);
            ctx.report.inlays += 1;
        }
        for a in 0..index.len() {
            for b in 0..index.len() {
                if a != b && index[a] != usize::MAX && index[b] != usize::MAX && under(a, b) {
                    ctx.built[index[b]].after.push(index[a]);
                }
            }
        }
        inlay_ids.push(ids);
    }
    if exact {
        // Bits of the body that pockets cut off lie outside every prism, so
        // no inlay coming in after them can meet them. One goes onto an inlay
        // whose way in it clears (the body, and the inlays in before that
        // one); else onto the body if it stands in the way of no inlay; else
        // it is a small piece of its own, in right after the body. Rays from
        // its corners tell, against each surface once.
        let soup_of = surface_of;
        let corners = corners_of;
        let clear = clear_of;
        if !inlay_crumbs.is_empty() {
            // Only what joins the body goes onto it; a bit that would only
            // touch it at an edge is placed below as a crumb of the body.
            let (body, loose) = glue_on(&ctx.built[first].solid, std::mem::take(&mut inlay_crumbs));
            ctx.built[first].solid = body;
            body_crumbs.extend(loose);
        }
        let body_surface = soup_of(&ctx.built[first].solid);
        // Inlays planned later go in first (see below): their rank by plan.
        let mut rank: HashMap<usize, usize> = HashMap::new();
        for (a, ids) in inlay_ids.iter().enumerate() {
            for &id in ids {
                rank.insert(id, a);
            }
        }
        let inlay_boxes: Vec<(usize, _)> =
            inlay_ids.iter().flatten().map(|&i| (i, ctx.built[i].solid.bounding_box())).collect();
        let inlay_surface: HashMap<usize, (TriSoup, Bvh)> =
            inlay_boxes.par_iter().map(|(i, _)| (*i, soup_of(&ctx.built[*i].solid))).collect();
        let way_out = |i: usize| ctx.built[i].insert.map(|d| geom::scale(d, -1.0));
        let axes: [Vec3; 6] =
            [[1.0, 0.0, 0.0], [-1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, -1.0, 0.0], [0.0, 0.0, 1.0], [0.0, 0.0, -1.0]];
        // Where a crumb goes: onto a piece, a piece of its own, or (a speck
        // in the way of an inlay wherever it goes) nowhere.
        type Home = Result<usize, Option<(Vec<usize>, Vec<usize>, Vec3)>>;
        // A box and the room it sweeps going `d` right out of the model.
        type Span = ([f64; 3], [f64; 3]);
        let mb = m.bounding_box();
        let reach =
            ((mb.max.x - mb.min.x).powi(2) + (mb.max.y - mb.min.y).powi(2) + (mb.max.z - mb.min.z).powi(2)).sqrt();
        let span = |b: &manifold_rust::types::Box, d: Option<Vec3>| -> Span {
            let (lo, hi) = ([b.min.x, b.min.y, b.min.z], [b.max.x, b.max.y, b.max.z]);
            let s = d.map_or([0.0; 3], |d| [d[0] as f64 * reach, d[1] as f64 * reach, d[2] as f64 * reach]);
            (std::array::from_fn(|a| lo[a].min(lo[a] + s[a])), std::array::from_fn(|a| hi[a].max(hi[a] + s[a])))
        };
        let meet = |a: &Span, b: &Span| (0..3).all(|k| a.0[k] <= b.1[k] && b.0[k] <= a.1[k]);
        let still: Vec<(usize, Span)> = inlay_boxes.iter().map(|(i, b)| (*i, span(b, None))).collect();
        // Where each inlay passes on its way in.
        let path: HashMap<usize, Span> = inlay_boxes.iter().map(|(i, b)| (*i, span(b, way_out(*i)))).collect();
        let crumbs: Vec<(Manifold, u8)> = body_crumbs.into_iter().map(|c| (c, colour)).chain(tangled).collect();
        let homes: Vec<Home> = crumbs
            .par_iter()
            .map(|(c, _)| {
                let bb = c.bounding_box();
                let here = span(&bb, None);
                let pts = corners(c);
                let mut near: Vec<(usize, f64)> =
                    inlay_boxes.iter().map(|(i, b)| (*i, overlap_volume(&bb, b))).filter(|x| x.1 > 0.0).collect();
                near.sort_by(|a, b| b.1.total_cmp(&a.1));
                // Inlays whose way in passes it: in their way if it is there first.
                let crossing: Vec<usize> = inlay_boxes.iter().map(|x| x.0).filter(|i| meet(&path[i], &here)).collect();
                let in_way_of =
                    |i: usize| way_out(i).is_some_and(|d| !clear(&pts, &inlay_surface[&i], geom::scale(d, -1.0)));
                for &(k, _) in &near {
                    let Some(d) = way_out(k) else { continue };
                    // On `k` it goes the way `k` goes: clear of the body and of
                    // every inlay in before `k` anywhere along that way.
                    let gone = span(&bb, Some(d));
                    let before = |j: usize| j != k && rank[&j] > rank[&k];
                    if clear(&pts, &body_surface, d)
                        && still
                            .iter()
                            .all(|(j, b)| !before(*j) || !meet(&gone, b) || clear(&pts, &inlay_surface[j], d))
                    {
                        return Ok(k);
                    }
                }
                // On the body, out of the way of every inlay that passes it.
                let blocks: Vec<usize> = crossing.iter().copied().filter(|&i| in_way_of(i)).collect();
                if blocks.is_empty() {
                    return Ok(first);
                }
                // A speck smaller than any nozzle prints as a piece of its own
                // is no piece: left out, and said (a cubic millimetre at most).
                if c.volume() < SPECK_MM3 {
                    return Err(None);
                }
                // Its own: in after the inlays it would block, along a way
                // that clears the body and them.
                let ways: Vec<Vec3> = near.iter().filter_map(|&(i, _)| way_out(i)).chain(axes).collect();
                let free =
                    |d: Vec3| clear(&pts, &body_surface, d) && blocks.iter().all(|j| clear(&pts, &inlay_surface[j], d));
                let way = ways
                    .iter()
                    .copied()
                    .find(|&d| free(d))
                    .or_else(|| ways.iter().copied().find(|&d| clear(&pts, &body_surface, d)))
                    .unwrap_or(axes[4]);
                // The inlays that it would meet on that way and that are not
                // in yet wait for it.
                let gone = span(&bb, Some(way));
                let wait: Vec<usize> = still
                    .iter()
                    .filter(|(j, b)| !blocks.contains(j) && meet(&gone, b))
                    .map(|(j, _)| *j)
                    .chain(near.iter().map(|x| x.0).filter(|j| !blocks.contains(j)))
                    .collect();
                Err(Some((blocks, wait, way)))
            })
            .collect();
        let mut onto: HashMap<usize, Vec<Manifold>> = HashMap::new();
        for ((c, slot), home) in crumbs.into_iter().zip(homes) {
            match home {
                Ok(i) => onto.entry(i).or_default().push(c),
                Err(None) => {
                    ctx.report.crumbs += 1;
                    ctx.report.crumbs_mm3 += c.volume() as f32;
                }
                Err(Some((blocks, wait, way))) => {
                    let id = ctx.built.len();
                    for &j in &wait {
                        ctx.built[j].after.push(id);
                    }
                    ctx.report.loose_crumbs += 1;
                    ctx.built.push(Built {
                        slot,
                        solid: c,
                        insert: Some(geom::scale(way, -1.0)),
                        after: std::iter::once(first).chain(blocks.iter().copied()).collect(),
                        joins: std::iter::once((first, 0.0)).chain(blocks.iter().map(|&j| (j, 0.0))).collect(),
                    });
                }
            }
        }
        let merged: Vec<(usize, Manifold, Vec<Manifold>)> = onto
            .into_par_iter()
            .map(|(i, bits)| {
                let (solid, loose) = glue_on(&ctx.built[i].solid, bits);
                (i, solid, loose)
            })
            .collect();
        for (i, solid, loose) in merged {
            ctx.built[i].solid = solid;
            // A bit that only touches its neighbour at an edge would print as
            // a loose bit of that piece: a piece of its own, put in with it.
            for bit in loose {
                let v = bit.volume() as f32;
                if (v as f64) < SPECK_MM3 {
                    ctx.report.crumbs += 1;
                    ctx.report.crumbs_mm3 += v;
                    continue;
                }
                ctx.report.loose_crumbs += 1;
                let (slot, insert) = (ctx.built[i].slot, ctx.built[i].insert);
                let after: Vec<usize> = ctx.built[i].after.iter().copied().chain(std::iter::once(i)).collect();
                ctx.built.push(Built { slot, solid: bit, insert, after, joins: vec![(i, 0.0)] });
            }
        }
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
        // It lies outside every prism, so no inlay sliding into its own ever
        // meets it: in right after the body and before the inlays round it,
        // it only has to clear the body. Diagonals too, should no axis do.
        let near_body = ctx.built[first].solid.intersection(&boxed);
        for x in [-1.0f32, 1.0] {
            for y in [-1.0f32, 1.0] {
                for z in [-1.0f32, 1.0] {
                    ways.push(geom::normalize([x, y, z]));
                }
            }
        }
        // The piece moves in along `w`: pulled back along -w it must clear the body.
        let insert = match ok(near_body) {
            Some(body) => ways.iter().copied().find(|&w| comes_off(&frag, &body, geom::scale(w, -1.0))),
            None => ways.first().copied(),
        };
        let share = cut_area / touching.len().max(1) as f32;
        // Every inlay here waits for it: on its way it may cross the prism
        // of one it does not touch.
        let id = ctx.built.len();
        for &i in inlay_ids.iter().flatten() {
            ctx.built[i].after.push(id);
        }
        ctx.built.push(Built {
            slot: colour,
            solid: frag,
            // With no way clear of the body, it is set in by hand.
            insert,
            after: vec![first],
            joins: touching.iter().map(|&i| (i, share)).collect(),
        });
    }
    let inlay_boxes: Vec<Vec<_>> =
        inlay_ids.iter().map(|ids| ids.iter().map(|&id| ctx.built[id].solid.bounding_box()).collect()).collect();
    for a in 0..inlay_ids.len() {
        let bb_a = &inlay_boxes[a];
        for b in a + 1..inlay_ids.len() {
            // Planned later goes in first, unless the earlier one gave way to it.
            let swap = gives_way.contains(&(inlay_plan[b], inlay_plan[a]));
            for (&ib, bb_b) in inlay_ids[b].iter().zip(&inlay_boxes[b]) {
                if bb_a.iter().any(|x| overlaps(x, bb_b)) {
                    for &ia in &inlay_ids[a] {
                        if swap {
                            ctx.built[ib].after.push(ia);
                        } else {
                            ctx.built[ia].after.push(ib);
                        }
                    }
                }
            }
        }
    }
    // Pieces glued in place go in last, by hand: nothing that slides in
    // waits for them, and they wait for everything that slides in round them.
    let glued_here: Vec<usize> = (first..ctx.built.len()).filter(|i| ctx.glued.contains(i)).collect();
    if !glued_here.is_empty() {
        let sliding: Vec<usize> =
            (first + 1..ctx.built.len()).filter(|i| !ctx.glued.contains(i) && ctx.built[*i].insert.is_some()).collect();
        for &i in &sliding {
            ctx.built[i].after.retain(|a| !glued_here.contains(a));
        }
        for &g in &glued_here {
            ctx.built[g].after.extend(sliding.iter().copied());
        }
    }
    // Last, with real booleans: every piece of this solid with a way in
    // clears the body over the last stretch of its way, where a graze the
    // rays above step over would be (further out they see all). One that
    // still rubs goes back into the body, its paint with it: nothing is lost
    // and nothing sticks. A piece that goes back makes the body bigger, in the
    // way of another it may now be: checked again until none rubs.
    for _ in 0..4 {
        let body = ctx.built[first].solid.clone();
        // The body in cells once, so each piece is cut against the little of
        // it near its way and not the whole of it.
        let cells = cells_of(&body, 4);
        let rubs: Vec<usize> = (first + 1..ctx.built.len())
            .into_par_iter()
            .filter(|&i| {
                let Some(d) = ctx.built[i].insert.map(|w| geom::scale(w, -1.0)) else { return false };
                let piece = &ctx.built[i].solid;
                if piece.is_empty() {
                    return false;
                }
                let b = piece.bounding_box();
                let size = (b.max.x - b.min.x).max(b.max.y - b.min.y).max(b.max.z - b.min.z);
                let reach = 3.0 * size + 2.0;
                let far = [d[0] as f64 * reach, d[1] as f64 * reach, d[2] as f64 * reach];
                let lo = MVec3::new(
                    b.min.x.min(b.min.x + far[0]) - 0.5,
                    b.min.y.min(b.min.y + far[1]) - 0.5,
                    b.min.z.min(b.min.z + far[2]) - 0.5,
                );
                let hi = MVec3::new(
                    b.max.x.max(b.max.x + far[0]) + 0.5,
                    b.max.y.max(b.max.y + far[1]) + 0.5,
                    b.max.z.max(b.max.z + far[2]) + 0.5,
                );
                let room = Manifold::cube(MVec3::new(hi.x - lo.x, hi.y - lo.y, hi.z - lo.z), false).translate(lo);
                let room_box = room.bounding_box();
                let near: Vec<Manifold> = cells
                    .iter()
                    .filter(|c| overlaps(&c.bounding_box(), &room_box))
                    .map(|c| c.intersection(&room))
                    .filter(|c| !c.is_empty() && c.volume() > 1e-6)
                    .collect();
                !near.is_empty() && !slides_past(piece, &union_all(near), d)
            })
            .collect();
        if rubs.is_empty() {
            break;
        }
        let mut all: Vec<Manifold> =
            rubs.iter().map(|&i| std::mem::replace(&mut ctx.built[i].solid, Manifold::empty())).collect();
        all.push(body);
        ctx.built[first].solid = union_all(all);
        ctx.report.inlays -= rubs.len().min(ctx.report.inlays);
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
        if (ctx.w.cancelled)() {
            return None;
        }
        if let Some(child) = carve(ctx, part, label, level + 1, &skip) {
            ctx.report.plane_cuts += 1;
            ctx.built[child].insert = Some(geom::scale(n, -1.0));
            ctx.built[child].joins.push((onto, cap));
            ctx.built[child].after.push(onto);
            // On after every inlay of this level: they were checked with it off.
            let level: Vec<usize> =
                inlay_ids.iter().flatten().copied().filter(|&i| !ctx.built[i].solid.is_empty()).collect();
            ctx.built[child].after.extend(level);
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

/// `parts` closed with the mesh repair (welded, repeats dropped, faces
/// oriented, holes filled), each triangle with the input triangle it comes
/// from and that one's paint; `None` when there was nothing to mend.
fn mend(parts: &[Painted]) -> Option<(Painted, Vec<u32>)> {
    use crate::mesh::{Mesh, MeshPart};
    let mut first = 0u32;
    let mut labels: Vec<u8> = vec![];
    let mesh_parts = parts
        .iter()
        .map(|p| {
            let origin = (0..p.tris.len() as u32)
                .map(|t| (first + t, [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]))
                .collect();
            first += p.tris.len() as u32;
            labels.extend(&p.labels);
            MeshPart { name: String::new(), positions: p.positions.clone(), tris: p.tris.clone(), origin: Some(origin) }
        })
        .collect();
    let mut mesh = Mesh { parts: mesh_parts, ..Default::default() };
    // As the mesh repair does it, in millimetres: stray faces off first, so
    // their open sides are not holes to cap; caps before orienting, so they
    // turn with the rest; pinched corners last.
    mesh.repair_all();
    mesh.deep_clean(crate::mesh::CLEAN_MM);
    mesh.fill_holes();
    mesh.orient();
    mesh.split_vertices(0.02);
    let r = mesh.repair;
    let changed = r.welded_vertices + r.degenerate_triangles + r.duplicate_triangles + r.fin_triangles;
    if changed + r.filled_holes + r.flipped_triangles + r.split_vertices == 0 {
        return None;
    }
    let mut out = Painted { positions: vec![], tris: vec![], labels: vec![] };
    let mut from = vec![];
    for part in mesh.parts {
        let base = out.positions.len() as u32;
        let origin = part.origin?;
        out.positions.extend(part.positions);
        for (t, (src, _)) in part.tris.iter().zip(origin) {
            out.tris.push(t.map(|v| v + base));
            out.labels.push(labels[src as usize]);
            from.push(src);
        }
    }
    Some((out, from))
}

/// The pieces of `parts` (painted surfaces in millimetres) that go together
/// by hand; see the module notes. A surface that is not closed is first
/// rebuilt closed with [`solidify`], and the report says so.
pub fn assemble(parts: &[Painted], params: AssembleParams) -> Result<(Split, AssembleReport), AssembleError> {
    assemble_watched(parts, params, &Watch::NONE)
}

/// [`assemble`], telling `w` how far it has got and stopping when it asks.
pub fn assemble_watched(
    parts: &[Painted],
    params: AssembleParams,
    w: &Watch,
) -> Result<(Split, AssembleReport), AssembleError> {
    assemble_traced(parts, params, w).map(|(split, report, _)| (split, report))
}

/// The pieces' triangles that lie on the input, for each piece: the input
/// triangle (counting through the parts) or `u32::MAX` for a face the split
/// made (a cut, a pocket's wall).
pub type Origins = Vec<Vec<u32>>;

/// [`assemble_watched`], also saying which input triangle each piece's
/// triangle lies on. A model rebuilt closed from voxels has no such link:
/// all its triangles are new.
pub fn assemble_traced(
    parts: &[Painted],
    params: AssembleParams,
    w: &Watch,
) -> Result<(Split, AssembleReport, Origins), AssembleError> {
    match assemble_closed(parts, params, w) {
        // Nearly closed (a few small holes, faces turned the wrong way): mended
        // as it is, the shape kept to the last face, before any voxels.
        Err(AssembleError::Open)
            if let Some((mended, from)) = mend(parts)
                && let Ok((split, mut report, origins)) = assemble_closed(std::slice::from_ref(&mended), params, w) =>
        {
            report.repaired = true;
            let origins = origins
                .into_iter()
                .map(|o| o.into_iter().map(|t| if t == NONE { NONE } else { from[t as usize] }).collect())
                .collect();
            Ok((split, report, origins))
        }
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
                if (w.cancelled)() {
                    return Err(AssembleError::Cancelled);
                }
                (w.step)(Step::Closing);
                let v = voxel * (1.0 + 0.07 * k as f32);
                let Some(closed) = solidify(parts, v) else { break };
                last = assemble_closed(std::slice::from_ref(&closed), params, w).map(|(split, mut report, origins)| {
                    report.solidified = Some(v);
                    let origins = origins.iter().map(|o| vec![NONE; o.len()]).collect();
                    (split, report, origins)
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

pub(crate) fn assemble_closed(
    parts: &[Painted],
    params: AssembleParams,
    w: &Watch,
) -> Result<(Split, AssembleReport, Origins), AssembleError> {
    let s = Surface::new(parts);
    if s.tris.is_empty() {
        return Err(AssembleError::Empty);
    }
    let face_ids: Vec<u32> = (0..s.tris.len() as u32).collect();
    let model = solid(&gl(&s.pos, &s.tris, face_ids));
    let mut by_shells = false;
    let model = model
        .or_else(|| {
            by_shells = true;
            shells_solid(&s)
        })
        .ok_or(AssembleError::Open)?;
    // The id manifold gave the model's triangles; `original_id` is only set
    // for meshes made with `as_original`, so read it off the mesh.
    let model_id = model.get_mesh_gl(0).run_original_id.first().map_or(-1, |&i| i as i32);
    let all: HashSet<u32> = (0..s.tris.len() as u32).collect();
    let core = params.core_slot.unwrap_or_else(|| main_colour(&s, &all));
    let mut ctx = Ctx {
        s: &s,
        p: params,
        w,
        model_id,
        built: vec![],
        pins: vec![],
        report: AssembleReport::default(),
        glued: HashSet::new(),
    };
    // Shells that overlap (a hat through a head, eyes sunk in their sockets)
    // are one solid: their union, with inner voids filled. Shells apart from
    // each other are separate solids, each carved on its own.
    let shells: Vec<Manifold> = split_up(&model).into_iter().filter(|m| m.volume() > 0.0).collect();
    let model = if shells.len() > 1 { union_all(shells) } else { shells.into_iter().next().unwrap_or(model) };
    ctx.report.model_mm3 = model.volume() as f32;
    ctx.report.repaired = by_shells;
    for body in split_up(&model).into_iter().filter(|m| m.volume() > 1e-3) {
        let faces = faces_on(&body, model_id);
        let colour = if params.core_slot.is_some() { core } else { main_colour(&s, &faces) };
        carve(&mut ctx, body, colour, 0, &HashSet::new());
    }
    if (w.cancelled)() {
        return Err(AssembleError::Cancelled);
    }
    if ctx.built.is_empty() {
        return Err(AssembleError::Empty);
    }
    report_glued(&mut ctx);
    let Ctx { mut built, pins, mut report, .. } = ctx;
    // Specks the booleans leave beside a piece (a tetrahedron of next to no
    // room) are no part of it: off, so each piece is the solid it prints as.
    for b in built.iter_mut().filter(|b| !b.solid.is_empty()) {
        let parts = split_up(&b.solid);
        if parts.len() > 1 {
            let (keep, specks): (Vec<Manifold>, Vec<Manifold>) =
                parts.into_iter().partition(|p| p.volume() >= SPECK_MM3);
            if !specks.is_empty() && !keep.is_empty() {
                report.crumbs += specks.len();
                report.crumbs_mm3 += specks.iter().map(|p| p.volume() as f32).sum::<f32>();
                b.solid = union_all(keep);
            }
        }
    }
    report.lost.sort_by_key(|l| l.0);
    report.glued += unwait(&mut built);
    // Order by colour, then largest first, as the voxel split does. A piece
    // that went back into its body (see `carve`) is none.
    let gone: Vec<bool> = built.iter().map(|b| b.solid.is_empty()).collect();
    let mut order: Vec<usize> = (0..built.len()).filter(|&i| !gone[i]).collect();
    let volumes: Vec<f64> = built.iter().map(|b| b.solid.volume()).collect();
    order.sort_by(|&a, &b| built[a].slot.cmp(&built[b].slot).then(volumes[b].total_cmp(&volumes[a])));
    let mut new_id = vec![usize::MAX; built.len()];
    for (k, &i) in order.iter().enumerate() {
        new_id[i] = k;
    }
    let meshes: Vec<(Mesh, f32)> =
        order.par_iter().map(|&i| without_specks(mesh_of(&built[i].solid, model_id))).collect();
    for (_, gone) in &meshes {
        if *gone > 0.0 {
            report.crumbs += 1;
            report.crumbs_mm3 += *gone;
        }
    }
    let meshes: Vec<Mesh> = meshes.into_iter().map(|m| m.0).collect();
    // What of the painting the kit does not hold, measured on the pieces
    // as they are: every bit of the model's surface on a piece of another
    // colour, whatever put it there (a hidden fold, a crumb that went onto
    // a neighbour, a sliver too thin to print).
    report.lost.clear();
    for (&i, mesh) in order.iter().zip(&meshes) {
        for (t, &o) in mesh.tris.iter().zip(&mesh.origin) {
            if o != NONE && s.labels[o as usize] != built[i].slot {
                add_lost(&mut report, s.labels[o as usize], geom::area(&t.map(|v| mesh.pos[v as usize])));
            }
        }
    }
    report.lost.sort_by_key(|l| l.0);
    let origins: Origins = meshes
        .iter()
        .map(|m| m.origin.iter().map(|&o| if o == NONE { NONE } else { s.source[o as usize] }).collect())
        .collect();
    let mut pieces: Vec<Piece> = order
        .iter()
        .zip(meshes)
        .map(|(&i, Mesh { pos: positions, tris, .. })| Piece {
            slot: built[i].slot,
            positions,
            tris,
            volume_mm3: volumes[i] as f32,
            contacts: vec![],
            insert: built[i].insert,
            after: built[i].after.iter().map(|&a| new_id[a]).filter(|&a| a != usize::MAX).collect(),
        })
        .collect();
    for (i, b) in built.iter().enumerate() {
        for &(j, area) in &b.joins {
            let (a, c) = (new_id[i], new_id[j]);
            if a != c && a != usize::MAX && c != usize::MAX {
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
    let pins = pins
        .into_iter()
        .filter(|j| new_id[j.pin] != usize::MAX && new_id[j.socket] != usize::MAX)
        .map(|j| PinJoin { pin: new_id[j.pin], socket: new_id[j.socket], axis: j.axis })
        .collect();
    Ok((
        Split { pieces, voxel_mm: 0.0, merged: 0, dropped: report.crumbs, pins, unpinned: 0, exact_skin: None },
        report,
        origins,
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
    fn an_open_model_is_mended_as_it_is() {
        let mut model = cube(20.0, 8, |c| u8::from(c[0] > 10.0));
        // Take one face of the cube away: two triangles off its bottom.
        model.tris.drain(0..2);
        model.labels.drain(0..2);
        let params = AssembleParams { clearance_mm: 0.0, ..Default::default() };
        let (split, report) = assemble(&[model], params).unwrap();
        // The hole is capped, not the model rebuilt from voxels: its shape stays.
        assert!(report.repaired && report.solidified.is_none(), "{report:?}");
        assert!(split.pieces.iter().all(closed));
        let total: f32 = split.pieces.iter().map(|p| p.volume_mm3).sum();
        assert!((total - 8000.0).abs() < 0.05, "{total}");
    }

    #[test]
    fn a_model_inside_out_is_turned_outwards() {
        let mut model =
            cube(20.0, 20, |c| u8::from(c[2] > 19.99 && (c[0] - 10.0).abs() < 4.0 && (c[1] - 10.0).abs() < 4.0));
        for t in &mut model.tris {
            t.swap(1, 2);
        }
        let (_, report) = assemble(&[model], AssembleParams::default()).unwrap();
        assert_eq!(report.inlays, 1, "{report:?}");
        assert!(report.lost.is_empty());
    }

    #[test]
    fn with_no_clearance_the_pieces_rebuild_the_model_exactly() {
        // Spots on every face and a band across two: inlays that meet and
        // cut each other back, and crumbs where they do.
        let model = cube(20.0, 24, |c| {
            let spot = |a: f32, b: f32| (a - 7.0).powi(2) + (b - 13.0).powi(2) < 9.0;
            if c[2] > 19.99 && spot(c[0], c[1]) || c[0] < 0.01 && spot(c[1], c[2]) {
                1
            } else if (c[1] - 4.0).abs() < 1.5 && (c[2] > 19.99 || c[0] > 19.99) {
                2
            } else {
                0
            }
        });
        let params = AssembleParams { clearance_mm: 0.0, min_piece_mm3: 4.0, ..Default::default() };
        let (split, report, origins) = assemble_traced(&[model], params, &Watch::NONE).unwrap();
        assert!(split.pieces.iter().all(closed));
        assert_eq!(report.crumbs, 0, "{report:?}");
        let total: f32 = split.pieces.iter().map(|p| p.volume_mm3).sum();
        assert!((total - 8000.0).abs() < 0.05, "{total}");
        assert!((report.model_mm3 - 8000.0).abs() < 0.01);
        // Every face on the model's surface says which triangle it lies on.
        assert_eq!(origins.len(), split.pieces.len());
        assert!(origins.iter().zip(&split.pieces).all(|(o, p)| o.len() == p.tris.len()));
        assert!(origins.iter().flatten().any(|&o| o != NONE));
    }

    #[test]
    fn a_cancelled_split_stops() {
        let model = cube(20.0, 10, |c| u8::from(c[0] > 10.0));
        let w = Watch { step: &|_| {}, cancelled: &|| true };
        assert!(matches!(assemble_watched(&[model], AssembleParams::default(), &w), Err(AssembleError::Cancelled)));
    }

    #[test]
    fn a_prism_follows_its_patch_and_its_pocket_holds_it() {
        let model = cube(20.0, 10, |_| 0);
        let s = Surface::new(&[model]);
        let top: Vec<u32> = (0..s.tris.len() as u32).filter(|&t| s.normal[t as usize][2] > 0.99).collect();
        let p = AssembleParams::default();
        let mesh = Mesh { pos: s.pos.clone(), tris: s.tris.clone(), origin: (0..s.tris.len() as u32).collect() };
        let (prism, pocket) = prisms(&s, &mesh, &on_surface(&mesh), &top, [0.0, 0.0, 1.0], &p).unwrap();
        // 20 × 20, from LIFT above down to the depth.
        assert!((prism.volume() as f32 - 400.0 * (LIFT + p.depth_mm)).abs() < 1.0);
        assert!(prism.difference(&pocket).volume() < 1e-3);
        assert!(pocket.volume() > prism.volume());
    }
}
