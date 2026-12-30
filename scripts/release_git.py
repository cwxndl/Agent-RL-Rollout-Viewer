"""Publish the confirmed VSIX's source commit and annotated tag to origin."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
from xml.etree import ElementTree
from zipfile import ZipFile


def git(*args):
    return subprocess.check_output(["git", *args])


def release():
    branch = git("symbolic-ref", "HEAD").decode().strip()
    commit = git("rev-parse", "HEAD").decode().strip()
    manifest = json.loads(git("show", f"{commit}:package.json"))
    version = manifest["version"]
    tag = f"v{version}"
    tag_ref = f"refs/tags/{tag}"
    package = Path(f"{manifest['name']}-{version}.vsix")
    if git("status", "--porcelain"):
        sys.exit("工作区存在未提交的改动，请先核对发版内容。")

    with ZipFile(package) as archive:
        identity = ElementTree.fromstring(archive.read("extension.vsixmanifest")).find(".//{*}Identity")
        expected = {"Version": version, "Id": manifest["name"], "Publisher": manifest["publisher"]}
        if identity is None or any(identity.get(k) != v for k, v in expected.items()):
            sys.exit("VSIX 的插件名称或版本与提交不一致。")
        files = {"package.json", "README.md"}
        paths = git("ls-tree", "-r", "--name-only", commit, "out", "media").decode().splitlines()
        files.update(p for p in paths if not p.endswith((".map", ".backup")))
        packaged = {p[len("extension/"):] for p in archive.namelist()
                    if p.startswith(("extension/out/", "extension/media/")) and not p.endswith("/")}
        if packaged != files - {"package.json", "README.md"}:
            sys.exit("VSIX 的运行文件列表与提交不一致。")
        for path in sorted(files):
            if archive.read("extension/" + path) != git("show", f"{commit}:{path}"):
                sys.exit(f"安装包与提交内容不一致，文件为 {path}")

    digest = hashlib.sha256(package.read_bytes()).hexdigest()
    note = f"{package.name}\n\nSHA-256 {digest}"
    if git("tag", "--list", tag):
        target = git("rev-parse", tag_ref + "^{commit}").decode().strip()
        message = git("tag", "--list", tag, "--format=%(contents)").decode().strip()
        if target != commit or message != note:
            sys.exit(f"{tag} 已指向其他提交或安装包，停止发版。")
    else:
        git("tag", "-a", tag, commit, "-m", note)

    tag_id = git("rev-parse", tag_ref).decode().strip()
    git("push", "--atomic", "origin", f"{commit}:{branch}", f"{tag_ref}:{tag_ref}")
    refs = git("ls-remote", "origin", branch, tag_ref, tag_ref + "^{}").decode().splitlines()
    remote = {ref: sha for sha, ref in (line.split() for line in refs)}
    if remote != {branch: commit, tag_ref: tag_id, tag_ref + "^{}": commit}:
        sys.exit("远端分支或标签与本地发版不一致，请核对。")
    print(f"{branch} {tag} {commit}\n{note}")


if __name__ == "__main__":
    try:
        release()
    except subprocess.CalledProcessError as error:
        sys.exit(f"git {error.cmd[1]} 失败，尚未确认远端发版。")
