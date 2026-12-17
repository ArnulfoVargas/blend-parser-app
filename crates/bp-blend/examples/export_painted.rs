//! Local diagnostics (not shipped): imports a model through Blender as the app
//! does, paints it with `COLOURS` filaments (4 by default), fits it to a
//! `PLATE` mm plate (250 by default) and writes the painted surface the colour
//! split starts from as OBJ, each face's slot as `usemtl sN`, for
//! `assemble_diag` (`MODEL.obj:paint`).
//!
//!   cargo run --release -p bp-blend --example export_painted -- MODEL OUT.obj

fn main() {
    let mut args = std::env::args().skip(1);
    let model = std::path::PathBuf::from(args.next().expect("model"));
    let out = args.next().expect("out obj");
    let colours: usize = std::env::var("COLOURS").ok().and_then(|c| c.parse().ok()).unwrap_or(4);
    let plate: f32 = std::env::var("PLATE").ok().and_then(|c| c.parse().ok()).unwrap_or(250.0);
    let blender = bp_blend::find_blender().expect("Blender");
    let t = std::time::Instant::now();
    let scene = bp_blend::extract(&blender, &model, &mut |_| {}).expect("import");
    let mut project = bp_core::Project::new(scene, colours);
    let size = project.size_mm();
    let k = (0..3).map(|a| plate * 0.96 / size[a]).fold(f32::MAX, f32::min);
    project.set_size_mm(size.map(|v| v * k));
    eprintln!("imported in {:?}: {:?} mm -> {:?} mm", t.elapsed(), size, project.size_mm());
    let mut text = String::new();
    let mut base = 1;
    for p in project.painted_mm() {
        for v in &p.positions {
            text += &format!("v {} {} {}\n", v[0], v[1], v[2]);
        }
        let mut last = u8::MAX;
        for (t, &l) in p.tris.iter().zip(&p.labels) {
            if l != last {
                text += &format!("usemtl s{l}\n");
                last = l;
            }
            text += &format!("f {} {} {}\n", t[0] + base, t[1] + base, t[2] + base);
        }
        base += p.positions.len() as u32;
    }
    std::fs::write(&out, text).expect("write");
}
