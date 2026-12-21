use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=OIP_BUILTIN_WORLD");
    println!("cargo:rustc-check-cfg=cfg(embedded_world)");
    let source = if let Some(plan) = env::var_os("OIP_BUILTIN_WORLD") {
        println!("cargo:rustc-cfg=embedded_world");
        PathBuf::from(plan)
    } else {
        PathBuf::from("../../../engine/world/web/catalog.json")
    };
    println!("cargo:rerun-if-changed={}", source.display());
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("factory.json");
    fs::copy(source, out).expect("read project catalog or compiled factory");
}
