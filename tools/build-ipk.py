#!/usr/bin/env python3
"""Build an architecture-independent OpenWrt/LEDE .ipk package for luci-app-netguard."""

import hashlib
import io
import os
import tarfile
import time

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PKG_DIR = os.path.join(ROOT_DIR, "luci-app-netguard")
DIST_DIR = os.path.join(ROOT_DIR, "dist")

PKG_NAME = "luci-app-netguard"
PKG_VERSION = "1.1.0"
IPK_NAME = f"{PKG_NAME}_{PKG_VERSION}_all.ipk"

EXEC_REL_PATHS = {
    "etc/init.d/netguard",
    "etc/hotplug.d/firewall/90-netguard",
    "etc/uci-defaults/99-luci-app-netguard",
    "usr/libexec/rpcd/luci.netguard",
    "usr/sbin/netguard-ctl",
}

FIXED_MTIME = 1765209600


def normalize_lf():
    """Ensure all text files under package, tests, and tools use Unix LF."""
    scan_dirs = [
        PKG_DIR,
        os.path.join(ROOT_DIR, "tests"),
        os.path.join(ROOT_DIR, "tools"),
    ]
    for base in scan_dirs:
        if not os.path.isdir(base):
            continue
        for dirpath, _, filenames in os.walk(base):
            for fname in filenames:
                fpath = os.path.join(dirpath, fname)
                with open(fpath, "rb") as f:
                    raw = f.read()
                if b"\r\n" in raw:
                    raw = raw.replace(b"\r\n", b"\n")
                    with open(fpath, "wb") as f:
                        f.write(raw)


def add_bytes(tf: tarfile.TarFile, arcname: str, data: bytes, mode: int):
    ti = tarfile.TarInfo(name=arcname)
    ti.size = len(data)
    ti.mode = mode
    ti.uid = 0
    ti.gid = 0
    ti.uname = "root"
    ti.gname = "root"
    ti.mtime = FIXED_MTIME
    tf.addfile(ti, io.BytesIO(data))


def add_dir(tf: tarfile.TarFile, arcname: str):
    ti = tarfile.TarInfo(name=arcname)
    ti.type = tarfile.DIRTYPE
    ti.mode = 0o755
    ti.uid = 0
    ti.gid = 0
    ti.uname = "root"
    ti.gname = "root"
    ti.mtime = FIXED_MTIME
    tf.addfile(ti)


def build_data_tar_gz() -> tuple[bytes, int]:
    buf = io.BytesIO()
    seen_dirs = set()
    total_size = 0

    def ensure_parent_dirs(tf: tarfile.TarFile, rel_posix: str):
        parts = rel_posix.split("/")[:-1]
        cur = "."
        for p in parts:
            cur = f"{cur}/{p}"
            if cur not in seen_dirs:
                seen_dirs.add(cur)
                add_dir(tf, cur)

    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.USTAR_FORMAT) as tf:
        add_dir(tf, ".")
        seen_dirs.add(".")

        # Map htdocs/ -> /www/
        htdocs_dir = os.path.join(PKG_DIR, "htdocs")
        for dirpath, _, filenames in sorted(os.walk(htdocs_dir)):
            for fname in sorted(filenames):
                full = os.path.join(dirpath, fname)
                rel = os.path.relpath(full, htdocs_dir).replace("\\", "/")
                target = f"www/{rel}"
                ensure_parent_dirs(tf, target)
                with open(full, "rb") as f:
                    data = f.read()
                total_size += len(data)
                add_bytes(tf, f"./{target}", data, 0o644)

        # Map root/ -> /
        root_dir = os.path.join(PKG_DIR, "root")
        for dirpath, _, filenames in sorted(os.walk(root_dir)):
            for fname in sorted(filenames):
                full = os.path.join(dirpath, fname)
                rel = os.path.relpath(full, root_dir).replace("\\", "/")
                ensure_parent_dirs(tf, rel)
                with open(full, "rb") as f:
                    data = f.read()
                total_size += len(data)
                mode = 0o755 if rel in EXEC_REL_PATHS else 0o644
                add_bytes(tf, f"./{rel}", data, mode)

    return buf.getvalue(), total_size


def build_control_tar_gz(installed_size: int) -> bytes:
    control_text = (
        f"Package: {PKG_NAME}\n"
        f"Version: {PKG_VERSION}\n"
        f"Depends: libc, luci-base, rpcd, iptables, conntrack\n"
        f"Section: luci\n"
        f"Category: LuCI\n"
        f"Architecture: all\n"
        f"Installed-Size: {installed_size}\n"
        f"Maintainer: sxml2015 <sxml2015@users.noreply.github.com>\n"
        f"License: GPL-2.0-only\n"
        f"Description: Online device monitor (hostname, MAC, IPv4, traffic) "
        f"and scheduled internet access control for fw3/iptables.\n"
    ).encode("utf-8")

    conffiles_text = b"/etc/config/netguard\n"

    postinst_text = (
        b"#!/bin/sh\n"
        b"[ -n \"${IPKG_INSTROOT}\" ] || {\n"
        b"\tif [ -x /etc/uci-defaults/99-luci-app-netguard ]; then\n"
        b"\t\t/bin/sh /etc/uci-defaults/99-luci-app-netguard && rm -f /etc/uci-defaults/99-luci-app-netguard\n"
        b"\tfi\n"
        b"\trm -f /tmp/luci-indexcache.*\n"
        b"\trm -rf /tmp/luci-modulecache/\n"
        b"\t/etc/init.d/rpcd reload 2>/dev/null || true\n"
        b"}\n"
        b"exit 0\n"
    )

    prerm_text = (
        b"#!/bin/sh\n"
        b"[ -n \"${IPKG_INSTROOT}\" ] || {\n"
        b"\t/etc/init.d/netguard stop 2>/dev/null || true\n"
        b"\t/etc/init.d/netguard disable 2>/dev/null || true\n"
        b"\t/usr/sbin/netguard-ctl cleanup 2>/dev/null || true\n"
        b"}\n"
        b"exit 0\n"
    )

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.USTAR_FORMAT) as tf:
        add_dir(tf, ".")
        add_bytes(tf, "./control", control_text, 0o644)
        add_bytes(tf, "./conffiles", conffiles_text, 0o644)
        add_bytes(tf, "./postinst", postinst_text, 0o755)
        add_bytes(tf, "./prerm", prerm_text, 0o755)
    return buf.getvalue()


def main():
    normalize_lf()
    os.makedirs(DIST_DIR, exist_ok=True)
    for fn in os.listdir(DIST_DIR):
        if fn.endswith(".ipk"):
            os.remove(os.path.join(DIST_DIR, fn))

    data_tgz, installed_size = build_data_tar_gz()
    control_tgz = build_control_tar_gz(installed_size)
    debian_bin = b"2.0\n"

    ipk_path = os.path.join(DIST_DIR, IPK_NAME)
    with open(ipk_path, "wb") as out:
        with tarfile.open(fileobj=out, mode="w:gz", format=tarfile.USTAR_FORMAT) as tf:
            add_bytes(tf, "./debian-binary", debian_bin, 0o644)
            add_bytes(tf, "./control.tar.gz", control_tgz, 0o644)
            add_bytes(tf, "./data.tar.gz", data_tgz, 0o644)

    with open(ipk_path, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()

    sums_path = os.path.join(DIST_DIR, "SHA256SUMS")
    with open(sums_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(f"{digest}  {IPK_NAME}\n")

    print(f"Built dist/{IPK_NAME}")
    print(f"SHA256: {digest}")


if __name__ == "__main__":
    main()
