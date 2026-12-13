#!/usr/bin/env python3
"""Build a Store package using the head unit's donor SDK and the pinned Xray binary."""

import argparse
import gzip
import hashlib
from ipaddress import ip_network
import json
import os
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "kit" / "tools"))

import build as kit_build  # noqa: E402

APP = "mgu_xray"
ASSETS = {
    "parent-exec": ("parent-exec-linux-amd64.gz", "f65d9ba2c262e1297fc16d8372826269a4a638da30e770c1dd7370259f80f951", 0o755),
    "xray": ("xray-linux-amd64.gz", "e87bce586acdb9136aa5b1f1d9c8db9f1ea1d145b6d86368c7f6f662f9f6a66d", 0o755),
}
PRIVATE = (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
    "172.16.0.0/12", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
    "::/128", "::1/128", "::ffff:0:0/96", "fc00::/7", "fe80::/10", "ff00::/8",
)


def varint(number):
    chunks = bytearray()
    while number >= 128:
        chunks.append((number & 127) | 128)
        number >>= 7
    chunks.append(number)
    return bytes(chunks)


def blob(field, value):
    return varint((field << 3) | 2) + varint(len(value)) + value


def geoip_category(code, prefixes):
    # Xray routercommon.GeoIPList contains GeoIP and CIDR protobuf messages.
    cidrs = []
    for prefix in prefixes:
        network = ip_network(prefix)
        cidr = blob(1, network.network_address.packed) + b"\x10" + varint(network.prefixlen)
        cidrs.append(blob(2, cidr))
    return blob(1, blob(1, code.encode("ascii")) + b"".join(cidrs))


def install_assets(destination):
    for name, (source, digest, mode) in ASSETS.items():
        file = ROOT / "third_party" / source
        target = destination / name
        opener = gzip.open if source.endswith(".gz") else open
        with opener(file, "rb") as src, target.open("wb") as dst:
            h = hashlib.sha256()
            while True:
                chunk = src.read(1048576)
                if not chunk:
                    break
                h.update(chunk)
                dst.write(chunk)
        if h.hexdigest() != digest:
            raise SystemExit("Incorrect SHA256 for " + source)
        target.chmod(mode)
    prefixes = json.loads((ROOT / "third_party" / "ru-ip-blocks.json").read_text())["prefixes"]
    ru = geoip_category("RU", prefixes["ipv4"] + prefixes["ipv6"])
    (destination / "geoip.dat").write_bytes(ru + geoip_category("PRIVATE", PRIVATE))
    for name in ("idrive7-apps-LICENSE", "ipverse-LICENSE", "qrcode-generator-LICENSE", "tweetnacl-LICENSE", "xray-LICENSE"):
        shutil.copyfile(ROOT / "third_party" / name, destination / name)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--id", default=APP)
    parser.add_argument("--preview-only", action="store_true")
    args = parser.parse_args()
    if args.preview_only:
        kit_build.build(args.id, "en", preview_only=True)
        return
    with tempfile.TemporaryDirectory(prefix="mgu-xray-build-") as stage:
        kit_build.DIST = stage
        kit_build.build(args.id, "en")
        package(Path(stage) / args.id / "source")


def package(source):
    manifest = source / "package.json"
    pkg = json.loads(manifest.read_text())
    pkg["mguInternet"] = True
    pkg["mguHmi"] = ["ID7"]
    pkg["license"] = "MIT"
    manifest.write_text(json.dumps(pkg, indent=2) + "\n")
    install_assets(source / "javascript")

    output = Path(os.environ.get("MGU_OUT", str(ROOT / "dist" / "store")))
    output.mkdir(exist_ok=True, parents=True)
    artifact = output / (pkg["name"] + "@" + pkg["version"] + ".tgz")
    temporary = artifact.with_suffix(".tmp")
    with temporary.open("wb") as file, gzip.GzipFile(fileobj=file, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w") as archive:
            archive.add(source, arcname="package")
    temporary.replace(artifact)
    print("MGU Store package:", artifact)


if __name__ == "__main__":
    main()
