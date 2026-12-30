fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=macos/file_associations.m");
        println!("cargo:rerun-if-changed=Info.plist");
        cc::Build::new()
            .file("macos/file_associations.m")
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .compile("folio_associations");
        // Older Intel macOS versions must reach the @available fallback at runtime.
        println!("cargo:rustc-link-arg=-Wl,-weak_framework,UniformTypeIdentifiers");
        for framework in ["AppKit", "CoreServices", "Foundation"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build();
}
