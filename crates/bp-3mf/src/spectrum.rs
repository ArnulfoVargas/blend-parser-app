//! Inventory-only Full Spectrum previews. Linear-light averaging estimates a
//! visible stripe pattern, not the transmission of an actual stack of PLA.
use crate::filament::Filament;
use bp_core::color::{dist2, linear_to_srgb, parse_hex, srgb_to_lab, srgb_to_linear, to_hex, Lab, Rgb};
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    physical: Vec<Filament>,
    mixtures: Vec<Mixture>,
    physical_delta_e: f32,
    estimated_delta_e: f32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Mixture {
    // Snapmaker references physical slots starting at one.
    a: usize,
    b: usize,
    percent_b: u8,
    hex: String,
}

impl Plan {
    pub fn physical(&self) -> &[Filament] {
        &self.physical
    }

    /// Painting indices are physical first, then recipes in file order.
    pub fn palette(&self) -> Vec<Rgb> {
        self.physical
            .iter()
            .map(|f| &f.hex)
            .chain(self.mixtures.iter().map(|m| &m.hex))
            .map(|h| parse_hex(h).expect("validated spectrum colour"))
            .collect()
    }

    // Snapmaker/OrcaSlicer src/libslic3r/MixedFilament/Serialization.cpp v1.
    pub(crate) fn metadata(&self) -> Value {
        let recipes: Vec<_> = self
            .mixtures
            .iter()
            .enumerate()
            .map(|(i, m)| {
                json!({
                    "id": (i+1).to_string(), "distribution":"layer_cycle",
                    "components":[{"filament":m.a,"percent":100-m.percent_b},{"filament":m.b,"percent":m.percent_b}]
                })
            })
            .collect();
        json!({"version":1,"recipes":recipes})
    }
}

fn mix(a: Rgb, b: Rgb, percent_b: u8) -> Rgb {
    let t = percent_b as f32 / 100.;
    std::array::from_fn(|i| linear_to_srgb(srgb_to_linear(a[i]) * (1. - t) + srgb_to_linear(b[i]) * t))
}

// Minimize mean CIE76 distance over deterministic area samples.
fn improve(errors: &mut [f32], samples: &[Lab], rgb: Rgb) {
    let lab = srgb_to_lab(rgb);
    for (e, &sample) in errors.iter_mut().zip(samples) {
        *e = e.min(dist2(sample, lab).sqrt());
    }
}

pub fn suggest(samples: &[Rgb], owned: &[Filament], slots: usize, limit: usize) -> Option<Plan> {
    if samples.is_empty() || !(2..=4).contains(&slots) {
        return None;
    }
    let samples: Vec<_> = samples.iter().copied().map(srgb_to_lab).collect();
    let mean = |e: &[f32]| e.iter().sum::<f32>() / samples.len() as f32;
    // Stay within one material family. Ignore unknown custom materials.
    let mut groups = std::collections::BTreeMap::new();
    for f in owned {
        if f.kind.trim().is_empty() {
            continue;
        }
        let family = crate::filament::material(&f.kind);
        if !matches!(family.as_str(), "PLA" | "PETG" | "ABS" | "ASA") || !f.hex.is_ascii() {
            continue;
        }
        if let Some(rgb) = parse_hex(&f.hex) {
            let group = groups.entry(family).or_insert_with(Vec::new);
            if !group.iter().any(|(_, c)| *c == rgb) {
                group.push((f, rgb));
            }
        }
    }
    let mut best: Option<Plan> = None;
    for mut pool in groups.into_values().filter(|g| g.len() >= slots) {
        let mut physical = Vec::new();
        let mut colors = Vec::new();
        let mut errors = vec![f32::INFINITY; samples.len()];
        // Greedy addition accounts for mixtures unlocked by each new spool.
        while colors.len() < slots {
            let mut winner = (f32::INFINITY, 0, Vec::new());
            for (i, &(_, c)) in pool.iter().enumerate() {
                let mut next = errors.clone();
                improve(&mut next, &samples, c);
                if limit > 0 {
                    for &a in &colors {
                        improve(&mut next, &samples, mix(a, c, 50));
                    }
                }
                let cost = mean(&next);
                if cost < winner.0 {
                    winner = (cost, i, next);
                }
            }
            let (f, c) = pool.remove(winner.1);
            physical.push(f.clone());
            colors.push(c);
            errors = winner.2;
        }
        errors.fill(f32::INFINITY);
        for &c in &colors {
            improve(&mut errors, &samples, c);
        }
        let physical_delta_e = mean(&errors);
        let mut candidates = Vec::new();
        for b in 1..slots {
            for a in 0..b {
                for percent_b in [50, 25, 75] {
                    let hex = to_hex(mix(colors[a], colors[b], percent_b));
                    candidates.push(Mixture { a: a + 1, b: b + 1, percent_b, hex });
                }
            }
        }
        let mut mixtures = Vec::new();
        let mut cost = physical_delta_e;
        // Project::set_palette supports at most 16 total paint slots.
        while mixtures.len() < limit.min(16 - slots) {
            let mut winner = None;
            for (i, m) in candidates.iter().enumerate() {
                let mut next = errors.clone();
                improve(&mut next, &samples, parse_hex(&m.hex).unwrap());
                let score = mean(&next);
                if score < cost {
                    cost = score;
                    winner = Some((i, next));
                }
            }
            let Some((i, next)) = winner else { break };
            mixtures.push(candidates.remove(i));
            errors = next;
        }
        if best.as_ref().is_none_or(|p| cost < p.estimated_delta_e) {
            best = Some(Plan { physical, mixtures, physical_delta_e, estimated_delta_e: cost });
        }
    }
    best
}

impl Plan {
    pub fn selection(&self) -> Value {
        json!({"physical":self.physical,"mixtures":self.mixtures})
    }

    /// Two RGB frames with the same camera, using the actual export painting.
    pub fn comparison(&self, source: &bp_core::Project) -> Vec<u8> {
        use bp_core::render::{render, Camera, Item, Style};
        let mut bytes = Vec::new();
        let palette = self.palette();
        for colors in [&palette[..self.physical.len()], &palette[..]] {
            let parts = source.spectrum_copy(colors.to_vec()).painted_mm();
            let mut lo = [f32::INFINITY; 3];
            let mut hi = [f32::NEG_INFINITY; 3];
            let mut groups = Vec::new();
            for part in &parts {
                for v in &part.positions {
                    for i in 0..3 {
                        lo[i] = lo[i].min(v[i]);
                        hi[i] = hi[i].max(v[i]);
                    }
                }
                let mut bins = vec![Vec::new(); colors.len()];
                for (&tri, &slot) in part.tris.iter().zip(&part.labels) {
                    bins[slot as usize].push(tri);
                }
                groups.push(bins);
            }
            let mut items = Vec::new();
            for (part, bins) in parts.iter().zip(&groups) {
                for (tris, &color) in bins.iter().zip(colors) {
                    if !tris.is_empty() {
                        items.push(Item {
                            positions: &part.positions,
                            tris,
                            rgb: bp_core::color::to_u8(color),
                            id: 0,
                            style: Style::Normal,
                        });
                    }
                }
            }
            if items.is_empty() {
                return vec![];
            }
            bytes.extend(render(&Camera::new(30., 22., lo, hi, 360, 300), &items, 2).rgb);
        }
        bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Read};
    fn spool(hex: &str, kind: &str) -> Filament {
        Filament {
            id: hex.into(),
            brand: String::new(),
            kind: kind.into(),
            name_es: String::new(),
            name_en: String::new(),
            hex: hex.into(),
            custom: true,
        }
    }
    fn pair() -> [Filament; 2] {
        [spool("#000000", "PLA Basic"), spool("#FFFFFF", "PLA Matte")]
    }
    #[test]
    fn rejects_missing_duplicate_or_incompatible_stock() {
        let mut stock = pair();
        let samples = [[0.5; 3]];
        assert!(suggest(&[], &stock, 2, 4).is_none());
        assert!(suggest(&samples, &stock, 4, 4).is_none());
        stock[1].kind = "PETG".into();
        assert!(suggest(&samples, &stock, 2, 4).is_none());
        stock[1] = stock[0].clone();
        assert!(suggest(&samples, &stock, 2, 4).is_none());
    }
    #[test]
    fn only_improving_recipes_are_retained() {
        let samples = [[0.; 3], [1.; 3]];
        assert!(suggest(&samples, &pair(), 2, 12).unwrap().mixtures.is_empty());
        let grays = [[0.537; 3], [0.735; 3], [0.881; 3]];
        let p = suggest(&grays, &pair(), 2, 1).unwrap();
        assert_eq!(p.mixtures.len(), 1);
        assert!(p.estimated_delta_e < p.physical_delta_e);
        assert_eq!(p.selection(), suggest(&grays, &pair(), 2, 1).unwrap().selection());
    }
    #[test]
    fn package_keeps_virtual_paint_out_of_physical_slots() {
        let p = suggest(&[[0.735; 3]], &pair(), 2, 12).unwrap();
        use bp_core::scene::{ColorSource, Part, Scene};
        let face = Part {
            positions: vec![[0.; 3], [10., 0., 0.], [0., 0., 10.]],
            tris: vec![[0, 1, 2]],
            tri_loops: vec![[0, 1, 2]],
            tri_source: vec![0],
            sources: vec![ColorSource::Flat([0.735; 3])],
            ..Default::default()
        };
        let project = bp_core::Project::new(Scene { parts: vec![face], ..Default::default() }, 2);
        let frames = p.comparison(&project);
        assert_eq!(frames.len(), 360 * 300 * 6);
        let (left, right) = frames.split_at(frames.len() / 2);
        assert_ne!(left, right);
        let parts = project.spectrum_copy(p.palette()).export_parts();
        let face = &parts[0];
        let mut model = crate::Model {
            name: "test",
            piece: "piece",
            plate_count: 1,
            slots: vec![],
            thumbnail: None,
            parts: vec![crate::Part {
                name: "face",
                positions: &face.positions,
                tris: &face.tris,
                paint: &face.paint,
                object: 0,
                plate: 0,
            }],
            filaments: p.physical.iter().map(|f| f.hex.clone()).collect(),
            printer: Default::default(),
            flush: Default::default(),
            layer_mm: None,
            offset_mm: [0.; 2],
        };
        let mut out = Cursor::new(Vec::new());
        crate::write_spectrum(&mut out, &model, &p).unwrap();
        let mut zip = zip::ZipArchive::new(out).unwrap();
        let recipes: Value = serde_json::from_reader(zip.by_name("Metadata/mixed_filaments.json").unwrap()).unwrap();
        assert_eq!(
            recipes,
            json!({"version":1,"recipes":[{"id":"1","distribution":"layer_cycle","components":[{"filament":1,"percent":50},{"filament":2,"percent":50}]}]})
        );
        let cfg: Value = serde_json::from_reader(zip.by_name("Metadata/project_settings.config").unwrap()).unwrap();
        assert_eq!(cfg["filament_colour"].as_array().unwrap().len(), 2);
        let mut xml = String::new();
        zip.by_name("3D/Objects/object_1.model").unwrap().read_to_string(&mut xml).unwrap();
        assert!(xml.contains("paint_color=\"0C\""));
        model.filaments.reverse();
        assert!(crate::write_spectrum(Cursor::new(Vec::new()), &model, &p).is_err());
    }
}
