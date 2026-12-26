include!("../packaging/version_info.rs");

fn main() {
    embed_version_info("benchcat-nethelper", "BenchCAT 网卡隔离服务");
}
