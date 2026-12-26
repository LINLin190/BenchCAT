// Shared by the build scripts of the bundled executables: the icon and names shown
// by Task Manager, the UAC prompt and the file properties.
fn embed_version_info(binary: &str, description: &str) {
    println!("cargo:rerun-if-env-changed=BENCHCAT_VERSION");
    let mut resource = tauri_winres::WindowsResource::new();
    resource
        .set_icon("../desktop/src-tauri/icons/windows_desktop_shortcut.ico")
        .set("FileDescription", description)
        .set("ProductName", "BenchCAT")
        .set("CompanyName", "BenchCAT");
    // build-bridge.ps1 passes the product version; plain cargo builds keep the crate version.
    if let Ok(version) = std::env::var("BENCHCAT_VERSION") {
        let number = version.split('.').fold(0u64, |all, part| all << 16 | part.parse::<u64>().unwrap()) << 16;
        resource
            .set("FileVersion", &version)
            .set("ProductVersion", &version)
            .set_version_info(tauri_winres::VersionInfo::FILEVERSION, number)
            .set_version_info(tauri_winres::VersionInfo::PRODUCTVERSION, number);
    }
    resource.compile_for(&[binary]).unwrap();
}
