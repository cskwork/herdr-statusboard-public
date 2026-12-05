fn main() {
    println!("cargo:rerun-if-changed=examples");
    let mut examples = std::fs::read_dir("examples")
        .expect("read examples")
        .map(|entry| entry.expect("read example").path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "conf"))
        .collect::<Vec<_>>();
    examples.sort();
    let mut source = String::from("const EXAMPLES: &[(&str, &[u8])] = &[\n");
    for path in examples {
        let name = path.file_stem().expect("example name");
        let path = path.canonicalize().expect("resolve example");
        source.push_str(&format!("    ({name:?}, include_bytes!({path:?})),\n"));
    }
    source.push_str("];\n");
    std::fs::write(
        std::path::Path::new(&std::env::var_os("OUT_DIR").expect("OUT_DIR")).join("examples.rs"),
        source,
    )
    .expect("write example list");
}
