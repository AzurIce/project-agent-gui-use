use std::{env, fs, path::Path};

fn collect(root: &Path, directory: &Path, files: &mut Vec<(String, String)>) {
    println!("cargo:rerun-if-changed={}", directory.display());
    let mut entries = fs::read_dir(directory)
        .expect("PTC assets")
        .map(|e| e.expect("PTC entry").path())
        .collect::<Vec<_>>();
    entries.sort();
    for path in entries {
        let meta = fs::symlink_metadata(&path).expect("PTC metadata");
        assert!(
            !meta.file_type().is_symlink(),
            "Embedded PTC assets cannot be symlinks"
        );
        if meta.is_dir() {
            collect(root, &path, files);
        } else if matches!(
            path.extension().and_then(|x| x.to_str()),
            Some("js" | "mjs" | "json" | "md")
        ) {
            fs::read_to_string(&path).expect("UTF-8 PTC asset");
            files.push((
                path.strip_prefix(root)
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .replace('\\', "/"),
                path.to_str().unwrap().into(),
            ));
        }
    }
}

fn main() {
    let root = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap())
        .join("../../ptc")
        .canonicalize()
        .unwrap();
    let mut files = Vec::new();
    collect(&root, &root, &mut files);
    let mut generated = String::from("pub const ASSETS: &[(&str, &str)] = &[\n");
    for (name, path) in files {
        generated.push_str(&format!("({name:?}, include_str!({path:?})),\n"));
    }
    generated.push_str("];\n");
    fs::write(
        Path::new(&env::var("OUT_DIR").unwrap()).join("ptc_assets.rs"),
        generated,
    )
    .unwrap();
}
