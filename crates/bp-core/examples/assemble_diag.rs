//! Local diagnostics for the hand-assembly split (not shipped): loads OBJ
//! models, paints them, splits them and checks that every piece is closed,
//! that the pieces do not overlap and that each one goes in along its way in,
//! in the kit's order, without running into a piece already in place.
//!
//!   cargo run --release -p bp-core --example assemble_diag -- OUT_DIR MODEL.obj[:scheme[:height_mm[:up]]]...
//!
//! Schemes: parts (bands like a figure's clothes), spots (random blobs),
//! halves (left and right), mix (parts and spots). `up` is y or z.

use bp_core::bvh::{Bvh, TriSoup};
use bp_core::geom::{self, Vec3};
use bp_core::kit::{self, Bed};
use bp_core::render::{self, Camera, Item, Style};
use bp_core::split::assemble::{assemble, AssembleParams};
use bp_core::split::{self, Painted};
use std::io::Write;

const PAL: [[u8; 3]; 8] = [
    [0xE8, 0xE2, 0xD0],
    [0xC0, 0x39, 0x2B],
    [0x29, 0x80, 0xB9],
    [0x27, 0xAE, 0x60],
    [0xF3, 0x9C, 0x12],
    [0x2C, 0x3E, 0x50],
    [0x8E, 0x44, 0xAD],
    [0x16, 0xA0, 0x85],
];

/// Positions, triangles and each triangle's `usemtl sN` slot (0 without one).
fn load_obj(path: &str, up_y: bool) -> (Vec<Vec3>, Vec<[u32; 3]>, Vec<u8>) {
    let text = std::fs::read_to_string(path).expect("read obj");
    let (mut v, mut f, mut labels) = (vec![], vec![], vec![]);
    let mut slot = 0u8;
    for line in text.lines() {
        let mut it = line.split_whitespace();
        match it.next() {
            Some("v") => {
                let p: Vec<f32> = it.take(3).map(|x| x.parse().unwrap_or(0.0)).collect();
                v.push(if up_y { [p[0], -p[2], p[1]] } else { [p[0], p[1], p[2]] });
            }
            Some("usemtl") => slot = it.next().and_then(|m| m.strip_prefix('s')?.parse().ok()).unwrap_or(0),
            Some("f") => {
                let idx: Vec<u32> = it
                    .map(|x| {
                        let i: i64 = x.split('/').next().unwrap().parse().unwrap();
                        if i < 0 {
                            (v.len() as i64 + i) as u32
                        } else {
                            (i - 1) as u32
                        }
                    })
                    .collect();
                for k in 1..idx.len().saturating_sub(1) {
                    f.push([idx[0], idx[k], idx[k + 1]]);
                    labels.push(slot);
                }
            }
            _ => {}
        }
    }
    (v, f, labels)
}

fn bounds(p: &[Vec3]) -> (Vec3, Vec3) {
    let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
    for v in p {
        lo = std::array::from_fn(|a| lo[a].min(v[a]));
        hi = std::array::from_fn(|a| hi[a].max(v[a]));
    }
    (lo, hi)
}

fn hash(p: [i32; 3], seed: u32) -> f32 {
    let mut h = (p[0] as u32).wrapping_mul(73856093)
        ^ (p[1] as u32).wrapping_mul(19349663)
        ^ (p[2] as u32).wrapping_mul(83492791)
        ^ seed;
    h ^= h >> 13;
    h = h.wrapping_mul(0x5bd1e995);
    h ^= h >> 15;
    (h & 0xffff) as f32 / 65535.0
}

/// Smooth value noise in [0, 1].
fn noise(q: Vec3, seed: u32) -> f32 {
    let c = q.map(|x| x.floor());
    let f = std::array::from_fn::<f32, 3, _>(|a| {
        let t = q[a] - c[a];
        t * t * (3.0 - 2.0 * t)
    });
    let mut acc = 0.0;
    for k in 0..8 {
        let o = [k & 1, (k >> 1) & 1, (k >> 2) & 1];
        let w: f32 = (0..3).map(|a| if o[a] == 1 { f[a] } else { 1.0 - f[a] }).product();
        acc += w * hash(std::array::from_fn(|a| c[a] as i32 + o[a]), seed);
    }
    acc
}

fn paint(scheme: &str, q: Vec3, lo: Vec3, hi: Vec3) -> u8 {
    let h = (q[2] - lo[2]) / (hi[2] - lo[2]);
    let size = hi[2] - lo[2];
    let parts = || -> u8 {
        if h < 0.08 {
            5 // boots
        } else if h < 0.42 {
            2 // trousers
        } else if h < 0.47 {
            4 // belt
        } else if h < 0.80 {
            1 // shirt
        } else {
            0 // skin
        }
    };
    let spots = || -> Option<u8> {
        let n = noise(geom::scale(q, 6.0 / size), 7);
        (n > 0.68).then(|| 3 + (noise(geom::scale(q, 2.0 / size), 3) * 3.0) as u8 % 3)
    };
    match scheme {
        "halves" => u8::from(q[0] + 0.15 * size * (q[2] / size * 9.0).sin() > (lo[0] + hi[0]) / 2.0) + 1,
        "spots" => spots().unwrap_or(0),
        "mix" => spots().unwrap_or_else(parts),
        _ => parts(),
    }
}

fn stl(path: &str, p: &split::Piece) {
    let mut f = std::io::BufWriter::new(std::fs::File::create(path).unwrap());
    writeln!(f, "solid p").unwrap();
    for t in &p.tris {
        writeln!(f, "facet normal 0 0 0\nouter loop").unwrap();
        for v in t {
            let c = p.positions[*v as usize];
            writeln!(f, "vertex {} {} {}", c[0], c[1], c[2]).unwrap();
        }
        writeln!(f, "endloop\nendfacet").unwrap();
    }
    writeln!(f, "endsolid p").unwrap();
}

/// A piece to draw: where its corners are, its triangles and its colour slot.
type Drawn<'a> = (Vec<Vec3>, &'a [[u32; 3]], u8);

fn picture(path: &str, pieces: &[Drawn], az: f32, el: f32) {
    let all: Vec<Vec3> = pieces.iter().flat_map(|p| p.0.iter().copied()).collect();
    let (lo, hi) = bounds(&all);
    let items: Vec<Item> = pieces
        .iter()
        .enumerate()
        .map(|(i, p)| Item {
            positions: &p.0,
            tris: p.1,
            rgb: PAL[p.2 as usize % PAL.len()],
            id: i as u32,
            style: Style::Normal,
        })
        .collect();
    let cam = Camera::new(az, el, lo, hi, 800, 800);
    let f = render::render(&cam, &items, 2);
    let mut out = std::fs::File::create(path).unwrap();
    write!(out, "P6\n{} {}\n255\n", f.width, f.height).unwrap();
    out.write_all(&f.rgb).unwrap();
}

fn soup_of(p: &split::Piece) -> (TriSoup, Bvh) {
    let mut s = TriSoup::default();
    for t in &p.tris {
        s.push(t.map(|v| p.positions[v as usize]), 0, 0);
    }
    let b = Bvh::build(&s);
    (s, b)
}

/// Does `p`, moving along `along` into place, run into `q`? Rays from every
/// corner of each back along the path, against the other.
fn blocked(p: &split::Piece, ps: &(TriSoup, Bvh), q: &split::Piece, qs: &(TriSoup, Bvh), along: Vec3) -> (usize, f32) {
    let back = geom::scale(along, -1.0);
    // Only a real overlap counts: the ray has to go into the other piece,
    // not graze its surface.
    let hit = |o: Vec3, d: Vec3, s: &(TriSoup, Bvh)| -> Option<f32> {
        let o2 = geom::add(o, geom::scale(d, 0.02));
        let mut c = vec![];
        s.1.ray_crossings(&s.0, o2, d, &mut c);
        c.sort_by(|a, b| a.0.total_cmp(&b.0));
        // Entering and then leaving: the depth of material crossed.
        let mut depth = 0.0;
        let mut enter: Option<f32> = None;
        for (t, sgn) in c {
            if sgn > 0 && enter.is_none() {
                enter = Some(t);
            } else if sgn < 0 {
                if let Some(e) = enter.take() {
                    depth += t - e;
                }
            }
        }
        (depth > 0.3).then_some(depth)
    };
    let mut n = 0;
    let mut worst = 0.0f32;
    for v in p.positions.iter().step_by(3) {
        if let Some(d) = hit(*v, back, qs) {
            n += 1;
            worst = worst.max(d);
            if std::env::var("WHERE").is_ok() {
                println!("      from {v:?} back {back:?}: {d:.2} mm");
            }
        }
    }
    for v in q.positions.iter().step_by(3) {
        if let Some(d) = hit(*v, along, ps) {
            n += 1;
            worst = worst.max(d);
        }
    }
    (n, worst)
}

/// Splits every triangle until no edge is longer than `max`.
fn refine(v: &mut Vec<Vec3>, f: &mut Vec<[u32; 3]>, max: f32) {
    use std::collections::HashMap;
    loop {
        let long =
            f.iter().any(|t| (0..3).any(|k| geom::len(geom::sub(v[t[k] as usize], v[t[(k + 1) % 3] as usize])) > max));
        if !long {
            return;
        }
        let mut mid: HashMap<(u32, u32), u32> = HashMap::new();
        let mut out = Vec::with_capacity(f.len() * 4);
        for t in f.iter() {
            let m: [u32; 3] = std::array::from_fn(|k| {
                let (a, b) = (t[k], t[(k + 1) % 3]);
                *mid.entry((a.min(b), a.max(b))).or_insert_with(|| {
                    v.push(geom::scale(geom::add(v[a as usize], v[b as usize]), 0.5));
                    v.len() as u32 - 1
                })
            });
            out.extend([[t[0], m[0], m[2]], [t[1], m[1], m[0]], [t[2], m[2], m[1]], [m[0], m[1], m[2]]]);
        }
        *f = out;
    }
}

/// How faithful the pieces are to the painted model, the same way for any
/// split: of the pieces' faces on the model's surface (within 0.02 mm), the
/// area in a colour other than the model's there (paint lost); and of the
/// model's surface, the area no piece face lies on (shape lost; also the
/// faces of overlapping shells inside the solid) and the whole of it.
fn fidelity(pieces: &[split::Piece], v: &[Vec3], f: &[[u32; 3]], labels: &[u8]) -> (f32, f32, f32) {
    let mut model = TriSoup::default();
    for (i, t) in f.iter().enumerate() {
        model.push(t.map(|k| v[k as usize]), 0, i as u32);
    }
    let model_bvh = Bvh::build(&model);
    let mut all = TriSoup::default();
    let (mut lost, mut on) = (0.0f32, 0.0f32);
    for p in pieces {
        for t in &p.tris {
            let c = t.map(|k| p.positions[k as usize]);
            all.push(c, 0, 0);
            let q = geom::scale(geom::add(geom::add(c[0], c[1]), c[2]), 1.0 / 3.0);
            if let Some((m, b)) = model_bvh.nearest_within(&model, q, 0.02) {
                if geom::len(geom::sub(geom::at(&model.corners[m as usize], b), q)) <= 0.02 {
                    let a = geom::area(&c);
                    on += a;
                    if labels[m as usize] != p.slot {
                        lost += a;
                    }
                }
            }
        }
    }
    let all_bvh = Bvh::build(&all);
    let (mut uncovered, mut total) = (0.0f32, 0.0f32);
    for c in &model.corners {
        let a = geom::area(c);
        total += a;
        let q = geom::scale(geom::add(geom::add(c[0], c[1]), c[2]), 1.0 / 3.0);
        let near = all_bvh
            .nearest_within(&all, q, 0.05)
            .is_some_and(|(t, b)| geom::len(geom::sub(geom::at(&all.corners[t as usize], b), q)) <= 0.05);
        if !near {
            uncovered += a;
        }
    }
    let _ = on;
    (lost, uncovered, total)
}

fn main() {
    let mut args = std::env::args().skip(1);
    let dir = args.next().expect("out dir");
    std::fs::create_dir_all(&dir).unwrap();
    let pins = std::env::var("PINS").is_ok().then(split::PinParams::default);
    for spec in args {
        let mut it = spec.split(':');
        let path = it.next().unwrap();
        let scheme = it.next().unwrap_or("parts");
        let height: f32 = it.next().and_then(|x| x.parse().ok()).unwrap_or(150.0);
        let up_y = it.next().unwrap_or("y") == "y";
        let name = format!("{}_{}", std::path::Path::new(path).file_stem().unwrap().to_string_lossy(), scheme);
        let (mut v, mut f, file_labels) = load_obj(path, up_y);
        // `paint`: the model as BlendParser painted and sized it, as it is.
        let labels: Vec<u8> = if scheme == "paint" {
            file_labels
        } else {
            let (lo, hi) = bounds(&v);
            let k = height / (hi[2] - lo[2]);
            for p in &mut v {
                *p = std::array::from_fn(|a| (p[a] - lo[a]) * k);
            }
            // Painting in BlendParser follows borders finer than a millimetre.
            if f.len() < 60_000 {
                refine(&mut v, &mut f, 2.0);
            }
            let (lo, hi) = bounds(&v);
            f.iter()
                .map(|t| {
                    let c = geom::scale(
                        geom::add(geom::add(v[t[0] as usize], v[t[1] as usize]), v[t[2] as usize]),
                        1.0 / 3.0,
                    );
                    paint(scheme, c, lo, hi)
                })
                .collect()
        };
        let painted = Painted { positions: v.clone(), tris: f.clone(), labels };
        let clearance_mm = std::env::var("CLEARANCE").ok().and_then(|c| c.parse().ok()).unwrap_or(0.15);
        let exact_paint = std::env::var("EXACT_PAINT").is_ok();
        let params = AssembleParams { pins, clearance_mm, exact_paint, ..Default::default() };
        if let Ok(vx) = std::env::var("VOXEL") {
            // The 3MF way: every point the colour of the nearest paint, the
            // model's own surface outside.
            let voxel_mm: f32 = vx.parse().unwrap_or(0.5);
            let mut soup = TriSoup::default();
            for (i, t) in f.iter().enumerate() {
                soup.push(t.map(|k| v[k as usize]), 0, i as u32);
            }
            let t0 = std::time::Instant::now();
            let labels = &painted.labels;
            let sp = split::split(
                &soup,
                |t, _| labels[t as usize],
                split::SplitParams { voxel_mm, min_piece_mm3: 0.0, exact_skin: true, ..Default::default() },
            );
            let secs = t0.elapsed().as_secs_f32();
            let sum: f32 = sp.pieces.iter().map(|p| p.volume_mm3).sum();
            let open = sp.pieces.iter().filter(|p| !split::watertight(&p.tris)).count();
            let (lost, uncovered, total) = fidelity(&sp.pieces, &v, &f, labels);
            println!(
                "{name} VOXEL {voxel_mm}: {} pieces in {secs:.1}s | volume {sum:.0} mm³ | open {open} | paint lost {lost:.0} mm² | surface not on a piece {uncovered:.0} of {total:.0} mm²",
                sp.pieces.len()
            );
            continue;
        }
        let t0 = std::time::Instant::now();
        let result = assemble(std::slice::from_ref(&painted), params);
        let secs = t0.elapsed().as_secs_f32();
        eprintln!("  split done in {secs:.1}s");
        let (split, report) = match result {
            Ok(r) => r,
            Err(e) => {
                println!("{name}: FAILED {e:?} after {secs:.1}s");
                continue;
            }
        };
        // The solid the split worked on: overlapping shells counted once.
        let model_vol = report.model_mm3;
        let mut model_soup = TriSoup::default();
        for t in &f {
            model_soup.push(t.map(|i| v[i as usize]), 0, 0);
        }
        let model_bvh = Bvh::build(&model_soup);
        let on_model = |q: Vec3| -> f32 {
            let (t, b) = model_bvh.nearest(&model_soup, q).unwrap();
            geom::len(geom::sub(geom::at(&model_soup.corners[t as usize], b), q))
        };
        let sum: f32 = split.pieces.iter().map(|p| p.volume_mm3).sum();
        {
            let (lost, uncovered, total) = fidelity(&split.pieces, &v, &f, &painted.labels);
            println!(
                "{name} measured: paint lost {lost:.0} mm² | surface not on a piece {uncovered:.0} of {total:.0} mm²"
            );
        }
        let open = split.pieces.iter().filter(|p| !split::watertight(&p.tris)).count();
        let n = split.pieces.len();
        // Pieces that take the same room (with no clearance they only touch).
        if std::env::var("OVERLAP").is_ok() {
            use manifold_rust::manifold::Manifold;
            use manifold_rust::types::MeshGL;
            let solids: Vec<Manifold> = split
                .pieces
                .iter()
                .map(|p| {
                    // Welded by position: runs of the booleans repeat corners.
                    let mut id = std::collections::HashMap::new();
                    let mut pos: Vec<f32> = vec![];
                    let remap: Vec<u32> = p
                        .positions
                        .iter()
                        .map(|v| {
                            *id.entry(v.map(f32::to_bits)).or_insert_with(|| {
                                pos.extend_from_slice(v);
                                (pos.len() / 3 - 1) as u32
                            })
                        })
                        .collect();
                    let m = Manifold::from_mesh_gl(&MeshGL {
                        num_prop: 3,
                        vert_properties: pos,
                        tri_verts: p.tris.iter().flatten().map(|&v| remap[v as usize]).collect(),
                        ..Default::default()
                    });
                    if m.status() != manifold_rust::types::Error::NoError {
                        println!("    not a solid: slot {} {:.0} mm³ ({:?})", p.slot, p.volume_mm3, m.status());
                    }
                    m
                })
                .collect();
            for a in 0..solids.len() {
                for b in a + 1..solids.len() {
                    let v = solids[a].intersection(&solids[b]).volume();
                    if v > 0.05 {
                        let (pa, pb) = (&split.pieces[a], &split.pieces[b]);
                        println!(
                            "    overlap: {a} (slot {}, {:.0} mm³, in {:?}) and {b} (slot {}, {:.0} mm³, in {:?}) share {v:.2} mm³",
                            pa.slot, pa.volume_mm3, pa.insert.is_some(), pb.slot, pb.volume_mm3, pb.insert.is_some()
                        );
                    }
                }
            }
        }
        let tk = std::time::Instant::now();
        let kit = kit::kit(split, Bed::plain(256.0, 256.0));
        eprintln!("  kit laid out in {:.1}s", tk.elapsed().as_secs_f32());
        if std::env::var("CYCLES").is_ok() {
            let n = kit.pieces.len();
            let mut cyc = vec![];
            for i in 0..n {
                let mut seen = vec![false; n];
                let mut todo: Vec<usize> = kit.pieces[i].after.clone();
                while let Some(x) = todo.pop() {
                    if x == i {
                        cyc.push(i);
                        break;
                    }
                    if x < n && !seen[x] {
                        seen[x] = true;
                        todo.extend(kit.pieces[x].after.iter().copied());
                    }
                }
            }
            println!("    kit pieces in a waiting cycle: {} {:?}", cyc.len(), &cyc[..cyc.len().min(12)]);
            for &i in cyc.iter().take(6) {
                let p = &kit.pieces[i];
                println!(
                    "      {i}: slot {} {:.0} mm³ in {:?} after {:?}",
                    p.slot,
                    p.volume_mm3,
                    p.insert.is_some(),
                    p.after
                );
            }
            continue;
        }
        // Walk the kit's order and try every piece's way in.
        let soups: Vec<(TriSoup, Bvh)> = kit.pieces.iter().map(soup_of).collect();
        let mut placed: Vec<usize> = vec![];
        let mut bad = vec![];
        // NOCHECK: pictures only, no way-in check (the slow part).
        let check = std::env::var("NOCHECK").is_err();
        for step in kit.steps.iter().filter(|_| check) {
            let p = &kit.pieces[step.piece];
            if let Some(along) = p.insert {
                for &q in &placed {
                    let (hits, depth) = blocked(p, &soups[step.piece], &kit.pieces[q], &soups[q], along);
                    if hits > 0 {
                        bad.push((step.piece, q, hits, depth));
                    }
                }
            }
            placed.push(step.piece);
        }
        // One piece starts each separate shell of the model; any other has to have a way in.
        let without_way = kit.pieces.iter().filter(|p| p.insert.is_none()).count().saturating_sub(1);
        if std::env::var("WHERE").is_ok() {
            for (i, p) in kit.pieces.iter().enumerate().filter(|(_, p)| p.insert.is_none()) {
                println!("    no way in: piece {i} slot {} {:.0} mm³ contacts {:?}", p.slot, p.volume_mm3, p.contacts);
            }
            let order: Vec<usize> = kit.steps.iter().map(|s| s.piece).collect();
            println!("    order {order:?}");
        }
        println!(
            "{name}: {n} pieces in {secs:.1}s{} | cuts {} inlays {} pins {} | volume {:.0}/{:.0} mm³ ({:+.1}%) | open {open} | blocked {} | no way in {} | lost {:?} | crumbs {} ({:.1} mm³)",
            report.solidified.map_or(if report.repaired { " (mended)".to_string() } else { String::new() }, |v| format!(" (solidified at {v:.2} mm)")),
            report.plane_cuts,
            report.inlays,
            kit.pins.len(),
            sum,
            model_vol,
            100.0 * (sum - model_vol) / model_vol,
            bad.len(),
            without_way,
            report.lost.iter().map(|l| (l.0, l.1.round())).collect::<Vec<_>>(),
            report.crumbs,
            report.crumbs_mm3
        );
        if std::env::var("WHERE").is_ok() {
            for (a, b, _, _) in &bad {
                let p = &kit.pieces[*a];
                let back = geom::scale(p.insert.unwrap(), -1.0);
                for q in p.positions.iter().step_by(3) {
                    let o = geom::add(*q, geom::scale(back, 0.02));
                    if let Some(h) = soups[*b].1.raycast(&soups[*b].0, o, back) {
                        if h.t > 0.05 {
                            println!(
                                "      {a}->{b}: corner {q:?} is {:.3} mm off the model; model above it: {:?}",
                                on_model(*q),
                                model_bvh.raycast(&model_soup, o, back).map(|h| h.t)
                            );
                        }
                    }
                }
            }
        }
        // The exact check: the piece moved back along its way, step by step,
        // against the other one.
        let solid = |p: &split::Piece| {
            let g = manifold_rust::types::MeshGL {
                num_prop: 3,
                vert_properties: p.positions.iter().flatten().copied().collect(),
                tri_verts: p.tris.iter().flatten().copied().collect(),
                ..Default::default()
            };
            manifold_rust::manifold::Manifold::from_mesh_gl(&g)
        };
        let mut real = 0;
        for (a, b, _, _) in &bad {
            let (pa, pb) = (solid(&kit.pieces[*a]), solid(&kit.pieces[*b]));
            let back = geom::scale(kit.pieces[*a].insert.unwrap(), -1.0);
            // Only the other piece's stretch the moving one sweeps through matters.
            let bb = pa.bounding_box();
            let r = 10.5;
            let size = manifold_rust::linalg::Vec3::new(
                bb.max.x - bb.min.x + 2.0 * r,
                bb.max.y - bb.min.y + 2.0 * r,
                bb.max.z - bb.min.z + 2.0 * r,
            );
            let boxed = manifold_rust::manifold::Manifold::cube(size, false)
                .translate(manifold_rust::linalg::Vec3::new(bb.min.x - r, bb.min.y - r, bb.min.z - r));
            let pb = pb.intersection(&boxed);
            use rayon::prelude::*;
            let worst = (1..=40)
                .into_par_iter()
                .map(|k| {
                    let o = geom::scale(back, k as f32 * 0.25);
                    pa.translate(manifold_rust::linalg::Vec3::new(o[0] as f64, o[1] as f64, o[2] as f64))
                        .intersection(&pb)
                        .volume()
                })
                .reduce(|| 0.0, f64::max);
            // Booleans leave slivers where faces meet: a hundredth of a cubic
            // millimetre, or along a long ragged border a few hundredths of a
            // millimetre deep, well inside the printer's own tolerance.
            if worst > (0.0005 * kit.pieces[*a].volume_mm3 as f64).max(1.0) {
                real += 1;
                if std::env::var("WHY").is_ok() {
                    let at = |p: usize| kit.steps.iter().position(|st| st.piece == p).map(|k| (k, kit.steps[k].group));
                    println!(
                        "    order: piece {a} at {:?}, {b} at {:?}; {b} waits for {a}: {}",
                        at(*a),
                        at(*b),
                        kit.pieces[*b].after.contains(a)
                    );
                }
                let (pa, pb) = (&kit.pieces[*a], &kit.pieces[*b]);
                println!(
                    "    exact: piece {a} (slot {}, {:.0} mm³, in {:?}, after {:?}) overlaps {b} (slot {}, {:.0} mm³, in {:?}) by up to {worst:.3} mm³ on its way in",
                    pa.slot, pa.volume_mm3, pa.insert.map(|x| x.map(|c| (c * 100.0).round() / 100.0)), pa.after,
                    pb.slot, pb.volume_mm3, pb.insert.map(|x| x.map(|c| (c * 100.0).round() / 100.0))
                );
            }
        }
        println!("    blocked for real: {real} (of {} the rays flagged)", bad.len());
        for (a, b, h, d) in bad.iter().take(if std::env::var("WHERE").is_ok() { 8 } else { 0 }) {
            let (pa, pb) = (&kit.pieces[*a], &kit.pieces[*b]);
            println!(
                "    piece {a} (slot {}, {:.0} mm³, in {:?}) runs into {b} (slot {}, {:.0} mm³, in {:?}): {h} rays, up to {d:.2} mm",
                pa.slot, pa.volume_mm3, pa.insert.map(|x| x.map(|c| (c * 100.0).round() / 100.0)), pb.slot, pb.volume_mm3,
                pb.insert.map(|x| x.map(|c| (c * 100.0).round() / 100.0))
            );
        }
        // Pictures: assembled, and pulled apart along each piece's way in.
        let together: Vec<Drawn> = kit.pieces.iter().map(|p| (p.positions.clone(), &p.tris[..], p.slot)).collect();
        picture(&format!("{dir}/{name}_a.ppm"), &together, 30.0, 20.0);
        // Pulled out by a share of the model's own size (the height asked
        // for is 0 when the model keeps its own).
        let (lo, hi) = bounds(&v);
        let spread = 0.18 * (0..3).map(|a| hi[a] - lo[a]).fold(0.0f32, f32::max);
        let apart: Vec<Drawn> = kit
            .pieces
            .iter()
            .map(|p| {
                let off = p.insert.map_or([0.0; 3], |d| geom::scale(d, -spread));
                (p.positions.iter().map(|&x| geom::add(x, off)).collect(), &p.tris[..], p.slot)
            })
            .collect();
        picture(&format!("{dir}/{name}_x.ppm"), &apart, 30.0, 20.0);
        picture(&format!("{dir}/{name}_y.ppm"), &apart, 210.0, 20.0);
        if std::env::var("STL").is_ok() {
            for (i, p) in kit.pieces.iter().enumerate() {
                stl(&format!("{dir}/{name}_{i}.stl"), p);
            }
        }
    }
}
