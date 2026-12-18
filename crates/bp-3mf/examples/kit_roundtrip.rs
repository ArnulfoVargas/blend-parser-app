//! Local check (not shipped): a painted model (OBJ, each face's slot as
//! `usemtl sN`, as `export_painted` writes it) through the colour kit as the
//! app exports it, the ZIP read back: every piece's STL closed, the pieces
//! per colour (in place) adding up to the model, the 3MF and the guide there.
//!
//!   cargo run --release -p bp-3mf --example kit_roundtrip -- MODEL.obj [CLEARANCE]

use std::collections::HashMap;
use std::io::{Cursor, Read};

use bp_3mf::project_file::{KitContents, KitSettings, StlFiles};
use bp_3mf::{KitInfo, KitLang, Printer, Reserve};
use bp_core::split::assemble::{assemble, AssembleParams};
use bp_core::split::Painted;

fn load(path: &str) -> Painted {
    let text = std::fs::read_to_string(path).expect("read obj");
    let (mut positions, mut tris, mut labels) = (vec![], vec![], vec![]);
    let mut slot = 0u8;
    for line in text.lines() {
        let mut it = line.split_whitespace();
        match it.next() {
            Some("v") => {
                let p: Vec<f32> = it.take(3).map(|x| x.parse().unwrap()).collect();
                positions.push([p[0], p[1], p[2]]);
            }
            Some("usemtl") => slot = it.next().and_then(|m| m.strip_prefix('s')?.parse().ok()).unwrap_or(0),
            Some("f") => {
                let i: Vec<u32> = it.map(|x| x.split('/').next().unwrap().parse::<u32>().unwrap() - 1).collect();
                for k in 1..i.len() - 1 {
                    tris.push([i[0], i[k], i[k + 1]]);
                    labels.push(slot);
                }
            }
            _ => {}
        }
    }
    Painted { positions, tris, labels }
}

/// A binary STL's triangles.
fn stl(bytes: &[u8]) -> Vec<[[f32; 3]; 3]> {
    let n = u32::from_le_bytes(bytes[80..84].try_into().unwrap()) as usize;
    (0..n)
        .map(|t| {
            let at = 84 + t * 50 + 12;
            std::array::from_fn(|v| {
                std::array::from_fn(|k| {
                    f32::from_le_bytes(bytes[at + v * 12 + k * 4..at + v * 12 + k * 4 + 4].try_into().unwrap())
                })
            })
        })
        .collect()
}

/// Whether every edge is used once each way (welded by position), and the volume.
fn closed_and_volume(tris: &[[[f32; 3]; 3]]) -> (bool, f64) {
    let mut id: HashMap<[u32; 3], u32> = HashMap::new();
    let mut edges: HashMap<(u32, u32), i32> = HashMap::new();
    let mut vol = 0.0f64;
    let o = tris.first().map_or([0.0; 3], |t| t[0]);
    for t in tris {
        let v: Vec<u32> = t
            .iter()
            .map(|p| {
                let n = id.len() as u32;
                *id.entry(p.map(f32::to_bits)).or_insert(n)
            })
            .collect();
        for k in 0..3 {
            *edges.entry((v[k], v[(k + 1) % 3])).or_default() += 1;
        }
        let [a, b, c] = t.map(|p| [(p[0] - o[0]) as f64, (p[1] - o[1]) as f64, (p[2] - o[2]) as f64]);
        vol += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0])
            + a[2] * (b[0] * c[1] - b[1] * c[0]))
            / 6.0;
    }
    let closed = edges.iter().all(|(&(a, b), &n)| n == 1 && edges.get(&(b, a)) == Some(&1));
    if !closed && std::env::var("WHY").is_ok() {
        let lone = edges.keys().filter(|(a, b)| !edges.contains_key(&(*b, *a))).count();
        let more = edges.values().filter(|&&n| n > 1).count();
        let uneven = edges.iter().filter(|(&(a, b), &n)| edges.get(&(b, a)).is_some_and(|&m| m != n)).count();
        let mut faces: HashMap<[u32; 3], usize> = HashMap::new();
        let key = |t: &[[f32; 3]; 3]| {
            let mut k: Vec<u32> = t.iter().map(|p| id[&p.map(f32::to_bits)]).collect();
            k.sort_unstable();
            [k[0], k[1], k[2]]
        };
        for t in tris {
            *faces.entry(key(t)).or_default() += 1;
        }
        let twins = faces.values().filter(|&&n| n > 1).count();
        eprintln!("open: {} tris, {lone} edges with no twin, {more} used more than once, {uneven} uneven, {twins} faces doubled", tris.len());
    }
    (closed, vol)
}

fn main() {
    let mut args = std::env::args().skip(1);
    let path = args.next().expect("model");
    let clearance: f32 = args.next().and_then(|c| c.parse().ok()).unwrap_or(0.0);
    let painted = load(&path);
    let t = std::time::Instant::now();
    let exact_paint = std::env::var("EXACT_PAINT").is_ok();
    let params = AssembleParams { clearance_mm: clearance, exact_paint, ..Default::default() };
    let (split, report) = assemble(std::slice::from_ref(&painted), params).expect("split");
    let split_s = t.elapsed().as_secs_f32();
    // The pieces as the split gives them, before any file.
    let raw_open = split
        .pieces
        .iter()
        .filter(|p| {
            let tris: Vec<[[f32; 3]; 3]> = p.tris.iter().map(|t| t.map(|v| p.positions[v as usize])).collect();
            !closed_and_volume(&tris).0
        })
        .count();
    let by_index = split
        .pieces
        .iter()
        .filter(|p| {
            let mut e: HashMap<(u32, u32), i32> = HashMap::new();
            for t in &p.tris {
                for k in 0..3 {
                    *e.entry((t[k], t[(k + 1) % 3])).or_default() += 1;
                }
            }
            !e.iter().all(|(&(a, b), &n)| n == 1 && e.get(&(b, a)) == Some(&1))
        })
        .count();
    if std::env::var("WHY").is_ok() {
        for p in split.pieces.iter() {
            let pos: Vec<[f32; 3]> = p.positions.clone();
            let tris: Vec<[[f32; 3]; 3]> = p.tris.iter().map(|t| t.map(|v| pos[v as usize])).collect();
            if !closed_and_volume(&tris).0 {
                let mut at: HashMap<[u32; 3], usize> = HashMap::new();
                for q in &pos {
                    *at.entry(q.map(f32::to_bits)).or_default() += 1;
                }
                eprintln!(
                    "piece {} tris: {} corners share a point",
                    p.tris.len(),
                    at.values().filter(|&&n| n > 1).count()
                );
            }
        }
    }
    println!("split pieces: {} open by position, {} open by index", raw_open, by_index);
    // Pieces that are more than one solid (parts joined at most by an edge).
    let multi = split
        .pieces
        .iter()
        .filter(|p| {
            let mut parent: Vec<u32> = (0..p.positions.len() as u32).collect();
            fn find(p: &mut [u32], mut x: u32) -> u32 {
                while p[x as usize] != x {
                    p[x as usize] = p[p[x as usize] as usize];
                    x = p[x as usize];
                }
                x
            }
            for t in &p.tris {
                for k in 1..3 {
                    let (a, b) = (find(&mut parent, t[0]), find(&mut parent, t[k]));
                    parent[b as usize] = a;
                }
            }
            let roots: std::collections::HashSet<u32> = p.tris.iter().map(|t| find(&mut parent, t[0])).collect();
            if roots.len() > 1 {
                let mut tris_of: HashMap<u32, usize> = HashMap::new();
                for t in &p.tris {
                    *tris_of.entry(find(&mut parent, t[0])).or_default() += 1;
                }
                println!(
                    "  multi: slot {} {:.1} mm3, way in {}, after {:?}, parts by triangles {:?}",
                    p.slot,
                    p.volume_mm3,
                    p.insert.is_some(),
                    p.after.len(),
                    tris_of.values().collect::<Vec<_>>()
                );
            }
            roots.len() > 1
        })
        .count();
    println!("pieces made of more than one solid: {multi}");
    let slots = split.pieces.iter().map(|p| p.slot).max().unwrap_or(0) as usize + 1;
    let palette: Vec<String> =
        (0..slots).map(|i| format!("#{:02X}{:02X}{:02X}", 40 + i * 40, 200 - i * 30, 90 + i * 20)).collect();
    let names = vec![None; slots];
    let printer = Printer::default();
    for stl_kind in [StlFiles::Piece, StlFiles::Colour] {
        let kit = bp_core::kit::kit(split.clone(), bp_3mf::kit_bed(&printer, &Reserve::default(), 5.0, false));
        let info = KitInfo {
            name: "kit",
            palette: &palette,
            slots: &[],
            filament_names: &names,
            printer: &printer,
            params: KitSettings {
                voxel_mm: 0.5,
                depth_mm: 0.0,
                core_slot: None,
                min_piece_mm3: 8.0,
                mix: false,
                contents: if std::env::var("NOPIC").is_ok() {
                    KitContents { stl: stl_kind, three_mf: false, guide: false, ..Default::default() }
                } else {
                    KitContents { stl: stl_kind, ..Default::default() }
                },
                pins: None,
                method: Default::default(),
                clearance_mm: clearance,
                exact_paint,
            },
            density_g_cm3: 1.24,
            flush: Default::default(),
            lang: KitLang::Es,
        };
        let t = std::time::Instant::now();
        let mut buf = Cursor::new(Vec::new());
        let summary = bp_3mf::write_kit_zip_with(&mut buf, &kit, &info, &|stage, done, total| {
            if std::env::var("TRACE").is_ok() {
                eprintln!("{:?} {done}/{total} at {:.1}s", stage, t.elapsed().as_secs_f32());
            }
            true
        })
        .expect("zip");
        let zip_s = t.elapsed().as_secs_f32();
        let bytes = buf.into_inner();
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes.clone())).expect("read zip");
        let files: Vec<String> = zip.file_names().map(String::from).collect();
        let (mut count, mut open, mut volume) = (0, 0, 0.0);
        for f in files.iter().filter(|f| f.ends_with(".stl")) {
            let mut data = vec![];
            zip.by_name(f).unwrap().read_to_end(&mut data).unwrap();
            let (closed, v) = closed_and_volume(&stl(&data));
            count += 1;
            open += usize::from(!closed);
            volume += v;
        }
        // The 3MF as a slicer reads it: every object an indexed mesh.
        let (mut objects, mut objects_open, mut objects_volume) = (0, 0, 0.0);
        if let Some(name) = files.iter().find(|f| f.ends_with(".3mf")).cloned() {
            let mut data = vec![];
            zip.by_name(&name).unwrap().read_to_end(&mut data).unwrap();
            let mut inner = zip::ZipArchive::new(Cursor::new(data)).unwrap();
            let mut xml = String::new();
            inner.by_name("3D/Objects/object_1.model").unwrap().read_to_string(&mut xml).unwrap();
            let attr = |line: &str, key: &str| -> f64 {
                let at = line.find(&format!("{key}=\"")).unwrap() + key.len() + 2;
                line[at..at + line[at..].find('"').unwrap()].parse().unwrap()
            };
            for obj in xml.split("<object ").skip(1) {
                let verts: Vec<[f64; 3]> = obj
                    .lines()
                    .filter(|l| l.trim_start().starts_with("<vertex "))
                    .map(|l| [attr(l, "x"), attr(l, "y"), attr(l, "z")])
                    .collect();
                let tris: Vec<[usize; 3]> = obj
                    .lines()
                    .filter(|l| l.trim_start().starts_with("<triangle "))
                    .map(|l| [attr(l, "v1") as usize, attr(l, "v2") as usize, attr(l, "v3") as usize])
                    .collect();
                let mut edges: HashMap<(usize, usize), i32> = HashMap::new();
                let mut v = 0.0;
                for t in &tris {
                    for k in 0..3 {
                        *edges.entry((t[k], t[(k + 1) % 3])).or_default() += 1;
                    }
                    let [a, b, c] = t.map(|i| verts[i]);
                    v += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0])
                        + a[2] * (b[0] * c[1] - b[1] * c[0]))
                        / 6.0;
                }
                let closed = edges.iter().all(|(&(a, b), &n)| n == 1 && edges.get(&(b, a)) == Some(&1));
                objects += 1;
                objects_open += usize::from(!closed);
                objects_volume += v;
            }
        }
        println!("  3MF: {objects} objects, {objects_open} open by index, volume {objects_volume:.0} mm³");
        let has = |f: &str| files.iter().any(|x| x.ends_with(f));
        println!(
            "{path} [{stl_kind:?}] split {split_s:.1}s, zip {zip_s:.1}s ({} KB) | {} pieces on {} plates | {count} STL, {open} open | STL volume {volume:.0} of model {:.0} mm³ ({:+.4}%) | 3MF {} guide {} | lost paint {:?}",
            bytes.len() / 1024,
            summary.pieces,
            summary.plates,
            report.model_mm3,
            100.0 * (volume - report.model_mm3 as f64) / report.model_mm3 as f64,
            has(".3mf"),
            has("guia-de-armado.html"),
            report.lost
        );
    }
}
