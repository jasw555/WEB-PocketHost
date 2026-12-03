"""为通过启动检查的 PocketHost 程序生成 GitHub Release 附件。"""

import argparse
import hashlib
import json
import re
import tarfile
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "artifacts"
PLATFORMS = {"windows-x64": "PocketHost.exe", "linux-x64": "PocketHost"}
CERTIFICATE_TOOL = "生成测试证书.exe"


def release_files(source: Path, executable: str) -> list[Path]:
    web = source / "web"
    ssl = source / "ssl"
    if not ssl.is_dir() or ssl.resolve() != ssl:
        raise ValueError("发布包缺少普通 ssl 目录")
    files = [source / executable, source / "config.json", source / "manual.md", source / "build-info.json",
             ssl / CERTIFICATE_TOOL]
    if not web.is_dir() or web.is_symlink():
        raise ValueError("发布包缺少 web 目录")
    if json.loads((source / "config.json").read_text(encoding="utf-8-sig")).get("https"):
        raise ValueError("公共下载包使用 HTTP 配置，TLS 证书由部署机器提供")
    for entry in files:
        if entry.is_symlink() or not entry.is_file() or not entry.stat().st_size:
            raise ValueError(f"发布文件缺失或无效：{entry}")
    files.extend([ssl, web])
    for entry in sorted(web.rglob("*")):
        if entry.is_symlink() or not (entry.is_file() or entry.is_dir()):
            raise ValueError(f"静态资源必须是普通文件或目录：{entry}")
        if entry.name == ".gitkeep":
            continue
        if (entry.name in {".git", ".svn", ".env"} or entry.name.startswith(".env.")
                or entry.suffix.lower() in {".pem", ".key", ".pfx", ".p12"}):
            raise ValueError(f"静态目录中包含本地配置或证书：{entry.relative_to(source)}")
        files.append(entry)
    return files


def write_archive(destination: Path, source: Path, executable: str, files: list[Path]) -> None:
    if destination.suffix == ".zip":
        with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for entry in files:
                archive.write(entry, entry.relative_to(source).as_posix())
        return

    def linux_permissions(info: tarfile.TarInfo) -> tarfile.TarInfo:
        info.mode = 0o755 if info.isdir() or info.name == executable else 0o644
        info.uid = info.gid = 0
        info.uname = info.gname = ""
        return info

    with tarfile.open(destination, "w:gz") as archive:
        for entry in files:
            archive.add(entry, entry.relative_to(source).as_posix(), recursive=False, filter=linux_permissions)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform", choices=PLATFORMS)
    parser.add_argument("--tag", help="核对触发发布的 Git 标签")
    parser.add_argument("--input", type=Path, default=ROOT / "bin", help="包含 build-info.json 的已验证部署目录")
    args = parser.parse_args()
    source = args.input.resolve(strict=True)
    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    build = json.loads((source / "build-info.json").read_text(encoding="utf-8"))
    tag = build["version"]
    version = tag.removeprefix("v")
    if re.fullmatch(r"\d+\.\d+", version):
        version += ".0"
    if not re.fullmatch(r"v\d+\.\d+(?:\.\d+)?", tag) or version != package["version"] or (args.tag and args.tag != tag):
        parser.error(f"版本不匹配：package.json={package['version']}，构建={tag}，Git 标签={args.tag}")

    verified = {p["platform"]: p["executable"] for p in build["platforms"] if p["smokeTest"] == "passed"}
    targets = [args.platform] if args.platform else list(verified)
    if not targets:
        parser.error("构建信息中没有通过检查的平台")

    output = OUTPUT / tag
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as temporary:
        staging = Path(temporary)
        checksums = []
        for target in sorted(targets):
            executable = PLATFORMS.get(target)
            if not executable or verified.get(target) != executable:
                parser.error(f"缺少 {target} 的构建检查结果")
            suffix = ".zip" if target == "windows-x64" else ".tar.gz"
            archive = staging / f"{package['productName']}-{tag}-{target}{suffix}"
            write_archive(archive, source, executable, release_files(source, executable))
            with archive.open("rb") as stream:
                checksums.append(f"{hashlib.file_digest(stream, 'sha256').hexdigest()}  {archive.name}")
        (staging / "SHA256SUMS.txt").write_text("\n".join(checksums) + "\n", encoding="ascii", newline="\n")
        for entry in staging.iterdir():
            print(entry.replace(output / entry.name))


if __name__ == "__main__":
    main()
